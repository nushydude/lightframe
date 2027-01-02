//! Bounded animated GIF and WebP inspection and on-demand composited frame decoding.
use crate::image_resource_policy::{self, ImageSource, OperationClass, PolicyLimits};
use crate::path_normalization::normalize_path_for_key;
use crate::thumbnails::{self, GeneratedImageAsset};
use image::codecs::gif::GifDecoder;
use image::codecs::png::PngEncoder;
use image::codecs::webp::WebPDecoder;
use image::{AnimationDecoder, ExtendedColorType, ImageDecoder, ImageEncoder};
use serde::Serialize;
use std::collections::VecDeque;
use std::io::{Cursor, ErrorKind, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

pub(crate) const MAX_ANIMATION_FRAMES: usize = 600;
const ANIMATION_FRAME_CACHE_VERSION: &str = "anim-frame-v1";
const MAX_ANIMATION_CACHE_STREAMS: usize = 3;
const MAX_ANIMATION_CACHE_BYTES: usize = 48 * 1024 * 1024;
const MAX_CACHED_SOURCE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_CACHED_PNG_FRAMES_PER_STREAM: usize = 8;
const DECODER_IDLE_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CONSECUTIVE_GIF_PADDING_BYTES: usize = 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnimationInfo {
    pub is_animated: bool,
    pub frame_count: usize,
    pub durations_ms: Vec<u32>,
}

fn non_animated_info() -> AnimationInfo {
    AnimationInfo { is_animated: false, frame_count: 1, durations_ms: Vec::new() }
}

/// Normalize frame delays using standard browser/viewer convention:
/// GIF `0ms` and `<= 10ms` delays normalize to `100ms` (preventing 100fps+ runaway),
/// while longer delays are preserved up to 60 seconds.
fn normalize_frame_delay_ms(ms: u32) -> u32 {
    if ms <= 10 {
        100
    } else {
        ms.min(60_000)
    }
}

fn normalized_ext(path: &Path) -> Option<String> {
    path.extension().and_then(|ext| ext.to_str()).map(|ext| ext.to_ascii_lowercase())
}

fn validate_animation_dimensions(
    width: u32,
    height: u32,
    operation: OperationClass,
) -> Result<(), String> {
    let limits = PolicyLimits::for_active_operation(operation);
    image_resource_policy::validate_dimensions(width, height, &limits).map_err(|error| {
        image_resource_policy::record_rejection(operation);
        error.to_string()
    })?;
    image_resource_policy::validate_working_memory(width, height, 4, 2, &limits).map_err(
        |error| {
            image_resource_policy::record_rejection(operation);
            error.to_string()
        },
    )?;
    Ok(())
}

fn read_u8<R: Read>(reader: &mut R) -> std::io::Result<u8> {
    let mut byte = [0u8; 1];
    reader.read_exact(&mut byte)?;
    Ok(byte[0])
}

fn skip_exact_bytes<R: Read>(reader: &mut R, mut count: usize) -> std::io::Result<()> {
    let mut scratch = [0u8; 256];
    while count > 0 {
        let step = count.min(scratch.len());
        reader.read_exact(&mut scratch[..step])?;
        count -= step;
    }
    Ok(())
}

fn skip_gif_sub_blocks<R: Read>(reader: &mut R) -> Result<(), String> {
    let mut block_count: usize = 0;
    loop {
        if block_count.is_multiple_of(256) {
            crate::media_executor::checkpoint()?;
        }
        block_count = block_count.saturating_add(1);
        let sub_len = read_u8(reader)
            .map_err(|error| format!("Invalid GIF image: truncated sub-block: {error}"))?;
        if sub_len == 0 {
            return Ok(());
        }
        skip_exact_bytes(reader, usize::from(sub_len))
            .map_err(|error| format!("Invalid GIF image: truncated sub-block data: {error}"))?;
    }
}

/// Lightweight GIF header and frame-delay inspection without LZW decoding or RGBA allocation.
fn inspect_gif_animation(path: &Path) -> Result<AnimationInfo, String> {
    crate::media_executor::checkpoint()?;
    let source = ImageSource::open(path, OperationClass::MetadataOnly).map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::MetadataOnly);
        error.to_string()
    })?;
    let mut reader = source.reader().map_err(|error| error.to_string())?;

    let mut header = [0u8; 13];
    reader
        .read_exact(&mut header)
        .map_err(|error| format!("Invalid GIF image: truncated header: {error}"))?;
    if &header[0..6] != b"GIF87a" && &header[0..6] != b"GIF89a" {
        return Err("Invalid GIF image: unrecognized signature".into());
    }

    let width = u32::from(u16::from_le_bytes([header[6], header[7]]));
    let height = u32::from(u16::from_le_bytes([header[8], header[9]]));
    validate_animation_dimensions(width, height, OperationClass::MetadataOnly)?;

    let packed = header[10];
    if (packed & 0x80) != 0 {
        let gct_bytes = 3usize * (1usize << (usize::from(packed & 0x07) + 1));
        skip_exact_bytes(&mut reader, gct_bytes)
            .map_err(|error| format!("Invalid GIF image: truncated global color table: {error}"))?;
    }

    let mut durations_ms = Vec::new();
    let mut pending_delay_cs: Option<u16> = None;
    let mut consecutive_padding = 0usize;

    while durations_ms.len() < MAX_ANIMATION_FRAMES {
        crate::media_executor::checkpoint()?;
        let introducer = match read_u8(&mut reader) {
            Ok(byte) => byte,
            Err(error) if error.kind() == ErrorKind::UnexpectedEof => {
                if !durations_ms.is_empty() {
                    break;
                }
                return Err(format!("Invalid GIF image: unexpected end of file: {error}"));
            }
            Err(error) => return Err(format!("Invalid GIF image: read failure: {error}")),
        };

        match introducer {
            0x3B => break, // GIF Trailer
            0x21 => {
                consecutive_padding = 0;
                let label = read_u8(&mut reader).map_err(|error| {
                    format!("Invalid GIF image: truncated extension label: {error}")
                })?;
                if label == 0xF9 {
                    // Graphic Control Extension
                    let sub_len = read_u8(&mut reader).map_err(|error| {
                        format!("Invalid GIF image: truncated graphic control extension: {error}")
                    })?;
                    if sub_len > 0 {
                        let mut gce = [0u8; 255];
                        reader.read_exact(&mut gce[..usize::from(sub_len)]).map_err(|error| {
                            format!(
                                "Invalid GIF image: truncated graphic control extension data: {error}"
                            )
                        })?;
                        if sub_len >= 4 {
                            pending_delay_cs = Some(u16::from_le_bytes([gce[1], gce[2]]));
                        }
                        skip_gif_sub_blocks(&mut reader)?;
                    }
                } else {
                    skip_gif_sub_blocks(&mut reader)?;
                }
            }
            0x2C => {
                consecutive_padding = 0;
                let mut desc = [0u8; 9];
                reader.read_exact(&mut desc).map_err(|error| {
                    format!("Invalid GIF image: truncated image descriptor: {error}")
                })?;
                let frame_packed = desc[8];
                if (frame_packed & 0x80) != 0 {
                    let lct_bytes = 3usize * (1usize << (usize::from(frame_packed & 0x07) + 1));
                    skip_exact_bytes(&mut reader, lct_bytes).map_err(|error| {
                        format!("Invalid GIF image: truncated local color table: {error}")
                    })?;
                }
                // LZW minimum code size byte followed by compressed image data sub-blocks.
                let _lzw_min_code_size = read_u8(&mut reader).map_err(|error| {
                    format!("Invalid GIF image: truncated LZW code size: {error}")
                })?;
                skip_gif_sub_blocks(&mut reader)?;

                let delay_ms = u32::from(pending_delay_cs.take().unwrap_or(0)).saturating_mul(10);
                durations_ms.push(normalize_frame_delay_ms(delay_ms));
            }
            0x00 => {
                consecutive_padding += 1;
                if consecutive_padding > MAX_CONSECUTIVE_GIF_PADDING_BYTES {
                    if !durations_ms.is_empty() {
                        break;
                    }
                    return Err("Invalid GIF image: excessive zero padding".into());
                }
            }
            other => {
                if !durations_ms.is_empty() {
                    break;
                }
                return Err(format!(
                    "Invalid GIF image: unexpected block introducer 0x{other:02x}"
                ));
            }
        }
    }

    if durations_ms.is_empty() {
        return Err("Invalid GIF image: no image frames found".into());
    }
    if durations_ms.len() <= 1 {
        return Ok(non_animated_info());
    }
    Ok(AnimationInfo { is_animated: true, frame_count: durations_ms.len(), durations_ms })
}

