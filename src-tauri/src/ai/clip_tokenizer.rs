//! Pure-Rust OpenAI CLIP byte-level BPE tokenizer.
//! Parses Hugging Face `tokenizer.json` directly with `serde_json` (zero extra crates),
//! implementing CLIP's text normalization, pre-tokenization, byte-level unicode mapping,
//! BPE merge loop, `<|startoftext|>` / `<|endoftext|>` framing, truncation to 77 tokens,
//! and `input_ids` + `attention_mask` generation.

use super::similarity::current_ai_cache_generation;
use crate::path_normalization::normalize_path_for_key;
use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::UNIX_EPOCH;

pub const CLIP_MAX_CONTEXT_LENGTH: usize = 77;
pub const CLIP_BOS_TOKEN_ID: u32 = 49406;
pub const CLIP_EOS_TOKEN_ID: u32 = 49407;
const BOS_TOKEN_STR: &str = "<|startoftext|>";
const EOS_TOKEN_STR: &str = "<|endoftext|>";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipEncodedText {
    pub input_ids: Vec<i64>,
    pub attention_mask: Vec<i64>,
}

#[derive(Debug, Deserialize)]
struct TokenizerJson {
    #[serde(default)]
    added_tokens: Vec<AddedTokenJson>,
    model: BpeModelJson,
}

#[derive(Debug, Deserialize)]
struct AddedTokenJson {
    id: u32,
    content: String,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum MergeEntryJson {
    SpaceSeparated(String),
    Pair(String, String),
}

#[derive(Debug, Deserialize)]
struct BpeModelJson {
    #[serde(default)]
    unk_token: Option<String>,
    #[serde(default)]
    end_of_word_suffix: Option<String>,
    vocab: HashMap<String, u32>,
    merges: Vec<MergeEntryJson>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileFingerprint {
    path_key: String,
    size_bytes: u64,
    mtime_nanos: u128,
}

pub(crate) fn file_fingerprint(path: &Path) -> Result<FileFingerprint, String> {
    let meta = fs::metadata(path)
        .map_err(|e| format!("Failed to inspect AI artifact '{}': {e}", path.display()))?;
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    Ok(FileFingerprint {
        path_key: normalize_path_for_key(path),
        size_bytes: meta.len(),
        mtime_nanos,
    })
}

struct CachedTokenizer {
    fingerprint: FileFingerprint,
    generation: u64,
    tokenizer: Arc<ClipTokenizer>,
}

static TOKENIZER_CACHE: OnceLock<Mutex<Option<CachedTokenizer>>> = OnceLock::new();

fn tokenizer_cache() -> &'static Mutex<Option<CachedTokenizer>> {
    TOKENIZER_CACHE.get_or_init(|| Mutex::new(None))
}

/// Clears the in-memory cached CLIP tokenizer (called on idle trim and model deletion).
pub fn clear_cached_tokenizer() {
    if let Ok(mut guard) = tokenizer_cache().lock() {
        *guard = None;
    }
}

fn load_cached_tokenizer_with_loader(
    path: &Path,
    loader: impl FnOnce(&Path) -> Result<ClipTokenizer, String>,
) -> Result<Arc<ClipTokenizer>, String> {
    let fp = file_fingerprint(path)?;
    let generation = current_ai_cache_generation();
    {
        let guard = tokenizer_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = guard.as_ref() {
            if cached.generation == generation && cached.fingerprint == fp {
                return Ok(Arc::clone(&cached.tokenizer));
            }
        }
    }

    let loaded = Arc::new(loader(path)?);
    if current_ai_cache_generation() == generation {
        let mut guard = tokenizer_cache().lock().unwrap_or_else(|e| e.into_inner());
        if current_ai_cache_generation() == generation {
            *guard = Some(CachedTokenizer {
                fingerprint: fp,
                generation,
                tokenizer: Arc::clone(&loaded),
            });
        }
    }
    Ok(loaded)
}

/// Loads `ClipTokenizer` from disk or returns the cached instance when the file fingerprint
/// and AI cache generation match.
pub fn load_cached_tokenizer(path: &Path) -> Result<Arc<ClipTokenizer>, String> {
    load_cached_tokenizer_with_loader(path, ClipTokenizer::from_file)
}

pub struct ClipTokenizer {
    vocab: HashMap<String, u32>,
    /// Two-level merge rank lookup keyed by `(first -> second -> rank)` so pair lookups
    /// take `&str` slices with zero heap allocations.
    merges: HashMap<String, HashMap<String, usize>>,
    byte_encoder: [char; 256],
    bos_token_id: u32,
    eos_token_id: u32,
    unk_token_id: u32,
    end_of_word_suffix: String,
}

impl ClipTokenizer {
    pub fn from_file(path: &Path) -> Result<Self, String> {
        let raw = fs::read_to_string(path)
            .map_err(|e| format!("Failed to read CLIP tokenizer '{}': {e}", path.display()))?;
        Self::from_json_str(&raw)
    }

    pub fn from_json_str(json: &str) -> Result<Self, String> {
        let parsed: TokenizerJson = serde_json::from_str(json)
            .map_err(|e| format!("Failed to parse CLIP tokenizer JSON: {e}"))?;

        if parsed.model.vocab.is_empty() {
            return Err("CLIP tokenizer vocabulary is empty".to_string());
        }

        let mut merges: HashMap<String, HashMap<String, usize>> = HashMap::new();
        for (rank, entry) in parsed.model.merges.into_iter().enumerate() {
            let (left, right) = match entry {
                MergeEntryJson::SpaceSeparated(line) => {
                    let Some((left, right)) = line.split_once(' ') else {
                        continue;
                    };
                    (left.to_string(), right.to_string())
                }
                MergeEntryJson::Pair(left, right) => (left, right),
            };
            merges.entry(left).or_default().entry(right).or_insert(rank);
        }

        let added_bos = parsed
            .added_tokens
            .iter()
            .find(|token| token.content == BOS_TOKEN_STR)
            .map(|token| token.id);
        let added_eos = parsed
            .added_tokens
            .iter()
            .find(|token| token.content == EOS_TOKEN_STR)
            .map(|token| token.id);

        let bos_token_id = added_bos
            .or_else(|| parsed.model.vocab.get(BOS_TOKEN_STR).copied())
            .unwrap_or(CLIP_BOS_TOKEN_ID);
        let eos_token_id = added_eos
            .or_else(|| parsed.model.vocab.get(EOS_TOKEN_STR).copied())
            .unwrap_or(CLIP_EOS_TOKEN_ID);
        let unk_token_id = parsed
            .model
            .unk_token
            .as_deref()
            .and_then(|token| parsed.model.vocab.get(token).copied())
            .unwrap_or(eos_token_id);
        let end_of_word_suffix =
            parsed.model.end_of_word_suffix.unwrap_or_else(|| "</w>".to_string());

        Ok(Self {
            vocab: parsed.model.vocab,
            merges,
            byte_encoder: build_clip_byte_encoder(),
            bos_token_id,
            eos_token_id,
            unk_token_id,
            end_of_word_suffix,
        })
    }

    /// Encodes a natural-language query into fixed-length (77) CLIP `input_ids` and `attention_mask`.
    /// Literal `<|startoftext|>` / `<|endoftext|>` sequences inside user text are tokenized as
    /// ordinary text and never emitted as special BOS/EOS control tokens that would truncate pooling.
    pub fn encode(&self, text: &str) -> ClipEncodedText {
        let normalized = normalize_clip_text(text);
        let pre_tokens = pre_tokenize_clip(&normalized);

        let max_content_tokens = CLIP_MAX_CONTEXT_LENGTH.saturating_sub(2);
        let mut token_ids: Vec<i64> = Vec::with_capacity(CLIP_MAX_CONTEXT_LENGTH);
        token_ids.push(i64::from(self.bos_token_id));

        'outer: for token in pre_tokens {
            let pieces = self.bpe_word(&token);
            for piece in pieces {
                if token_ids.len() > max_content_tokens {
                    break 'outer;
                }
                let id = self.vocab.get(&piece).copied().unwrap_or(self.unk_token_id);
                // Never emit BOS/EOS control IDs inside content tokens so CLIP's argmax EOS
                // pooling always lands on the true trailing EOS token.
                if id == self.bos_token_id || id == self.eos_token_id {
                    continue;
                }
                token_ids.push(i64::from(id));
            }
        }

        token_ids.push(i64::from(self.eos_token_id));
        let active_len = token_ids.len();

        let mut attention_mask = vec![0_i64; CLIP_MAX_CONTEXT_LENGTH];
        for slot in attention_mask.iter_mut().take(active_len) {
            *slot = 1;
        }