/// Lightweight RIFF/WebP header and `ANMF` frame-delay inspection without VP8/VP8L decoding.
fn inspect_webp_animation(path: &Path) -> Result<AnimationInfo, String> {
    crate::media_executor::checkpoint()?;
    let source = ImageSource::open(path, OperationClass::MetadataOnly).map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::MetadataOnly);
        error.to_string()
    })?;
    let file_len = source.encoded_len();
    let mut reader = source.reader().map_err(|error| error.to_string())?;

    let mut riff_header = [0u8; 12];
    reader
        .read_exact(&mut riff_header)
        .map_err(|error| format!("Invalid WebP image: truncated RIFF header: {error}"))?;
    if &riff_header[0..4] != b"RIFF" || &riff_header[8..12] != b"WEBP" {
        return Err("Invalid WebP image: unrecognized RIFF/WEBP header".into());
    }
    let riff_size =
        u32::from_le_bytes([riff_header[4], riff_header[5], riff_header[6], riff_header[7]]);
    if riff_size < 4 {
        return Err("Invalid WebP image: invalid RIFF chunk size".into());
    }
    let riff_end = 8u64.saturating_add(u64::from(riff_size)).min(file_len);
    let mut pos: u64 = 12;

    if pos + 8 > riff_end {
        return Err("Invalid WebP image: missing primary chunk".into());
    }
    let mut first_chunk = [0u8; 8];
    reader
        .read_exact(&mut first_chunk)
        .map_err(|error| format!("Invalid WebP image: truncated chunk header: {error}"))?;
    let first_fourcc = [first_chunk[0], first_chunk[1], first_chunk[2], first_chunk[3]];
    let first_size =
        u32::from_le_bytes([first_chunk[4], first_chunk[5], first_chunk[6], first_chunk[7]]);
    let first_padded = u64::from(first_size) + u64::from(first_size & 1);
    if pos.saturating_add(8).saturating_add(u64::from(first_size)) > riff_end {
        return Err("Invalid WebP image: primary chunk exceeds container bounds".into());
    }

    match &first_fourcc {
        b"VP8 " | b"VP8L" => {
            // Simple WebP containers cannot be animated.
            return Ok(non_animated_info());
        }
        b"VP8X" => {
            if first_size < 10 {
                return Err("Invalid WebP image: truncated VP8X header".into());
            }
            let mut vp8x = [0u8; 10];
            reader
                .read_exact(&mut vp8x)
                .map_err(|error| format!("Invalid WebP image: truncated VP8X payload: {error}"))?;
            let flags = vp8x[0];
            if (flags & 0x02) == 0 {
                return Ok(non_animated_info());
            }
            let width = 1u32.saturating_add(u32::from_le_bytes([vp8x[4], vp8x[5], vp8x[6], 0]));
            let height = 1u32.saturating_add(u32::from_le_bytes([vp8x[7], vp8x[8], vp8x[9], 0]));
            validate_animation_dimensions(width, height, OperationClass::MetadataOnly)?;

            let remaining = first_padded.saturating_sub(10);
            if remaining > 0 {
                let skip = i64::try_from(remaining)
                    .map_err(|_| "Invalid WebP image: VP8X chunk too large".to_string())?;
                reader
                    .seek(SeekFrom::Current(skip))
                    .map_err(|error| format!("Invalid WebP image: seek failed: {error}"))?;
            }
            pos = pos.saturating_add(8).saturating_add(first_padded);
        }
        _ => return Err("Invalid WebP image: unsupported primary chunk".into()),
    }

    let mut durations_ms = Vec::new();
    while pos.saturating_add(8) <= riff_end && durations_ms.len() < MAX_ANIMATION_FRAMES {
        crate::media_executor::checkpoint()?;
        let mut chunk_header = [0u8; 8];
        match reader.read_exact(&mut chunk_header) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::UnexpectedEof => break,
            Err(error) => {
                return Err(format!("Invalid WebP image: chunk header read failed: {error}"));
            }
        }
        let fourcc = [chunk_header[0], chunk_header[1], chunk_header[2], chunk_header[3]];
        let chunk_size = u32::from_le_bytes([
            chunk_header[4],
            chunk_header[5],
            chunk_header[6],
            chunk_header[7],
        ]);
        let padded_size = u64::from(chunk_size) + u64::from(chunk_size & 1);
        if pos.saturating_add(8).saturating_add(u64::from(chunk_size)) > riff_end {
            if !durations_ms.is_empty() {
                break;
            }
            return Err("Invalid WebP image: chunk exceeds container bounds".into());
        }

        if &fourcc == b"ANMF" {
            if chunk_size < 16 {
                return Err("Invalid WebP image: truncated ANMF chunk".into());
            }
            let mut anmf_header = [0u8; 16];
            reader
                .read_exact(&mut anmf_header)
                .map_err(|error| format!("Invalid WebP image: truncated ANMF header: {error}"))?;
            let duration_ms =
                u32::from_le_bytes([anmf_header[12], anmf_header[13], anmf_header[14], 0]);
            durations_ms.push(normalize_frame_delay_ms(duration_ms));

            let remaining = padded_size.saturating_sub(16);
            if remaining > 0 {
                let skip = i64::try_from(remaining)
                    .map_err(|_| "Invalid WebP image: ANMF chunk too large".to_string())?;
                reader
                    .seek(SeekFrom::Current(skip))
                    .map_err(|error| format!("Invalid WebP image: ANMF seek failed: {error}"))?;
            }
        } else if padded_size > 0 {
            let skip = i64::try_from(padded_size)
                .map_err(|_| "Invalid WebP image: chunk too large".to_string())?;
            reader
                .seek(SeekFrom::Current(skip))
                .map_err(|error| format!("Invalid WebP image: chunk seek failed: {error}"))?;
        }

        pos = pos.saturating_add(8).saturating_add(padded_size);
    }

    source.validate_unchanged().map_err(|error| error.to_string())?;

    if durations_ms.len() <= 1 {
        return Ok(non_animated_info());
    }
    Ok(AnimationInfo { is_animated: true, frame_count: durations_ms.len(), durations_ms })
}