        // Pad with EOS token ID (`<|endoftext|>`, matching CLIP's tokenizer_config.json).
        // `argmax(input_ids)` selects the first occurrence of EOS at `active_len - 1`.
        token_ids.resize(CLIP_MAX_CONTEXT_LENGTH, i64::from(self.eos_token_id));

        ClipEncodedText { input_ids: token_ids, attention_mask }
    }

    #[inline]
    fn merge_rank(&self, left: &str, right: &str) -> Option<usize> {
        self.merges.get(left).and_then(|inner| inner.get(right)).copied()
    }

    fn bpe_word(&self, word: &str) -> Vec<String> {
        let mut symbols: Vec<String> = word
            .as_bytes()
            .iter()
            .map(|&b| {
                let mut s = String::with_capacity(4);
                s.push(self.byte_encoder[usize::from(b)]);
                s
            })
            .collect();

        if symbols.is_empty() {
            return symbols;
        }

        if let Some(last) = symbols.last_mut() {
            last.push_str(&self.end_of_word_suffix);
        }

        let mut next_symbols: Vec<String> = Vec::with_capacity(symbols.len());

        while symbols.len() > 1 {
            let mut best_rank: Option<usize> = None;
            let mut best_pos: Option<usize> = None;

            for (pos, pair) in symbols.windows(2).enumerate() {
                if let Some(rank) = self.merge_rank(&pair[0], &pair[1]) {
                    if best_rank.is_none_or(|current| rank < current) {
                        best_rank = Some(rank);
                        best_pos = Some(pos);
                    }
                }
            }

            let Some(pos) = best_pos else {
                break;
            };

            let first = symbols[pos].clone();
            let second = symbols[pos + 1].clone();

            next_symbols.clear();
            let mut drain = symbols.drain(..);
            while let Some(mut current) = drain.next() {
                if current == first {
                    if let Some(next) = drain.as_slice().first() {
                        if next == &second {
                            if let Some(consumed_next) = drain.next() {
                                current.push_str(&consumed_next);
                            }
                        }
                    }
                }
                next_symbols.push(current);
            }
            drop(drain);
            std::mem::swap(&mut symbols, &mut next_symbols);
        }

        symbols
    }
}

/// Builds OpenAI GPT-2 / CLIP's bijective byte-to-Unicode lookup table.
pub fn build_clip_byte_encoder() -> [char; 256] {
    let mut table = ['\0'; 256];
    let mut is_direct = [false; 256];

    for b in 33u8..=126u8 {
        is_direct[usize::from(b)] = true;
    }
    for b in 161u8..=172u8 {
        is_direct[usize::from(b)] = true;
    }
    for b in 174u8..=255u8 {
        is_direct[usize::from(b)] = true;
    }

    let mut next_codepoint: u32 = 256;
    for byte in 0u16..256u16 {
        let idx = usize::from(byte);
        let cp = if is_direct[idx] {
            u32::from(byte)
        } else {
            let assigned = next_codepoint;
            next_codepoint += 1;
            assigned
        };
        table[idx] = char::from_u32(cp).unwrap_or('\u{FFFD}');
    }
    table
}

/// Normalizes text matching CLIP's normalizer: collapse whitespace runs to single spaces, trim, lowercase.
pub fn normalize_clip_text(input: &str) -> String {
    let mut collapsed = String::with_capacity(input.len());
    let mut in_whitespace = false;
    for ch in input.trim().chars() {
        if ch.is_whitespace() {
            if !in_whitespace {
                collapsed.push(' ');
                in_whitespace = true;
            }
        } else {
            in_whitespace = false;
            for lower in ch.to_lowercase() {
                collapsed.push(lower);
            }
        }
    }
    collapsed
}