type EncodedFramePng = (Vec<u8>, Option<(u32, u32)>);

fn encode_frame_png_bytes(frame: image::Frame) -> Result<EncodedFramePng, String> {
    let buffer = frame.into_buffer();
    let (width, height) = buffer.dimensions();
    let mut png_bytes = Vec::new();
    let encoder = PngEncoder::new(&mut png_bytes);
    encoder
        .write_image(buffer.as_raw(), width, height, ExtendedColorType::Rgba8)
        .map_err(|error| format!("Failed to encode animation frame as PNG: {error}"))?;
    drop(buffer);
    Ok((png_bytes, Some((width, height))))
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct AnimationSourceKey {
    normalized_path: String,
    size_bytes: u64,
    modified_epoch_nanos: u128,
}

fn check_cancel_flag(cancel: &Option<Arc<AtomicBool>>) -> Result<(), String> {
    if cancel.as_ref().is_some_and(|flag| flag.load(Ordering::Acquire)) {
        Err("Media request canceled".into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
static TEST_DECODED_FRAME_COUNTS: std::sync::OnceLock<
    Mutex<std::collections::HashMap<String, usize>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
fn record_test_frame_decoded(normalized_path: &str) {
    let counts = TEST_DECODED_FRAME_COUNTS.get_or_init(|| Mutex::new(Default::default()));
    let mut guard = counts.lock().unwrap_or_else(|error| error.into_inner());
    *guard.entry(normalized_path.to_owned()).or_insert(0) += 1;
}

#[cfg(test)]
fn test_decoded_frame_count(path: &Path) -> usize {
    let key = normalize_path_for_key(path);
    TEST_DECODED_FRAME_COUNTS
        .get()
        .and_then(|counts| counts.lock().ok().and_then(|guard| guard.get(&key).copied()))
        .unwrap_or(0)
}

#[cfg(test)]
fn reset_test_decoded_frame_count(path: &Path) {
    let key = normalize_path_for_key(path);
    if let Some(counts) = TEST_DECODED_FRAME_COUNTS.get() {
        if let Ok(mut guard) = counts.lock() {
            guard.remove(&key);
        }
    }
}

fn open_in_memory_frames(
    source_bytes: Arc<[u8]>,
    ext: &str,
) -> Result<((u32, u32), image::Frames<'static>), String> {
    let cursor = Cursor::new(source_bytes);
    match ext {
        "gif" => {
            let decoder =
                GifDecoder::new(cursor).map_err(|error| format!("Invalid GIF image: {error}"))?;
            let (width, height) = decoder.dimensions();
            validate_animation_dimensions(width, height, OperationClass::Preview)?;
            Ok(((width, height), decoder.into_frames()))
        }
        "webp" => {
            let decoder =
                WebPDecoder::new(cursor).map_err(|error| format!("Invalid WebP image: {error}"))?;
            if !decoder.has_animation() {
                return Err("WebP image is not animated".into());
            }
            let (width, height) = decoder.dimensions();
            validate_animation_dimensions(width, height, OperationClass::Preview)?;
            Ok(((width, height), decoder.into_frames()))
        }
        _ => Err("Unsupported animation format".into()),
    }
}

fn stream_base_footprint_bytes(source_len: usize, width: u32, height: u32) -> Option<usize> {
    let canvas_bytes = usize::try_from(width)
        .ok()?
        .checked_mul(usize::try_from(height).ok()?)?
        .checked_mul(4)?
        .checked_mul(2)?;
    source_len.checked_add(canvas_bytes)
}

struct CachedAnimationStream {
    key: AnimationSourceKey,
    ext: String,
    source_bytes: Arc<[u8]>,
    dimensions: (u32, u32),
    frames: image::Frames<'static>,
    next_frame_index: usize,
    recent_pngs: VecDeque<(usize, Vec<u8>)>,
    base_bytes: usize,
    png_cache_bytes: usize,
}

impl CachedAnimationStream {
    fn total_bytes(&self) -> usize {
        self.base_bytes.saturating_add(self.png_cache_bytes)
    }

    fn lookup_recent_png(&self, frame_index: usize) -> Option<Vec<u8>> {
        self.recent_pngs.iter().find(|(idx, _)| *idx == frame_index).map(|(_, bytes)| bytes.clone())
    }

    fn record_recent_png(&mut self, frame_index: usize, png_bytes: Vec<u8>, max_budget: usize) {
        if png_bytes.len() > max_budget / 2 {
            return;
        }
        if let Some(pos) = self.recent_pngs.iter().position(|(idx, _)| *idx == frame_index) {
            if let Some((_, old)) = self.recent_pngs.remove(pos) {
                self.png_cache_bytes = self.png_cache_bytes.saturating_sub(old.len());
            }
        }
        while self.recent_pngs.len() >= MAX_CACHED_PNG_FRAMES_PER_STREAM
            || self.total_bytes().saturating_add(png_bytes.len()) > max_budget
        {
            let Some((_, evicted)) = self.recent_pngs.pop_front() else {
                break;
            };
            self.png_cache_bytes = self.png_cache_bytes.saturating_sub(evicted.len());
        }
        if self.total_bytes().saturating_add(png_bytes.len()) <= max_budget {
            self.png_cache_bytes = self.png_cache_bytes.saturating_add(png_bytes.len());
            self.recent_pngs.push_back((frame_index, png_bytes));
        }
    }

    fn rewind(&mut self) -> Result<(), String> {
        let (_, frames) = open_in_memory_frames(Arc::clone(&self.source_bytes), &self.ext)?;
        self.frames = frames;
        self.next_frame_index = 0;
        Ok(())
    }

    fn decode_frame(
        &mut self,
        target_index: usize,
        cancel: &Option<Arc<AtomicBool>>,
        max_budget: usize,
    ) -> Result<EncodedFramePng, String> {
        check_cancel_flag(cancel)?;
        if let Some(cached_png) = self.lookup_recent_png(target_index) {
            return Ok((cached_png, Some(self.dimensions)));
        }

        if target_index < self.next_frame_index {
            self.rewind()?;
        }

        while self.next_frame_index <= target_index {
            check_cancel_flag(cancel)?;
            let current_index = self.next_frame_index;
            let frame = match self.frames.next() {
                Some(Ok(frame)) => frame,
                Some(Err(error)) => {
                    return Err(format!(
                        "Failed to decode {} frame {current_index}: {error}",
                        self.ext.to_ascii_uppercase()
                    ));
                }
                None => {
                    return Err(format!("Animation frame index {target_index} is out of bounds"));
                }
            };
            self.next_frame_index += 1;
            #[cfg(test)]
            record_test_frame_decoded(&self.key.normalized_path);

            if current_index == target_index {
                let encoded = encode_frame_png_bytes(frame)?;
                self.record_recent_png(target_index, encoded.0.clone(), max_budget);
                return Ok(encoded);
            }
        }

        Err(format!("Animation frame index {target_index} is out of bounds"))
    }
}

struct AnimationStreamCache {
    streams: VecDeque<CachedAnimationStream>,
    max_streams: usize,
    max_bytes: usize,
}

impl AnimationStreamCache {
    fn new(max_streams: usize, max_bytes: usize) -> Self {
        Self { streams: VecDeque::new(), max_streams, max_bytes }
    }

    fn total_bytes(&self) -> usize {
        self.streams.iter().map(CachedAnimationStream::total_bytes).sum()
    }

    fn evict_to_fit(&mut self, incoming_bytes: usize) {
        while self.streams.len() >= self.max_streams
            || self.total_bytes().saturating_add(incoming_bytes) > self.max_bytes
        {
            if self.streams.pop_front().is_none() {
                break;
            }
        }
    }

    fn try_decode_cached(
        &mut self,
        key: &AnimationSourceKey,
        frame_index: usize,
        cancel: &Option<Arc<AtomicBool>>,
    ) -> Option<Result<EncodedFramePng, String>> {
        let pos = self.streams.iter().position(|stream| stream.key == *key)?;
        let mut stream = self.streams.remove(pos)?;
        let budget_for_stream =
            self.max_bytes.saturating_sub(self.total_bytes()).max(stream.base_bytes);
        let result = stream.decode_frame(frame_index, cancel, budget_for_stream);
        // Keep stream cached unless the decoder hit a fatal stream error (OOB/cancel stays valid).
        let keep = match &result {
            Ok(_) => true,
            Err(message) => {
                message.contains("out of bounds") || message == "Media request canceled"
            }
        };
        if keep {
            self.evict_to_fit(stream.total_bytes());
            if stream.total_bytes() <= self.max_bytes {
                self.streams.push_back(stream);
            }
        }
        Some(result)
    }

    fn insert_and_decode(
        &mut self,
        key: AnimationSourceKey,
        ext: String,
        source_bytes: Vec<u8>,
        frame_index: usize,
        cancel: &Option<Arc<AtomicBool>>,
    ) -> Result<EncodedFramePng, String> {
        // Evict any stale entry for the same file path (e.g., modified on disk).
        self.streams.retain(|stream| stream.key.normalized_path != key.normalized_path);

        let shared_bytes: Arc<[u8]> = Arc::from(source_bytes);
        let (dimensions, frames) = open_in_memory_frames(Arc::clone(&shared_bytes), &ext)?;
        let base_bytes =
            stream_base_footprint_bytes(shared_bytes.len(), dimensions.0, dimensions.1)
                .unwrap_or(usize::MAX);

        let mut stream = CachedAnimationStream {
            key,
            ext,
            source_bytes: shared_bytes,
            dimensions,
            frames,
            next_frame_index: 0,
            recent_pngs: VecDeque::new(),
            base_bytes,
            png_cache_bytes: 0,
        };

        let cacheable = base_bytes <= self.max_bytes;
        let result =
            stream.decode_frame(frame_index, cancel, if cacheable { self.max_bytes } else { 0 });

        let keep = cacheable
            && match &result {
                Ok(_) => true,
                Err(message) => {
                    message.contains("out of bounds") || message == "Media request canceled"
                }
            };
        if keep {
            self.evict_to_fit(stream.total_bytes());
            if stream.total_bytes() <= self.max_bytes {
                self.streams.push_back(stream);
            }
        }

        result
    }
}

enum DecoderCommand {
    TryDecodeCached {
        key: AnimationSourceKey,
        frame_index: usize,
        cancel: Option<Arc<AtomicBool>>,
        reply: mpsc::SyncSender<Option<Result<EncodedFramePng, String>>>,
    },
    InsertAndDecode {
        key: AnimationSourceKey,
        ext: String,
        source_bytes: Vec<u8>,
        frame_index: usize,
        cancel: Option<Arc<AtomicBool>>,
        reply: mpsc::SyncSender<Result<EncodedFramePng, String>>,
    },
    Clear {
        reply: mpsc::SyncSender<()>,
    },
}

static DECODER_WORKER: Mutex<Option<mpsc::Sender<DecoderCommand>>> = Mutex::new(None);

fn run_decoder_worker_loop(rx: mpsc::Receiver<DecoderCommand>) {
    let mut cache =
        AnimationStreamCache::new(MAX_ANIMATION_CACHE_STREAMS, MAX_ANIMATION_CACHE_BYTES);
    loop {
        let cmd = match rx.recv_timeout(DECODER_IDLE_TIMEOUT) {
            Ok(cmd) => cmd,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let mut guard = DECODER_WORKER.lock().unwrap_or_else(|error| error.into_inner());
                match rx.try_recv() {
                    Ok(cmd) => {
                        drop(guard);
                        cmd
                    }
                    Err(mpsc::TryRecvError::Empty | mpsc::TryRecvError::Disconnected) => {
                        *guard = None;
                        return;
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
        };

        match cmd {
            DecoderCommand::TryDecodeCached { key, frame_index, cancel, reply } => {
                let outcome = cache.try_decode_cached(&key, frame_index, &cancel);
                let _ = reply.send(outcome);
            }
            DecoderCommand::InsertAndDecode {
                key,
                ext,
                source_bytes,
                frame_index,
                cancel,
                reply,
            } => {
                let outcome = cache.insert_and_decode(key, ext, source_bytes, frame_index, &cancel);
                let _ = reply.send(outcome);
            }
            DecoderCommand::Clear { reply } => {
                cache.streams.clear();
                let _ = reply.send(());
            }
        }
    }
}

fn try_send_to_existing_decoder(cmd: DecoderCommand) -> bool {
    let mut guard = DECODER_WORKER.lock().unwrap_or_else(|error| error.into_inner());
    let Some(sender) = guard.as_ref() else {
        return false;
    };
    if sender.send(cmd).is_ok() {
        true
    } else {
        *guard = None;
        false
    }
}

fn send_to_decoder_worker(cmd: DecoderCommand) -> Result<(), String> {
    let mut guard = DECODER_WORKER.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(sender) = guard.as_ref() {
        if let Err(mpsc::SendError(returned)) = sender.send(cmd) {
            *guard = None;
            return spawn_and_send_decoder_worker(&mut guard, returned);
        }
        return Ok(());
    }
    spawn_and_send_decoder_worker(&mut guard, cmd)
}

fn spawn_and_send_decoder_worker(
    guard: &mut Option<mpsc::Sender<DecoderCommand>>,
    cmd: DecoderCommand,
) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("animation-decoder".into())
        .spawn(move || run_decoder_worker_loop(rx))
        .map_err(|error| format!("Failed to start animation decoder worker: {error}"))?;
    tx.send(cmd).map_err(|_| "Animation decoder worker disconnected".to_string())?;
    *guard = Some(tx);
    Ok(())
}

pub(crate) fn clear_animation_decoder_cache() {
    let (reply_tx, reply_rx) = mpsc::sync_channel(1);
    if try_send_to_existing_decoder(DecoderCommand::Clear { reply: reply_tx }) {
        let _ = reply_rx.recv();
    }
}

/// Streaming fallback for oversized animation files that exceed the in-memory decoder cache cap.
fn decode_animation_frame_streaming(
    path: &Path,
    ext: &str,
    frame_index: usize,
) -> Result<EncodedFramePng, String> {
    crate::media_executor::checkpoint()?;
    let source = ImageSource::open(path, OperationClass::Preview).map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Preview);
        error.to_string()
    })?;
    let reader = source.reader().map_err(|error| error.to_string())?;

    let mut frames = match ext {
        "gif" => {
            let decoder =
                GifDecoder::new(reader).map_err(|error| format!("Invalid GIF image: {error}"))?;
            let (width, height) = decoder.dimensions();
            validate_animation_dimensions(width, height, OperationClass::Preview)?;
            decoder.into_frames()
        }
        "webp" => {
            let decoder =
                WebPDecoder::new(reader).map_err(|error| format!("Invalid WebP image: {error}"))?;
            if !decoder.has_animation() {
                return Err("WebP image is not animated".into());
            }
            let (width, height) = decoder.dimensions();
            validate_animation_dimensions(width, height, OperationClass::Preview)?;
            decoder.into_frames()
        }
        _ => return Err("Unsupported animation format".into()),
    };

    #[cfg(test)]
    let normalized = normalize_path_for_key(path);

    for current_index in 0..=frame_index {
        crate::media_executor::checkpoint()?;
        let frame = match frames.next() {
            Some(Ok(frame)) => frame,
            Some(Err(error)) => {
                return Err(format!(
                    "Failed to decode {} frame {current_index}: {error}",
                    ext.to_ascii_uppercase()
                ));
            }
            None => {
                return Err(format!("Animation frame index {frame_index} is out of bounds"));
            }
        };
        #[cfg(test)]
        record_test_frame_decoded(&normalized);
        if current_index == frame_index {
            return encode_frame_png_bytes(frame);
        }
    }

    Err(format!("Animation frame index {frame_index} is out of bounds"))
}

fn decode_animation_frame_png(
    path: &Path,
    ext: &str,
    frame_index: usize,
) -> Result<EncodedFramePng, String> {
    crate::media_executor::checkpoint()?;
    let metadata = thumbnails::resolve_source_metadata(path, None, None)?;
    image_resource_policy::validate_input_bytes(
        metadata.size_bytes,
        &PolicyLimits::for_active_operation(OperationClass::Preview),
    )
    .map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Preview);
        error.to_string()
    })?;

    if metadata.size_bytes > MAX_CACHED_SOURCE_BYTES {
        return decode_animation_frame_streaming(path, ext, frame_index);
    }

    let key = AnimationSourceKey {
        normalized_path: normalize_path_for_key(path),
        size_bytes: metadata.size_bytes,
        modified_epoch_nanos: metadata.modified_epoch_nanos,
    };
    let cancel = crate::media_executor::current_cancel_flag();

    let (hit_tx, hit_rx) = mpsc::sync_channel(1);
    if try_send_to_existing_decoder(DecoderCommand::TryDecodeCached {
        key: key.clone(),
        frame_index,
        cancel: cancel.clone(),
        reply: hit_tx,
    }) {
        if let Ok(Some(result)) = hit_rx.recv() {
            return result;
        }
    }

    crate::media_executor::checkpoint()?;
    let source = ImageSource::open(path, OperationClass::Preview).map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Preview);
        error.to_string()
    })?;
    if source.encoded_len() != metadata.size_bytes || source.encoded_len() > MAX_CACHED_SOURCE_BYTES
    {
        return Err("Animation source changed during decoding".into());
    }
    let source_bytes = source.read_bytes().map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Preview);
        error.to_string()
    })?;
    if source_bytes.len() as u64 != metadata.size_bytes {
        return Err("Animation source changed during decoding".into());
    }
    source.validate_unchanged().map_err(|error| error.to_string())?;
    drop(source);

    let (reply_tx, reply_rx) = mpsc::sync_channel(1);
    send_to_decoder_worker(DecoderCommand::InsertAndDecode {
        key,
        ext: ext.to_owned(),
        source_bytes,
        frame_index,
        cancel,
        reply: reply_tx,
    })?;
    reply_rx.recv().map_err(|_| "Animation decoder worker disconnected".to_string())?
}

pub(crate) fn get_animation_info_for_path(path: &Path) -> Result<AnimationInfo, String> {
    crate::media_executor::checkpoint()?;
    let Some(ext) = normalized_ext(path) else {
        return Ok(non_animated_info());
    };
    match ext.as_str() {
        "gif" => inspect_gif_animation(path),
        "webp" => inspect_webp_animation(path),
        _ => Ok(non_animated_info()),
    }
}

#[cfg(test)]
pub(crate) fn get_animation_frame_for_path(
    path: &Path,
    frame_index: usize,
    cache_root: &Path,
) -> Result<GeneratedImageAsset, String> {
    let generation = thumbnails::CacheGeneration::capture(cache_root)?;
    get_animation_frame_for_path_with_generation(path, frame_index, cache_root, generation)
}

pub(crate) fn get_animation_frame_for_path_with_generation(
    path: &Path,
    frame_index: usize,
    cache_root: &Path,
    generation: thumbnails::CacheGeneration,
) -> Result<GeneratedImageAsset, String> {
    generation.ensure_current()?;
    if frame_index >= MAX_ANIMATION_FRAMES {
        return Err(format!(
            "Animation frame index {frame_index} exceeds maximum supported frame limit ({MAX_ANIMATION_FRAMES})"
        ));
    }

    let Some(ext) = normalized_ext(path) else {
        return Err("Unsupported animation format".into());
    };
    if ext != "gif" && ext != "webp" {
        return Err("Frame stepping is supported for animated GIF and WebP images".into());
    }

    // Check file-size / source policy before reading cache or decoding.
    image_resource_policy::validate_file_size(path, OperationClass::Preview).map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Preview);
        error.to_string()
    })?;

    let cache_key =
        format!("{ANIMATION_FRAME_CACHE_VERSION}|{}|{frame_index}", normalize_path_for_key(path));
    thumbnails::get_or_create_cached_png_asset_with_generation(
        path,
        cache_root,
        &cache_key,
        generation,
        || decode_animation_frame_png(path, &ext, frame_index),
    )
}