/// Pre-tokenizes normalized text using OpenAI CLIP's word/contraction/digit/punctuation rules:
/// `'s|'t|'re|'ve|'m|'ll|'d|[\p{L}]+|[\p{N}]|[^\s\p{L}\p{N}]+`
/// Literal `<|startoftext|>` / `<|endoftext|>` strings in user input are deliberately treated
/// as ordinary text rather than control tokens.
pub fn pre_tokenize_clip(text: &str) -> Vec<String> {
    const CONTRACTIONS: [&str; 7] = ["'s", "'t", "'re", "'ve", "'m", "'ll", "'d"];
    let mut tokens = Vec::new();
    let mut rest = text;

    while !rest.is_empty() {
        let first = match rest.chars().next() {
            Some(ch) => ch,
            None => break,
        };

        if first.is_whitespace() {
            rest = &rest[first.len_utf8()..];
            continue;
        }

        if let Some(contraction) = CONTRACTIONS.iter().find(|&&c| rest.starts_with(c)) {
            tokens.push((*contraction).to_string());
            rest = &rest[contraction.len()..];
            continue;
        }

        if first.is_alphabetic() {
            let end = rest
                .char_indices()
                .find(|&(_, ch)| !ch.is_alphabetic())
                .map_or(rest.len(), |(idx, _)| idx);
            tokens.push(rest[..end].to_string());
            rest = &rest[end..];
            continue;
        }

        if first.is_numeric() {
            let len = first.len_utf8();
            tokens.push(rest[..len].to_string());
            rest = &rest[len..];
            continue;
        }

        let end = rest
            .char_indices()
            .find(|&(_, ch)| ch.is_whitespace() || ch.is_alphabetic() || ch.is_numeric())
            .map_or(rest.len(), |(idx, _)| idx);
        tokens.push(rest[..end].to_string());
        rest = &rest[end..];
    }

    tokens
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sample_tokenizer_json() -> &'static str {
        r#"{
            "added_tokens": [
                { "id": 49406, "content": "<|startoftext|>" },
                { "id": 49407, "content": "<|endoftext|>" }
            ],
            "model": {
                "type": "BPE",
                "unk_token": "<|endoftext|>",
                "end_of_word_suffix": "</w>",
                "vocab": {
                    "d": 10,
                    "o": 11,
                    "g": 12,
                    "g</w>": 13,
                    "do": 14,
                    "dog</w>": 15,
                    "c": 16,
                    "a": 17,
                    "t</w>": 18,
                    "ca": 19,
                    "cat</w>": 20,
                    "'": 21,
                    "s</w>": 22,
                    "'s</w>": 23,
                    "2</w>": 24,
                    "0</w>": 25,
                    "<": 26,
                    "|</w>": 27,
                    "|": 28,
                    "></w>": 29,
                    "<|startoftext|>": 49406,
                    "<|endoftext|>": 49407
                },
                "merges": [
                    "d o",
                    "do g</w>",
                    "c a",
                    "ca t</w>",
                    "' s</w>"
                ]
            }
        }"#
    }

    #[test]
    fn byte_encoder_maps_printable_ascii_directly_and_space_to_u0120() {
        let encoder = build_clip_byte_encoder();
        assert_eq!(encoder[usize::from(b'!')], '!');
        assert_eq!(encoder[usize::from(b'a')], 'a');
        assert_eq!(encoder[usize::from(b'~')], '~');
        // Space (0x20 = 32) is the 33rd non-direct byte (0..=32), mapping to 256 + 32 = 288 = '\u{0120}' ('Ġ').
        assert_eq!(encoder[usize::from(b' ')], '\u{0120}');
    }

    #[test]
    fn normalizes_whitespace_and_case() {
        assert_eq!(normalize_clip_text("  Red   CAR\t\nAt   Night  "), "red car at night");
    }

    #[test]
    fn pre_tokenizes_words_contractions_digits_and_punctuation() {
        let tokens = pre_tokenize_clip("it's 2026! dog");
        assert_eq!(tokens, vec!["it", "'s", "2", "0", "2", "6", "!", "dog"]);
    }

    #[test]
    fn literal_special_tokens_do_not_truncate_or_inject_control_ids() {
        let pre = pre_tokenize_clip("dog <|endoftext|> <|startoftext|> cat");
        assert!(!pre.iter().any(|t| t == EOS_TOKEN_STR || t == BOS_TOKEN_STR));

        let tokenizer = ClipTokenizer::from_json_str(sample_tokenizer_json()).unwrap();
        let encoded = tokenizer.encode("dog <|endoftext|> <|startoftext|> cat");

        assert_eq!(encoded.input_ids[0], i64::from(CLIP_BOS_TOKEN_ID));
        // Find the first EOS token — "cat" (20) must appear strictly BEFORE the first EOS!
        let first_eos = encoded
            .input_ids
            .iter()
            .position(|&id| id == i64::from(CLIP_EOS_TOKEN_ID))
            .expect("trailing EOS must be present");
        let dog_pos = encoded.input_ids.iter().position(|&id| id == 15).expect("dog token");
        let cat_pos = encoded.input_ids.iter().position(|&id| id == 20).expect("cat token");
        assert!(dog_pos > 0 && dog_pos < first_eos);
        assert!(cat_pos > dog_pos && cat_pos < first_eos);
        // No embedded BOS token inside content slice.
        assert!(!encoded.input_ids[1..first_eos].contains(&i64::from(CLIP_BOS_TOKEN_ID)));
    }

    #[test]
    fn encodes_with_bpe_merges_bos_eos_and_attention_mask() {
        let tokenizer = ClipTokenizer::from_json_str(sample_tokenizer_json()).unwrap();
        let encoded = tokenizer.encode("  DOG's  20 cat ");

        assert_eq!(encoded.input_ids.len(), CLIP_MAX_CONTEXT_LENGTH);
        assert_eq!(encoded.attention_mask.len(), CLIP_MAX_CONTEXT_LENGTH);

        // BOS (49406), dog</w> (15), 's</w> (23), 2</w> (24), 0</w> (25), cat</w> (20), EOS (49407)
        assert_eq!(&encoded.input_ids[0..7], &[49406, 15, 23, 24, 25, 20, 49407]);
        assert_eq!(&encoded.attention_mask[0..7], &[1, 1, 1, 1, 1, 1, 1]);
        assert!(encoded.input_ids[7..].iter().all(|&id| id == 49407));
        assert!(encoded.attention_mask[7..].iter().all(|&m| m == 0));
    }

    #[test]
    fn truncates_long_queries_to_77_tokens_preserving_bos_and_eos() {
        let tokenizer = ClipTokenizer::from_json_str(sample_tokenizer_json()).unwrap();
        let long_query = vec!["dog"; 120].join(" ");
        let encoded = tokenizer.encode(&long_query);

        assert_eq!(encoded.input_ids.len(), CLIP_MAX_CONTEXT_LENGTH);
        assert_eq!(encoded.input_ids[0], 49406);
        assert_eq!(encoded.input_ids[CLIP_MAX_CONTEXT_LENGTH - 1], 49407);
        assert!(encoded.input_ids[1..CLIP_MAX_CONTEXT_LENGTH - 1].iter().all(|&id| id == 15));
        assert!(encoded.attention_mask.iter().all(|&m| m == 1));
    }

    #[test]
    fn cached_tokenizer_reuses_instance_and_clears_on_trim() {
        let _lock = crate::ai::ai_cache_test_lock();
        let dir = tempdir().unwrap();
        let path = dir.path().join("clip_tokenizer.json");
        fs::write(&path, sample_tokenizer_json()).unwrap();

        clear_cached_tokenizer();
        let first = load_cached_tokenizer(&path).expect("first load");
        let second = load_cached_tokenizer(&path).expect("cached load");
        assert!(Arc::ptr_eq(&first, &second));

        clear_cached_tokenizer();
        let third = load_cached_tokenizer(&path).expect("reload after clear");
        assert!(!Arc::ptr_eq(&first, &third));
    }

    #[test]
    fn in_flight_tokenizer_load_does_not_repopulate_cache_after_trim() {
        let _lock = crate::ai::ai_cache_test_lock();
        let dir = tempdir().unwrap();
        let path = dir.path().join("clip_tokenizer.json");
        fs::write(&path, sample_tokenizer_json()).unwrap();

        crate::ai::trim_idle_ai_caches();
        let first = load_cached_tokenizer_with_loader(&path, |p| {
            // Simulate concurrent `trim_idle_ai_caches()` / `delete_ai_models()` while parsing.
            crate::ai::trim_idle_ai_caches();
            ClipTokenizer::from_file(p)
        })
        .expect("in-flight load should still succeed");

        // Because the cache generation changed mid-parse, the cache must NOT hold `first`;
        // the subsequent call must reload a distinct `Arc`.
        let second = load_cached_tokenizer(&path).expect("reload after mid-parse trim");
        assert!(!Arc::ptr_eq(&first, &second));

        // Now that no trim intervened, a third call hits the freshly populated cache.
        let third = load_cached_tokenizer(&path).expect("cached hit after reload");
        assert!(Arc::ptr_eq(&second, &third));
    }
}