#[cfg(test)]
pub(crate) fn lock_decoder_cache_for_test() -> std::sync::MutexGuard<'static, ()> {
    tests::CACHE_OBSERVATION_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media_executor::{MediaExecutor, MediaRequest, Priority};
    use image::codecs::gif::GifEncoder;
    use image::codecs::webp::WebPEncoder;
    use image::{Delay, Frame, Rgba, RgbaImage};
    use std::fs::File;

    fn write_gif_frames(path: &Path, specs: &[(Rgba<u8>, u32)]) {
        let file = File::create(path).unwrap();
        let mut encoder = GifEncoder::new(file);
        let frames = specs.iter().map(|(color, delay_ms)| {
            let img = RgbaImage::from_pixel(8, 6, *color);
            Frame::from_parts(img, 0, 0, Delay::from_numer_denom_ms(*delay_ms, 1))
        });
        encoder.encode_frames(frames).unwrap();
    }

    fn write_two_frame_gif(path: &Path) {
        write_gif_frames(path, &[(Rgba([255, 0, 0, 255]), 120), (Rgba([0, 0, 255, 255]), 240)]);
    }

    /// Build a minimal valid animated WebP by wrapping lossless VP8L frame payloads
    /// inside a RIFF/WEBP container with VP8X, ANIM, and ANMF chunks.
    fn write_animated_webp(path: &Path, specs: &[(Rgba<u8>, u32)]) {
        let width: u32 = 8;
        let height: u32 = 6;

        let mut body = Vec::new();
        // VP8X chunk: 10 bytes (flags=0x02 animation, 3 reserved, 24-bit w-1, 24-bit h-1)
        body.extend_from_slice(b"VP8X");
        body.extend_from_slice(&10u32.to_le_bytes());
        body.push(0x02);
        body.extend_from_slice(&[0u8; 3]);
        body.extend_from_slice(&(width - 1).to_le_bytes()[..3]);
        body.extend_from_slice(&(height - 1).to_le_bytes()[..3]);

        // ANIM chunk: 6 bytes (bgra background + u16 loop count)
        body.extend_from_slice(b"ANIM");
        body.extend_from_slice(&6u32.to_le_bytes());
        body.extend_from_slice(&[0u8; 6]);

        for (color, duration_ms) in specs {
            let img = RgbaImage::from_pixel(width, height, *color);
            let mut single_webp = Vec::new();
            WebPEncoder::new_lossless(&mut single_webp)
                .write_image(img.as_raw(), width, height, ExtendedColorType::Rgba8)
                .unwrap();
            // Single lossless WebP starts with 12-byte RIFF/WEBP header followed by VP8L chunk.
            let vp8l_chunk = &single_webp[12..];

            let mut anmf_payload = Vec::with_capacity(16 + vp8l_chunk.len());
            anmf_payload.extend_from_slice(&[0u8; 3]); // x/2 = 0
            anmf_payload.extend_from_slice(&[0u8; 3]); // y/2 = 0
            anmf_payload.extend_from_slice(&(width - 1).to_le_bytes()[..3]);
            anmf_payload.extend_from_slice(&(height - 1).to_le_bytes()[..3]);
            anmf_payload.extend_from_slice(&duration_ms.to_le_bytes()[..3]);
            anmf_payload.push(0x02); // do not blend
            anmf_payload.extend_from_slice(vp8l_chunk);

            body.extend_from_slice(b"ANMF");
            body.extend_from_slice(&(anmf_payload.len() as u32).to_le_bytes());
            body.extend_from_slice(&anmf_payload);
            if anmf_payload.len() % 2 == 1 {
                body.push(0);
            }
        }

        let mut riff = Vec::with_capacity(12 + body.len());
        riff.extend_from_slice(b"RIFF");
        riff.extend_from_slice(&((4 + body.len()) as u32).to_le_bytes());
        riff.extend_from_slice(b"WEBP");
        riff.extend_from_slice(&body);
        std::fs::write(path, riff).unwrap();
    }

    #[test]
    fn animated_gif_info_and_frame_extraction_work_and_reject_oob() {
        let _serial = CACHE_OBSERVATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let gif_path = dir.path().join("anim.gif");
        let cache_dir = dir.path().join("animation-frames");
        write_two_frame_gif(&gif_path);

        let info = get_animation_info_for_path(&gif_path).unwrap();
        assert!(info.is_animated);
        assert_eq!(info.frame_count, 2);
        assert_eq!(info.durations_ms, vec![120, 240]);

        let frame0 = get_animation_frame_for_path(&gif_path, 0, &cache_dir).unwrap();
        let frame1 = get_animation_frame_for_path(&gif_path, 1, &cache_dir).unwrap();
        assert!(frame0.file_path.ends_with(".png"));
        assert!(frame1.file_path.ends_with(".png"));
        assert_ne!(frame0.cache_key, frame1.cache_key);
        assert_ne!(frame0.file_path, frame1.file_path);
        assert_eq!((frame0.width, frame0.height), (Some(8), Some(6)));

        let img0 = image::open(&frame0.file_path).unwrap();
        assert_eq!((img0.width(), img0.height()), (8, 6));

        // Second lookup hits the cached PNG file on disk cleanly.
        let frame0_cached = get_animation_frame_for_path(&gif_path, 0, &cache_dir).unwrap();
        assert_eq!(frame0_cached.file_path, frame0.file_path);
        assert_eq!(frame0_cached.cache_key, frame0.cache_key);

        assert!(get_animation_frame_for_path(&gif_path, 2, &cache_dir)
            .unwrap_err()
            .contains("out of bounds"));
        assert!(get_animation_frame_for_path(&gif_path, MAX_ANIMATION_FRAMES, &cache_dir)
            .unwrap_err()
            .contains("maximum supported frame limit"));
    }

    #[test]
    fn non_animated_png_returns_is_animated_false() {
        let dir = tempfile::tempdir().unwrap();
        let png_path = dir.path().join("static.png");
        RgbaImage::from_pixel(4, 4, Rgba([10, 20, 30, 255])).save(&png_path).unwrap();

        let info = get_animation_info_for_path(&png_path).unwrap();
        assert!(!info.is_animated);
        assert_eq!(info.frame_count, 1);
        assert!(info.durations_ms.is_empty());
    }

    #[test]
    fn gif_zero_and_subthreshold_delays_normalize_to_100ms() {
        let dir = tempfile::tempdir().unwrap();
        let gif_path = dir.path().join("zero-delay.gif");
        write_gif_frames(
            &gif_path,
            &[
                (Rgba([255, 0, 0, 255]), 0),
                (Rgba([0, 255, 0, 255]), 10),
                (Rgba([0, 0, 255, 255]), 20),
                (Rgba([255, 255, 0, 255]), 150),
            ],
        );

        let info = get_animation_info_for_path(&gif_path).unwrap();
        assert!(info.is_animated);
        assert_eq!(info.frame_count, 4);
        assert_eq!(info.durations_ms, vec![100, 100, 20, 150]);
    }

    #[test]
    fn gif_inspection_respects_max_frames_without_decoding_pixels() {
        let dir = tempfile::tempdir().unwrap();
        let gif_path = dir.path().join("many-frames.gif");
        // Write a minimal raw GIF89a with 615 tiny 1x1 frames to test MAX_ANIMATION_FRAMES cap
        // and confirm inspection performs zero pixel decodes.
        let mut raw = Vec::new();
        raw.extend_from_slice(b"GIF89a");
        raw.extend_from_slice(&4u16.to_le_bytes()); // width
        raw.extend_from_slice(&4u16.to_le_bytes()); // height
        raw.push(0x80); // GCT present, 2 entries (6 bytes)
        raw.push(0x00); // bg
        raw.push(0x00); // aspect
        raw.extend_from_slice(&[0, 0, 0, 255, 255, 255]); // 2-entry GCT

        for i in 0..615u16 {
            let delay_cs: u16 = if i % 2 == 0 { 0 } else { 5 };
            // GCE
            raw.extend_from_slice(&[0x21, 0xF9, 0x04, 0x00]);
            raw.extend_from_slice(&delay_cs.to_le_bytes());
            raw.extend_from_slice(&[0x00, 0x00]);
            // Image descriptor (1x1) + dummy 1-byte LZW sub-block
            raw.push(0x2C);
            raw.extend_from_slice(&[0, 0, 0, 0, 1, 0, 1, 0, 0x00]);
            raw.extend_from_slice(&[0x02, 0x02, 0x4C, 0x01, 0x00]);
        }
        raw.push(0x3B);
        std::fs::write(&gif_path, raw).unwrap();

        reset_test_decoded_frame_count(&gif_path);
        let info = get_animation_info_for_path(&gif_path).unwrap();
        assert!(info.is_animated);
        assert_eq!(info.frame_count, MAX_ANIMATION_FRAMES);
        assert_eq!(info.durations_ms.len(), MAX_ANIMATION_FRAMES);
        assert_eq!(info.durations_ms[0], 100);
        assert_eq!(info.durations_ms[1], 50);
        assert_eq!(test_decoded_frame_count(&gif_path), 0);
    }

    pub(super) static CACHE_OBSERVATION_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn webp_inspection_and_frame_extraction_work_without_decoding_pixels() {
        let _serial = CACHE_OBSERVATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let webp_path = dir.path().join("anim.webp");
        let cache_dir = dir.path().join("webp-frames");
        write_animated_webp(
            &webp_path,
            &[(Rgba([255, 0, 0, 255]), 0), (Rgba([0, 200, 50, 255]), 150)],
        );

        reset_test_decoded_frame_count(&webp_path);
        let info = get_animation_info_for_path(&webp_path).unwrap();
        assert!(info.is_animated);
        assert_eq!(info.frame_count, 2);
        assert_eq!(info.durations_ms, vec![100, 150]);
        assert_eq!(test_decoded_frame_count(&webp_path), 0);

        let frame0 = get_animation_frame_for_path(&webp_path, 0, &cache_dir).unwrap();
        let frame1 = get_animation_frame_for_path(&webp_path, 1, &cache_dir).unwrap();
        assert_eq!((frame0.width, frame0.height), (Some(8), Some(6)));
        assert_eq!((frame1.width, frame1.height), (Some(8), Some(6)));
        assert_eq!(test_decoded_frame_count(&webp_path), 2);
    }

    #[test]
    fn sequential_frame_stepping_is_linear_not_quadratic() {
        let _serial = CACHE_OBSERVATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let gif_path = dir.path().join("ten-frames.gif");
        let cache_dir = dir.path().join("step-cache");
        let specs: Vec<(Rgba<u8>, u32)> =
            (0..10u8).map(|i| (Rgba([i * 25, 255 - i * 25, 100, 255]), 80)).collect();
        write_gif_frames(&gif_path, &specs);

        clear_animation_decoder_cache();
        reset_test_decoded_frame_count(&gif_path);

        for (idx, (expected_color, _)) in specs.iter().enumerate() {
            let asset = get_animation_frame_for_path(&gif_path, idx, &cache_dir).unwrap();
            let decoded = image::open(&asset.file_path).unwrap().to_rgba8();
            let pixel = *decoded.get_pixel(0, 0);
            assert_eq!(pixel[0], expected_color[0], "frame {idx} red mismatch");
            assert_eq!(pixel[1], expected_color[1], "frame {idx} green mismatch");
        }

        // O(N) stepping decodes each of the 10 frames exactly once (not 10*11/2 = 55).
        assert_eq!(test_decoded_frame_count(&gif_path), 10);

        // Stepping backwards within the recent PNG window hits memory cache even with a fresh disk dir.
        let fresh_cache_dir = dir.path().join("step-cache-2");
        let recent = get_animation_frame_for_path(&gif_path, 9, &fresh_cache_dir).unwrap();
        assert!(Path::new(&recent.file_path).is_file());
        assert_eq!(test_decoded_frame_count(&gif_path), 10);
    }

    #[test]
    fn decoder_stream_cache_evicts_lru_by_stream_count_and_byte_budget() {
        let dir = tempfile::tempdir().unwrap();
        let gif_a = dir.path().join("a.gif");
        let gif_b = dir.path().join("b.gif");
        let gif_c = dir.path().join("c.gif");
        write_two_frame_gif(&gif_a);
        write_two_frame_gif(&gif_b);
        write_two_frame_gif(&gif_c);

        let bytes_a = std::fs::read(&gif_a).unwrap();
        let bytes_b = std::fs::read(&gif_b).unwrap();
        let bytes_c = std::fs::read(&gif_c).unwrap();
        let key_for = |name: &str, len: usize| AnimationSourceKey {
            normalized_path: name.to_string(),
            size_bytes: len as u64,
            modified_epoch_nanos: 1,
        };

        let mut cache = AnimationStreamCache::new(2, 1024 * 1024);
        cache
            .insert_and_decode(key_for("a", bytes_a.len()), "gif".into(), bytes_a.clone(), 0, &None)
            .unwrap();
        cache
            .insert_and_decode(key_for("b", bytes_b.len()), "gif".into(), bytes_b.clone(), 0, &None)
            .unwrap();
        assert_eq!(cache.streams.len(), 2);

        // Touch `a` so `b` becomes least-recently-used, then insert `c`.
        assert!(cache.try_decode_cached(&key_for("a", bytes_a.len()), 1, &None).is_some());
        cache
            .insert_and_decode(key_for("c", bytes_c.len()), "gif".into(), bytes_c.clone(), 0, &None)
            .unwrap();
        assert_eq!(cache.streams.len(), 2);
        assert!(cache.streams.iter().any(|s| s.key.normalized_path == "a"));
        assert!(cache.streams.iter().any(|s| s.key.normalized_path == "c"));
        assert!(!cache.streams.iter().any(|s| s.key.normalized_path == "b"));

        // Tight byte budget refuses to pin streams that exceed it while still decoding.
        let mut tiny_cache = AnimationStreamCache::new(4, 16);
        tiny_cache
            .insert_and_decode(key_for("tiny", bytes_a.len()), "gif".into(), bytes_a, 0, &None)
            .unwrap();
        assert!(tiny_cache.streams.is_empty());
    }

    #[test]
    fn modifying_animation_source_invalidates_decoder_cache() {
        let _serial = CACHE_OBSERVATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let gif_path = dir.path().join("mutated.gif");
        let cache_dir = dir.path().join("mutated-cache");

        write_gif_frames(
            &gif_path,
            &[(Rgba([255, 0, 0, 255]), 100), (Rgba([255, 0, 0, 255]), 100)],
        );
        let first = get_animation_frame_for_path(&gif_path, 0, &cache_dir).unwrap();
        let first_pixel = *image::open(&first.file_path).unwrap().to_rgba8().get_pixel(0, 0);
        assert_eq!(first_pixel[0], 255);
        assert_eq!(first_pixel[2], 0);

        // Replace with a different-size 3-frame blue GIF so source identity changes.
        write_gif_frames(
            &gif_path,
            &[
                (Rgba([0, 0, 255, 255]), 100),
                (Rgba([0, 0, 255, 255]), 100),
                (Rgba([0, 0, 255, 255]), 100),
            ],
        );
        let updated = get_animation_frame_for_path(&gif_path, 0, &cache_dir).unwrap();
        let updated_pixel = *image::open(&updated.file_path).unwrap().to_rgba8().get_pixel(0, 0);
        assert_eq!(updated_pixel[0], 0);
        assert_eq!(updated_pixel[2], 255);
    }

    #[tokio::test]
    async fn animation_inspection_and_frame_decode_respect_media_executor_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        let gif_path = dir.path().join("exec.gif");
        let cache_dir = dir.path().join("exec-cache");
        write_two_frame_gif(&gif_path);

        let executor = MediaExecutor::new(2);
        let info_path = gif_path.clone();
        let info = executor
            .execute(None, Priority::CurrentMetadata, None, move || {
                get_animation_info_for_path(&info_path)
            })
            .await
            .unwrap();
        assert!(info.is_animated);
        assert_eq!(info.frame_count, 2);

        // Pre-canceled request never executes.
        executor.cancel("anim-cancel-1");
        let canceled_path = gif_path.clone();
        let canceled_cache = cache_dir.clone();
        let err = executor
            .execute(
                Some(MediaRequest {
                    request_id: "anim-cancel-1".into(),
                    generation_token: None,
                    priority: Priority::CurrentPreview,
                }),
                Priority::CurrentPreview,
                None,
                move || get_animation_frame_for_path(&canceled_path, 0, &canceled_cache),
            )
            .await
            .unwrap_err();
        assert_eq!(err, "Media request canceled");

        executor.shutdown();
    }

    #[test]
    fn validate_animation_dimensions_honors_low_memory_mode() {
        // 10_000 x 10_000 x 4 BPP x 2 buffers = 800_000_000 bytes:
        // fits balanced Preview (1 GiB) but exceeds lowMemory Preview (512 MiB).
        assert!(validate_animation_dimensions(10_000, 10_000, OperationClass::Preview).is_ok());
        image_resource_policy::with_performance_mode_for_test("lowMemory", || {
            let err =
                validate_animation_dimensions(10_000, 10_000, OperationClass::Preview).unwrap_err();
            assert!(err.contains("working memory"), "unexpected error: {err}");
        });
    }

    #[test]
    fn queued_animation_frame_before_cache_clear_is_rejected_and_does_not_repopulate() {
        let _serial = CACHE_OBSERVATION_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let gif_path = dir.path().join("queued.gif");
        write_two_frame_gif(&gif_path);
        let cache_root = dir.path().join("animation-frames");

        let generation = thumbnails::CacheGeneration::capture(&cache_root).unwrap();
        thumbnails::clear_generated_cache(
            dir.path(),
            thumbnails::GeneratedCacheClearScope::AnimationFrames,
        )
        .unwrap();

        let err =
            get_animation_frame_for_path_with_generation(&gif_path, 0, &cache_root, generation)
                .unwrap_err();
        assert!(err.contains("stale"), "unexpected error: {err}");
        assert!(!cache_root.exists() || std::fs::read_dir(&cache_root).unwrap().next().is_none());

        // A fresh post-clear generation succeeds cleanly.
        let fresh = get_animation_frame_for_path(&gif_path, 0, &cache_root).unwrap();
        assert!(Path::new(&fresh.file_path).is_file());
    }
}
