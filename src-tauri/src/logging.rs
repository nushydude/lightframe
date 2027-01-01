use std::backtrace::Backtrace;
use std::cell::Cell;
use std::collections::VecDeque;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, TryLockError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::Manager;

pub const MAX_LOG_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_PANIC_LOG_BYTES: usize = 64 * 1024;
const MAX_BACKTRACE_BYTES: usize = 32 * 1024;
const MAX_BACKTRACE_PREVIEW_BYTES: usize = 4 * 1024;
const MAX_TAIL_READ_BYTES: u64 = 64 * 1024;
const DEFAULT_DIAGNOSTICS_LINES: usize = 100;
const MAX_DIAGNOSTICS_LINES: usize = 200;

const MAX_CLIENT_SOURCE_CHARS: usize = 64;
const MAX_CLIENT_MESSAGE_CHARS: usize = 2048;
const MAX_CLIENT_CONTEXT_CHARS: usize = 2048;
const MAX_CLIENT_EVENTS_PER_WINDOW: usize = 60;
const CLIENT_EVENT_WINDOW: Duration = Duration::from_secs(10);

const ACTIVE_LOG_FILE: &str = "lightframe.log";
const ROTATED_LOG_FILE: &str = "lightframe.log.1";
const PANIC_LOG_FILE: &str = "last-panic.log";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Error = 1,
    Warn = 2,
    Info = 3,
    Debug = 4,
}

impl Level {
    pub fn as_str(self) -> &'static str {
        match self {
            Level::Error => "ERROR",
            Level::Warn => "WARN",
            Level::Info => "INFO",
            Level::Debug => "DEBUG",
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LastPanicSummary {
    pub timestamp: String,
    pub version: String,
    pub thread: String,
    pub location: String,
    pub message: String,
    pub backtrace_preview: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsLogsPayload {
    pub log_dir: String,
    pub recent_lines: Vec<String>,
    pub last_panic: Option<LastPanicSummary>,
    pub settings_quarantine_notice: Option<String>,
}

struct LoggerInner {
    writer: Option<BufWriter<File>>,
    current_bytes: u64,
}

pub struct Logger {
    log_dir: PathBuf,
    min_level: Level,
    max_file_bytes: u64,
    inner: Mutex<LoggerInner>,
}

impl Logger {
    pub fn new(log_dir: PathBuf, min_level: Level, max_file_bytes: u64) -> Self {
        Self {
            log_dir,
            min_level,
            max_file_bytes: max_file_bytes.max(256),
            inner: Mutex::new(LoggerInner { writer: None, current_bytes: 0 }),
        }
    }

    #[cfg(test)]
    pub(crate) fn new_for_tests(log_dir: PathBuf, min_level: Level, max_file_bytes: u64) -> Self {
        Self::new(log_dir, min_level, max_file_bytes)
    }

    pub fn is_enabled(&self, level: Level) -> bool {
        level <= self.min_level
    }

    pub fn write_record(&self, level: Level, target: &str, message: &str) {
        if !self.is_enabled(level) {
            return;
        }
        let line = format_log_line(level, target, message);
        let Ok(mut state) = self.inner.lock() else {
            return;
        };
        let _ = self.append_formatted_line(&mut state, &line);
    }

    fn try_append_panic_line(&self, target: &str, message: &str) {
        let line = format_log_line(Level::Error, target, message);
        match self.inner.try_lock() {
            Ok(mut state) => {
                let _ = self.append_formatted_line(&mut state, &line);
            }
            Err(TryLockError::WouldBlock) | Err(TryLockError::Poisoned(_)) => {}
        }
    }

    fn append_formatted_line(&self, state: &mut LoggerInner, line: &str) -> std::io::Result<()> {
        fs::create_dir_all(&self.log_dir)?;
        let active_path = self.log_dir.join(ACTIVE_LOG_FILE);

        if state.writer.is_none() {
            let file = OpenOptions::new().create(true).append(true).open(&active_path)?;
            state.current_bytes = file.metadata().map(|m| m.len()).unwrap_or(0);
            state.writer = Some(BufWriter::new(file));
        }

        let line_len = line.len() as u64;
        if state.current_bytes > 0
            && state.current_bytes.saturating_add(line_len) > self.max_file_bytes
        {
            if let Some(mut writer) = state.writer.take() {
                let _ = writer.flush();
            }
            let rotated_path = self.log_dir.join(ROTATED_LOG_FILE);
            let _ = fs::remove_file(&rotated_path);
            let _ = fs::rename(&active_path, &rotated_path);

            let fresh =
                OpenOptions::new().create(true).write(true).truncate(true).open(&active_path)?;
            state.current_bytes = 0;
            state.writer = Some(BufWriter::new(fresh));
        }

        if let Some(writer) = state.writer.as_mut() {
            writer.write_all(line.as_bytes())?;
            writer.flush()?;
            state.current_bytes = state.current_bytes.saturating_add(line_len);
        }
        Ok(())
    }
}

#[cfg(not(test))]
static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
#[cfg(not(test))]
static GLOBAL_LOGGER: OnceLock<Logger> = OnceLock::new();

#[cfg(test)]
std::thread_local! {
    static TEST_LOGGER: std::cell::RefCell<Option<std::sync::Arc<Logger>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) struct TestLoggerGuard {
    previous: Option<std::sync::Arc<Logger>>,
}

#[cfg(test)]
impl Drop for TestLoggerGuard {
    fn drop(&mut self) {
        let prev = self.previous.take();
        TEST_LOGGER.with(|slot| {
            *slot.borrow_mut() = prev;
        });
    }
}

#[cfg(test)]
pub(crate) fn install_test_logger(log_dir: &Path, min_level: Level) -> TestLoggerGuard {
    let logger = std::sync::Arc::new(Logger::new_for_tests(
        log_dir.to_path_buf(),
        min_level,
        MAX_LOG_FILE_BYTES,
    ));
    let previous = TEST_LOGGER.with(|slot| slot.borrow_mut().replace(logger));
    TestLoggerGuard { previous }
}

static PANIC_HOOK_INSTALLED: OnceLock<()> = OnceLock::new();
static CLIENT_RATE_LIMITER: Mutex<VecDeque<Instant>> = Mutex::new(VecDeque::new());

std::thread_local! {
    static IN_PANIC_HOOK: Cell<bool> = const { Cell::new(false) };
}

#[cfg(not(test))]
pub fn configured_min_level() -> Level {
    resolve_min_level(std::env::var("LIGHTFRAME_LOG").ok().as_deref())
}

fn resolve_min_level(env_override: Option<&str>) -> Level {
    if env_override.is_some_and(|value| value.trim().eq_ignore_ascii_case("debug")) {
        return Level::Debug;
    }
    if cfg!(debug_assertions) {
        Level::Debug
    } else {
        Level::Info
    }
}

fn resolve_pre_setup_log_dir(isolated_data_dir: Option<PathBuf>) -> Option<PathBuf> {
    if let Some(dir) = isolated_data_dir {
        return Some(dir.join("logs"));
    }
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(|dir| PathBuf::from(dir).join("com.lightframe.app").join("logs"))
    }
    #[cfg(not(windows))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(xdg).join("com.lightframe.app").join("logs"));
        }
        std::env::var_os("HOME").filter(|v| !v.is_empty()).map(|home| {
            PathBuf::from(home).join(".local").join("share").join("com.lightframe.app").join("logs")
        })
    }
}

#[cfg(not(test))]
fn default_pre_setup_log_dir() -> Option<PathBuf> {
    resolve_pre_setup_log_dir(crate::resolve_isolated_data_dir_from_env())
}

#[cfg(not(test))]
pub fn init_early() {
    if let Some(dir) = default_pre_setup_log_dir() {
        let _ = LOG_DIR.set(dir.clone());
        let _ = GLOBAL_LOGGER
            .get_or_init(|| Logger::new(dir, configured_min_level(), MAX_LOG_FILE_BYTES));
    }
}

#[cfg(test)]
pub fn init_early() {}

#[cfg(not(test))]
pub fn init_app_logging(app: &tauri::AppHandle) {
    if LOG_DIR.get().is_none() {
        if let Ok(local_data) = app.path().app_local_data_dir() {
            let _ = LOG_DIR.set(local_data.join("logs"));
        }
    }
    if let Some(dir) = LOG_DIR.get() {
        let _ = GLOBAL_LOGGER
            .get_or_init(|| Logger::new(dir.clone(), configured_min_level(), MAX_LOG_FILE_BYTES));
    }
    info!(
        "startup",
        "LightFrame v{} logging initialized (level={})",
        env!("CARGO_PKG_VERSION"),
        configured_min_level().as_str()
    );
}

#[cfg(test)]
pub fn init_app_logging(_app: &tauri::AppHandle) {}

#[cfg(not(test))]
fn with_active_logger<R>(f: impl FnOnce(&Logger) -> R) -> Option<R> {
    GLOBAL_LOGGER.get().map(f)
}

#[cfg(test)]
fn with_active_logger<R>(f: impl FnOnce(&Logger) -> R) -> Option<R> {
    TEST_LOGGER.with(|slot| slot.borrow().as_ref().map(|logger| f(logger)))
}

#[cfg(not(test))]
fn lock_free_log_dir() -> Option<PathBuf> {
    LOG_DIR.get().cloned()
}

#[cfg(test)]
fn lock_free_log_dir() -> Option<PathBuf> {
    TEST_LOGGER.with(|slot| slot.borrow().as_ref().map(|logger| logger.log_dir.clone()))
}

pub fn log(level: Level, target: &str, args: fmt::Arguments<'_>) {
    with_active_logger(|logger| {
        if logger.is_enabled(level) {
            let rendered = args.to_string();
            logger.write_record(level, target, &rendered);
        }
    });
}

pub fn log_line(level: Level, target: &str, message: &str) {
    with_active_logger(|logger| {
        logger.write_record(level, target, message);
    });
}

macro_rules! log_error {
    ($target:expr, $($arg:tt)+) => {
        $crate::logging::log(
            $crate::logging::Level::Error,
            $target,
            format_args!($($arg)+),
        )
    };
}
pub(crate) use log_error as error;

macro_rules! log_warn {
    ($target:expr, $($arg:tt)+) => {
        $crate::logging::log(
            $crate::logging::Level::Warn,
            $target,
            format_args!($($arg)+),
        )
    };
}
pub(crate) use log_warn as warn;

macro_rules! log_info {
    ($target:expr, $($arg:tt)+) => {
        $crate::logging::log(
            $crate::logging::Level::Info,
            $target,
            format_args!($($arg)+),
        )
    };
}
pub(crate) use log_info as info;

#[allow(unused_macros)]
macro_rules! log_debug {
    ($target:expr, $($arg:tt)+) => {
        $crate::logging::log(
            $crate::logging::Level::Debug,
            $target,
            format_args!($($arg)+),
        )
    };
}
#[allow(unused_imports)]
pub(crate) use log_debug as debug;

fn format_log_line(level: Level, target: &str, message: &str) -> String {
    let ts = current_utc_timestamp();
    let safe_target = redact_text(target);
    let safe_message = redact_text(message);
    format!("[{ts}] [{}] [{safe_target}] {safe_message}\n", level.as_str())
}

pub fn current_utc_timestamp() -> String {
    let duration = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    format_utc_epoch(duration.as_secs(), duration.subsec_millis())
}

fn format_utc_epoch(total_secs: u64, millis: u32) -> String {
    let days = (total_secs / 86_400) as i64;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil-from-days algorithm (UTC, proleptic Gregorian).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn short_path_hash(normalized: &str) -> u32 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in normalized.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    ((hash >> 32) as u32) ^ (hash as u32)
}

fn extract_file_name_cross_platform(raw: &str) -> &str {
    let trimmed = raw.trim_end_matches(['/', '\\']);
    match trimmed.rfind(['/', '\\']) {
        Some(idx) => &trimmed[idx + 1..],
        None => trimmed,
    }
}

fn is_safe_internal_filename(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "settings.json"
            | "pending.json"
            | "lightframe.log"
            | "lightframe.log.1"
            | "last-panic.log"
            | "native-folder-history.json"
            | "shortcut-repair-v1.txt"
    ) {
        return true;
    }
    if lower.starts_with("settings.corrupt-")
        || lower.starts_with("pending.corrupt-")
        || lower.starts_with("pending.lightframe-backup-")
        || lower.starts_with("pending.lightframe-replace-backup-")
    {
        return true;
    }
    let bytes = lower.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_hexdigit() && bytes[1].is_ascii_hexdigit() {
        let rest = &lower[2..];
        return rest.is_empty()
            || rest == ".json"
            || rest.starts_with(".corrupt-")
            || rest.starts_with(".lightframe-backup-")
            || rest.starts_with(".lightframe-replace-backup-");
    }
    false
}

pub fn redact_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    redact_path_str(&raw)
}

fn redact_path_str(raw: &str) -> String {
    let normalized = raw.trim().replace('\\', "/").to_ascii_lowercase();
    let hash = short_path_hash(&normalized);
    let file_name = extract_file_name_cross_platform(raw.trim());

    if !file_name.is_empty() && is_safe_internal_filename(file_name) {
        return format!("path#{hash:08x}({file_name})");
    }

    if let Some((stem, ext)) = file_name.rsplit_once('.') {
        if !stem.is_empty()
            && !ext.is_empty()
            && ext.len() <= 16
            && ext.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            return format!("path#{hash:08x}(.{})", ext.to_ascii_lowercase());
        }
    }

    format!("path#{hash:08x}")
}

pub fn redact_text(text: &str) -> String {
    scrub_paths(text, true)
}

fn scrub_paths(text: &str, collapse_newlines: bool) -> String {
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        if let Some((end, replacement)) = match_sensitive_span(text, i) {
            out.push_str(&replacement);
            i = end;
            continue;
        }

        let ch = text[i..].chars().next().unwrap();
        let ch_len = ch.len_utf8();
        if collapse_newlines && (ch == '\r' || ch == '\n' || ch == '\t') {
            if ch == '\r' && bytes.get(i + 1) == Some(&b'\n') {
                out.push(' ');
                i += 2;
                continue;
            }
            out.push(' ');
        } else if ch.is_control() && (collapse_newlines || ch != '\n') {
            if ch != '\r' {
                out.push(' ');
            }
        } else {
            out.push(ch);
        }
        i += ch_len;
    }

    out
}

fn match_sensitive_span(text: &str, start: usize) -> Option<(usize, String)> {
    let bytes = text.as_bytes();
    let rest = &text[start..];
    let prev = if start > 0 { Some(bytes[start - 1]) } else { None };
    let quoted_delim = match prev {
        Some(b'\'') => Some(b'\''),
        Some(b'"') => Some(b'"'),
        _ => None,
    };

    // File URLs: file:///..., file://localhost/...
    if rest.as_bytes().get(..7).is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"file://")) {
        let end = scan_path_end(text, start, quoted_delim, 4);
        return Some((end, "[redacted-path]".to_string()));
    }

    // Asset and media protocol URLs
    if rest.starts_with("asset://")
        || rest.starts_with("http://asset.localhost")
        || rest.starts_with("https://asset.localhost")
        || rest.starts_with("lightframe-media://")
        || rest.starts_with("http://lightframe-media.localhost")
        || rest.starts_with("https://lightframe-media.localhost")
    {
        let end = scan_token_end(text, start, quoted_delim);
        return Some((end, "[redacted-asset]".to_string()));
    }

    // Windows drive path: X:\... or X:/...
    if bytes.len() >= start + 3
        && bytes[start].is_ascii_alphabetic()
        && bytes[start + 1] == b':'
        && matches!(bytes[start + 2], b'\\' | b'/')
        && !prev.is_some_and(|b| b.is_ascii_alphanumeric())
    {
        let end = scan_path_end(text, start, quoted_delim, 2);
        return Some((end, redact_path_str(&text[start..end])));
    }

    // UNC / verbatim path: \\server\share\... or \\?\... or //server/share/...
    let is_unc_backslash = rest.starts_with("\\\\")
        && bytes.get(start + 2).is_some_and(|b| !b.is_ascii_whitespace() && *b != b'\\');
    let is_unc_slash = rest.starts_with("//")
        && prev != Some(b':')
        && !prev.is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes.get(start + 2).is_some_and(|b| !b.is_ascii_whitespace() && *b != b'/');
    if is_unc_backslash || is_unc_slash {
        let end = scan_path_end(text, start, quoted_delim, 2);
        return Some((end, redact_path_str(&text[start..end])));
    }

    // POSIX paths: /Users/..., /home/..., /mnt/..., /Volumes/..., /tmp/...
    let boundary_ok = prev.is_none_or(|b| !b.is_ascii_alphanumeric() && b != b'_' && b != b'/');
    if boundary_ok
        && (rest.starts_with("/Users/")
            || rest.starts_with("/home/")
            || rest.starts_with("/mnt/")
            || rest.starts_with("/Volumes/")
            || rest.starts_with("/tmp/"))
    {
        let end = scan_path_end(text, start, quoted_delim, 1);
        return Some((end, redact_path_str(&text[start..end])));
    }

    None
}

fn scan_token_end(text: &str, start: usize, quoted_delim: Option<u8>) -> usize {
    let bytes = text.as_bytes();
    let mut end = start;
    while end < bytes.len() {
        let b = bytes[end];
        if let Some(q) = quoted_delim {
            if b == q || b == b'\r' || b == b'\n' {
                break;
            }
        } else if b.is_ascii_whitespace()
            || matches!(b, b'\'' | b'"' | b'<' | b'>' | b'|' | b',' | b';' | b')' | b']' | b'}')
        {
            break;
        }
        end += 1;
    }
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    end
}

fn is_hard_unquoted_path_delimiter(
    text: &str,
    pos: usize,
    path_start: usize,
    min_colon_offset: usize,
) -> bool {
    let bytes = text.as_bytes();
    let b = bytes[pos];
    matches!(b, b'\r' | b'\n' | b'\t' | b'"' | b'<' | b'>' | b'|' | b';' | b']' | b'}')
        || (b == b':'
            && pos - path_start > min_colon_offset
            && bytes.get(pos + 1).is_none_or(|next| next.is_ascii_whitespace() || *next == b':'))
}

fn starts_path_or_url_at(text: &str, pos: usize) -> bool {
    let Some(rest) = text.get(pos..) else {
        return false;
    };
    let bytes = rest.as_bytes();
    if rest.as_bytes().get(..7).is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"file://")) {
        return true;
    }
    if rest.starts_with("asset://")
        || rest.starts_with("lightframe-media://")
        || rest.starts_with("http://")
        || rest.starts_with("https://")
        || rest.starts_with("\\\\")
        || rest.starts_with("//")
        || rest.starts_with("/Users/")
        || rest.starts_with("/home/")
        || rest.starts_with("/mnt/")
        || rest.starts_with("/Volumes/")
        || rest.starts_with("/tmp/")
    {
        return true;
    }
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
}

fn ends_with_file_extension(segment: &str) -> bool {
    let Some((stem, ext)) = segment.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty()
        && !stem.ends_with(['/', '\\', ' '])
        && (1..=8).contains(&ext.len())
        && ext.bytes().all(|b| b.is_ascii_alphanumeric())
        && ext.bytes().any(|b| b.is_ascii_alphabetic())
}

fn is_hard_prose_stopword(word: &str) -> bool {
    matches!(
        word.to_ascii_lowercase().as_str(),
        "failed"
            | "error"
            | "denied"
            | "missing"
            | "not"
            | "no"
            | "is"
            | "was"
            | "could"
            | "cannot"
            | "unable"
            | "cleanly"
            | "successfully"
            | "because"
            | "while"
            | "when"
            | "after"
            | "before"
            | "during"
            | "returned"
            | "exited"
            | "timed"
            | "blocked"
            | "rejected"
            | "unavailable"
            | "expired"
            | "invalid"
            | "corrupt"
            | "empty"
            | "found"
            | "exists"
            | "opened"
            | "closed"
            | "saved"
            | "loaded"
            | "deleted"
            | "removed"
            | "moved"
            | "copied"
            | "renamed"
            | "written"
            | "read"
            | "code"
            | "status"
            | "exit"
    )
}

fn is_connector_stopword(word: &str) -> bool {
    matches!(
        word.to_ascii_lowercase().as_str(),
        "and" | "or" | "with" | "for" | "from" | "to" | "in" | "on" | "at"
    )
}

fn is_unquoted_space_boundary(text: &str, pos: usize) -> bool {
    starts_path_or_url_at(text, pos + 1)
        || text.get(pos..).is_some_and(|rest| rest.starts_with(" / ") || rest.starts_with(" \\ "))
}

fn find_unquoted_lookahead_end(
    text: &str,
    from: usize,
    path_start: usize,
    min_colon_offset: usize,
) -> usize {
    let bytes = text.as_bytes();
    let mut pos = from;
    while pos < bytes.len() {
        if is_hard_unquoted_path_delimiter(text, pos, path_start, min_colon_offset)
            || (bytes[pos] == b' ' && is_unquoted_space_boundary(text, pos))
        {
            break;
        }
        pos += 1;
    }
    while pos > from && !text.is_char_boundary(pos) {
        pos -= 1;
    }
    pos
}

fn current_path_segment(text: &str, start: usize, end: usize) -> &str {
    match text[start..end].rfind(['/', '\\']) {
        Some(sep_idx) => &text[start + sep_idx + 1..end],
        None => &text[start..end],
    }
}

fn find_last_extension_end(text: &str, from: usize, limit: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut pos = from;
    let mut last_ext_end: Option<usize> = None;

    while pos < limit {
        while pos < limit && bytes[pos].is_ascii_whitespace() {
            pos += 1;
        }
        let tok_start = pos;
        while pos < limit && !bytes[pos].is_ascii_whitespace() {
            pos += 1;
        }
        if tok_start >= pos {
            break;
        }
        let mut trimmed_end = pos;
        while trimmed_end > tok_start && matches!(bytes[trimmed_end - 1], b',' | b':') {
            trimmed_end -= 1;
        }
        if trimmed_end <= tok_start {
            continue;
        }
        let token = &text[tok_start..trimmed_end];
        if ends_with_file_extension(token) {
            last_ext_end = Some(trimmed_end);
        } else if is_hard_prose_stopword(token)
            || (last_ext_end.is_some() && is_connector_stopword(token))
        {
            break;
        }
    }

    last_ext_end
}

fn read_next_token(text: &str, from: usize, limit: usize) -> &str {
    let bytes = text.as_bytes();
    let mut tok_start = from;
    while tok_start < limit && bytes[tok_start] == b' ' {
        tok_start += 1;
    }
    let mut tok_end = tok_start;
    while tok_end < limit && !bytes[tok_end].is_ascii_whitespace() {
        tok_end += 1;
    }
    &text[tok_start..tok_end]
}

fn scan_quoted_path_end(text: &str, start: usize, quoted_delim: u8) -> usize {
    let bytes = text.as_bytes();
    if quoted_delim != b'\'' {
        let mut end = start;
        while end < bytes.len() {
            if bytes[end] == quoted_delim || bytes[end] == b'\r' || bytes[end] == b'\n' {
                break;
            }
            end += 1;
        }
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        return end;
    }

    // Single-quoted mode: precompute the last path separator before line end or another path/URL
    // so internal apostrophes (e.g. "Alice's Photos", "O'Connor", "Chris' Photos") stay intact
    // in strictly O(N) time.
    let mut scan = start;
    let mut last_sep: Option<usize> = None;
    while scan < bytes.len() {
        let b = bytes[scan];
        if b == b'\r' || b == b'\n' {
            break;
        }
        if scan > start
            && matches!(bytes[scan - 1], b' ' | b'\'' | b',' | b';')
            && starts_path_or_url_at(text, scan)
        {
            break;
        }
        if b == b'\\' || b == b'/' {
            last_sep = Some(scan);
        }
        scan += 1;
    }

    let mut end = start;
    while end < scan {
        let b = bytes[end];
        if b == b'\'' {
            let next_is_word = bytes.get(end + 1).is_some_and(|next| next.is_ascii_alphanumeric());
            if next_is_word {
                end += 1;
                continue;
            }
            if ends_with_file_extension(current_path_segment(text, start, end)) {
                break;
            }
            if last_sep.is_some_and(|sep| end < sep) {
                end += 1;
                continue;
            }
            break;
        }
        end += 1;
    }
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    end
}

fn ends_with_file_extension_at(
    text: &str,
    seg_start: usize,
    end: usize,
    last_dot: Option<usize>,
) -> bool {
    let Some(dot_pos) = last_dot else {
        return false;
    };
    if dot_pos <= seg_start || dot_pos >= end {
        return false;
    }
    let ext_len = end - dot_pos - 1;
    if !(1..=8).contains(&ext_len) {
        return false;
    }
    let prev_byte = text.as_bytes()[dot_pos - 1];
    if matches!(prev_byte, b'/' | b'\\' | b' ') {
        return false;
    }
    let ext_bytes = &text.as_bytes()[dot_pos + 1..end];
    ext_bytes.iter().all(|b| b.is_ascii_alphanumeric())
        && ext_bytes.iter().any(|b| b.is_ascii_alphabetic())
}

fn scan_path_end(
    text: &str,
    start: usize,
    quoted_delim: Option<u8>,
    min_colon_offset: usize,
) -> usize {
    if let Some(q) = quoted_delim {
        return scan_quoted_path_end(text, start, q);
    }

    let bytes = text.as_bytes();
    let span_end = find_unquoted_lookahead_end(text, start, start, min_colon_offset);
    let last_sep = text[start..span_end].rfind(['\\', '/']).map(|rel| start + rel);
    let ext_scan_start = last_sep.map_or(start, |sep| sep + 1);
    let last_ext_end = find_last_extension_end(text, ext_scan_start, span_end);

    let mut end = start;
    let mut open_parens: usize = 0;
    let mut seg_start = start;
    let mut last_dot: Option<usize> = None;

    while end < span_end {
        let b = bytes[end];
        if b == b'\\' || b == b'/' {
            seg_start = end + 1;
            last_dot = None;
        } else if b == b'.' {
            last_dot = Some(end);
        } else if b == b'(' {
            open_parens = open_parens.saturating_add(1);
        } else if b == b')' {
            if open_parens == 0 {
                break;
            }
            open_parens -= 1;
        } else if b == b'\'' {
            let next_is_word = bytes.get(end + 1).is_some_and(|next| next.is_ascii_alphanumeric());
            let has_continuation = last_sep.is_some_and(|sep| end < sep)
                || last_ext_end.is_some_and(|ext_end| end < ext_end);
            if !next_is_word && !has_continuation {
                break;
            }
        } else if b == b',' {
            let has_continuation = last_sep.is_some_and(|sep| end < sep)
                || last_ext_end.is_some_and(|ext_end| end < ext_end);
            if ends_with_file_extension_at(text, seg_start, end, last_dot) || !has_continuation {
                break;
            }
        } else if b == b' ' {
            let has_continuation = last_sep.is_some_and(|sep| end < sep)
                || last_ext_end.is_some_and(|ext_end| end < ext_end);

            if ends_with_file_extension_at(text, seg_start, end, last_dot) {
                if !has_continuation {
                    break;
                }
            } else if !has_continuation {
                let next_token = read_next_token(text, end + 1, span_end);
                let trimmed = next_token.trim_end_matches([',', ':']);
                if trimmed.is_empty()
                    || next_token.starts_with('(')
                    || is_hard_prose_stopword(trimmed)
                    || is_connector_stopword(trimmed)
                {
                    break;
                }
            }
        } else if b.is_ascii_whitespace() {
            break;
        }
        end += 1;
    }
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    end
}

pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut end = text.len();
    for (count, (idx, _)) in text.char_indices().enumerate() {
        if count >= max_chars {
            end = idx;
            break;
        }
    }
    text[..end].to_string()
}

fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

struct PanicHookReentrancyGuard;

impl Drop for PanicHookReentrancyGuard {
    fn drop(&mut self) {
        IN_PANIC_HOOK.with(|flag| flag.set(false));
    }
}

pub fn install_panic_hook() {
    PANIC_HOOK_INSTALLED.get_or_init(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let entered = IN_PANIC_HOOK.with(|flag| {
                if flag.get() {
                    true
                } else {
                    flag.set(true);
                    false
                }
            });
            if !entered {
                let _guard = PanicHookReentrancyGuard;
                record_panic_info(info);
            }
            previous(info);
        }));
    });
}

fn record_panic_info(info: &std::panic::PanicHookInfo<'_>) {
    let Some(log_dir) = lock_free_log_dir() else {
        return;
    };
    let timestamp = current_utc_timestamp();
    let thread_name = std::thread::current().name().unwrap_or("<unnamed>").to_string();
    let raw_payload = info
        .payload()
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
        .unwrap_or("<non-string panic payload>");
    let location = info
        .location()
        .map(|loc| format!("{}:{}:{}", redact_text(loc.file()), loc.line(), loc.column()))
        .unwrap_or_else(|| "<unknown>".to_string());
    let backtrace = Backtrace::force_capture().to_string();

    let report = format_panic_report(
        &timestamp,
        env!("CARGO_PKG_VERSION"),
        &thread_name,
        &location,
        raw_payload,
        &backtrace,
    );

    let _ = write_panic_report_to_dir(&log_dir, &report);

    let summary_msg = format!(
        "thread={} location={} message={}",
        redact_text(&thread_name),
        location,
        redact_text(raw_payload)
    );
    with_active_logger(|logger| {
        logger.try_append_panic_line("panic", &summary_msg);
    });
}

pub(crate) fn format_panic_report(
    timestamp: &str,
    version: &str,
    thread: &str,
    location: &str,
    payload: &str,
    backtrace: &str,
) -> String {
    let safe_timestamp = redact_text(timestamp);
    let safe_version = redact_text(version);
    let safe_thread = redact_text(thread);
    let safe_location = redact_text(location);
    let safe_message = redact_text(payload);
    let safe_backtrace = scrub_paths(backtrace, false);
    let capped_backtrace = truncate_utf8_bytes(&safe_backtrace, MAX_BACKTRACE_BYTES);

    let report = format!(
        "timestamp: {safe_timestamp}\nversion: {safe_version}\nthread: {safe_thread}\nlocation: {safe_location}\nmessage: {safe_message}\nbacktrace:\n{capped_backtrace}\n"
    );
    truncate_utf8_bytes(&report, MAX_PANIC_LOG_BYTES).to_string()
}

pub(crate) fn write_panic_report_to_dir(log_dir: &Path, report: &str) -> std::io::Result<()> {
    fs::create_dir_all(log_dir)?;
    let path = log_dir.join(PANIC_LOG_FILE);
    let capped = truncate_utf8_bytes(report, MAX_PANIC_LOG_BYTES);
    let mut file = OpenOptions::new().create(true).write(true).truncate(true).open(path)?;
    file.write_all(capped.as_bytes())?;
    file.flush()
}

pub(crate) fn parse_panic_report(content: &str) -> Option<LastPanicSummary> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return None;
    }

    let mut timestamp = String::new();
    let mut version = String::new();
    let mut thread = String::new();
    let mut location = String::new();
    let mut message = String::new();
    let mut backtrace_lines = Vec::new();
    let mut in_backtrace = false;

    for line in trimmed.lines() {
        if in_backtrace {
            backtrace_lines.push(line);
            continue;
        }
        if let Some(value) = line.strip_prefix("timestamp:") {
            timestamp = redact_text(value.trim());
        } else if let Some(value) = line.strip_prefix("version:") {
            version = redact_text(value.trim());
        } else if let Some(value) = line.strip_prefix("thread:") {
            thread = redact_text(value.trim());
        } else if let Some(value) = line.strip_prefix("location:") {
            location = redact_text(value.trim());
        } else if let Some(value) = line.strip_prefix("message:") {
            message = redact_text(value.trim());
        } else if line.trim() == "backtrace:" {
            in_backtrace = true;
        }
    }

    if timestamp.is_empty() && message.is_empty() && location.is_empty() {
        return None;
    }

    let joined_bt = scrub_paths(&backtrace_lines.join("\n"), false);
    let backtrace_preview =
        truncate_utf8_bytes(joined_bt.trim(), MAX_BACKTRACE_PREVIEW_BYTES).to_string();

    Some(LastPanicSummary { timestamp, version, thread, location, message, backtrace_preview })
}

fn read_bounded_tail_lines_from_file(path: &Path, max_bytes: u64) -> Vec<String> {
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let Ok(len) = file.metadata().map(|m| m.len()) else {
        return Vec::new();
    };
    if len == 0 {
        return Vec::new();
    }
    let start = len.saturating_sub(max_bytes);
    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::with_capacity(len.min(max_bytes) as usize);
    if file.take(max_bytes).read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines = text.lines();
    if start > 0 {
        // Discard potentially truncated first line when seeking into the middle of the file.
        let _ = lines.next();
    }
    lines.map(redact_text).collect()
}

pub(crate) fn read_tail_lines(log_dir: &Path, max_lines: usize) -> Vec<String> {
    let limit = max_lines.clamp(1, MAX_DIAGNOSTICS_LINES);
    let mut lines =
        read_bounded_tail_lines_from_file(&log_dir.join(ROTATED_LOG_FILE), MAX_TAIL_READ_BYTES);
    lines.extend(read_bounded_tail_lines_from_file(
        &log_dir.join(ACTIVE_LOG_FILE),
        MAX_TAIL_READ_BYTES,
    ));
    if lines.len() > limit {
        lines.drain(..lines.len() - limit);
    }
    lines
}

fn read_last_panic_summary(log_dir: &Path) -> Option<LastPanicSummary> {
    let path = log_dir.join(PANIC_LOG_FILE);
    let file = File::open(path).ok()?;
    let mut buf = Vec::new();
    file.take(MAX_PANIC_LOG_BYTES as u64).read_to_end(&mut buf).ok()?;
    let content = String::from_utf8_lossy(&buf);
    parse_panic_report(&content)
}

fn accept_client_event(limiter: &Mutex<VecDeque<Instant>>, now: Instant) -> bool {
    let Ok(mut stamps) = limiter.lock() else {
        return false;
    };
    while let Some(oldest) = stamps.front().copied() {
        if now.duration_since(oldest) >= CLIENT_EVENT_WINDOW {
            stamps.pop_front();
        } else {
            break;
        }
    }
    if stamps.len() >= MAX_CLIENT_EVENTS_PER_WINDOW {
        return false;
    }
    stamps.push_back(now);
    true
}

fn parse_client_level(raw: &str) -> Result<Level, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "error" => Ok(Level::Error),
        "warn" => Ok(Level::Warn),
        "info" => Ok(Level::Info),
        _ => Err(format!("Unsupported client log level: {}", redact_text(raw))),
    }
}

fn write_client_event(
    parsed_level: Level,
    source: String,
    message: String,
    context: Option<String>,
) {
    let safe_source = redact_text(&truncate_chars(&source, MAX_CLIENT_SOURCE_CHARS));
    let safe_message = redact_text(&truncate_chars(&message, MAX_CLIENT_MESSAGE_CHARS));
    let safe_context = context
        .as_deref()
        .map(|ctx| redact_text(&truncate_chars(ctx, MAX_CLIENT_CONTEXT_CHARS)))
        .filter(|ctx| !ctx.trim().is_empty());

    let target = if safe_source.trim().is_empty() {
        "client".to_string()
    } else {
        format!("client:{safe_source}")
    };
    let body = match safe_context {
        Some(ctx) => format!("{safe_message} | context={ctx}"),
        None => safe_message,
    };

    log_line(parsed_level, &target, &body);
}

#[cfg(test)]
fn log_client_event_with_limiter(
    limiter: &Mutex<VecDeque<Instant>>,
    now: Instant,
    level: String,
    source: String,
    message: String,
    context: Option<String>,
) -> Result<(), String> {
    let parsed_level = parse_client_level(&level)?;
    if !accept_client_event(limiter, now) {
        return Ok(());
    }

    write_client_event(parsed_level, source, message, context);
    Ok(())
}

fn resolve_app_log_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(dir) = lock_free_log_dir() {
        return Ok(dir);
    }
    app.path()
        .app_local_data_dir()
        .map(|dir| dir.join("logs"))
        .map_err(|error| format!("Failed to resolve application logs directory: {error}"))
}

fn safe_log_dir_display(log_dir: &Path) -> String {
    #[cfg(windows)]
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        if let Ok(rel) = log_dir.strip_prefix(&local_app_data) {
            return format!("%LOCALAPPDATA%\\{}", rel.display());
        }
    }
    redact_path(log_dir)
}

#[tauri::command]
pub async fn log_client_event(
    level: String,
    source: String,
    message: String,
    context: Option<String>,
) -> Result<(), String> {
    let parsed_level = parse_client_level(&level)?;
    if !accept_client_event(&CLIENT_RATE_LIMITER, Instant::now()) {
        return Ok(());
    }

    tauri::async_runtime::spawn_blocking(move || {
        write_client_event(parsed_level, source, message, context);
    })
    .await
    .map_err(|error| format!("Client log writer task failed: {error}"))
}

#[tauri::command]
pub async fn get_diagnostics_logs(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    max_lines: Option<usize>,
) -> Result<DiagnosticsLogsPayload, String> {
    crate::authority::main_only(window.label())?;
    let limit = max_lines.unwrap_or(DEFAULT_DIAGNOSTICS_LINES).clamp(1, MAX_DIAGNOSTICS_LINES);
    tauri::async_runtime::spawn_blocking(move || {
        let log_dir = resolve_app_log_dir(&app)?;
        Ok(DiagnosticsLogsPayload {
            log_dir: safe_log_dir_display(&log_dir),
            recent_lines: read_tail_lines(&log_dir, limit),
            last_panic: read_last_panic_summary(&log_dir),
            settings_quarantine_notice:
                crate::commands::settings_commands::last_settings_quarantine_notice()
                    .map(|notice| redact_text(&notice)),
        })
    })
    .await
    .map_err(|error| format!("Diagnostics log reader task failed: {error}"))?
}

#[tauri::command]
pub async fn open_logs_folder(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    crate::authority::main_only(window.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        let log_dir = resolve_app_log_dir(&app)?;
        fs::create_dir_all(&log_dir)
            .map_err(|error| format!("Failed to prepare logs directory: {error}"))?;
        crate::file_manager::reveal_item(&app, &log_dir)
    })
    .await
    .map_err(|error| format!("Open logs folder task failed: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn redact_path_scrubs_user_folders_and_preserves_extension_or_safe_config_name() {
        let photo = redact_path(Path::new(r"C:\Users\alice\Pictures\vacation\IMG_1234.JPG"));
        assert!(photo.starts_with("path#"), "unexpected: {photo}");
        assert!(photo.ends_with("(.jpg)"), "unexpected: {photo}");
        assert!(!photo.contains("alice"));
        assert!(!photo.contains("vacation"));
        assert!(!photo.contains("IMG_1234"));

        let settings = redact_path(Path::new(
            r"C:\Users\alice\AppData\Roaming\com.lightframe.app\settings.json",
        ));
        assert!(settings.starts_with("path#"));
        assert!(settings.ends_with("(settings.json)"), "unexpected: {settings}");
        assert!(!settings.contains("alice"));

        let shard = redact_path(Path::new("/home/bob/.config/lightframe/curation/3a.json"));
        assert!(shard.ends_with("(3a.json)"), "unexpected: {shard}");
        assert!(!shard.contains("bob"));
    }

    #[test]
    fn redact_text_scrubs_windows_unc_posix_and_newlines() {
        let input = "Failed on 'C:\\Users\\Alice\\My Photos\\secret.jpg', \\\\nas\\share\\album\\pic.png, /Users/bob/pic.heic, /home/carol/raw.nef\nline2\r\nline3";
        let scrubbed = redact_text(input);
        assert!(!scrubbed.contains("Alice"), "scrubbed: {scrubbed}");
        assert!(!scrubbed.contains("My Photos"), "scrubbed: {scrubbed}");
        assert!(!scrubbed.contains("secret"), "scrubbed: {scrubbed}");
        assert!(!scrubbed.contains("nas"), "scrubbed: {scrubbed}");
        assert!(!scrubbed.contains("bob"), "scrubbed: {scrubbed}");
        assert!(!scrubbed.contains("carol"), "scrubbed: {scrubbed}");
        assert!(!scrubbed.contains('\n'), "scrubbed: {scrubbed}");
        assert!(!scrubbed.contains('\r'), "scrubbed: {scrubbed}");
        assert!(scrubbed.contains("(.jpg)"), "scrubbed: {scrubbed}");
        assert!(scrubbed.contains("(.png)"), "scrubbed: {scrubbed}");
        assert!(scrubbed.contains("(.heic)"), "scrubbed: {scrubbed}");
        assert!(scrubbed.contains("(.nef)"), "scrubbed: {scrubbed}");
    }

    #[test]
    fn redact_text_preserves_non_path_https_urls_and_scrubs_asset_urls() {
        let text = "Update from https://github.com/nushydude/lightframe failed for asset://localhost/C%3A/Users/alice/img.png and lightframe-media://localhost/session/s1/image/i1 and http://lightframe-media.localhost/generated/previews/a.jpg?v=1";
        let scrubbed = redact_text(text);
        assert!(scrubbed.contains("https://github.com/nushydude/lightframe"));
        assert!(!scrubbed.contains("alice"));
        assert!(!scrubbed.contains("lightframe-media"));
        assert!(!scrubbed.contains("session/s1"));
        assert_eq!(scrubbed.matches("[redacted-asset]").count(), 3);
    }

    #[test]
    fn redact_text_scrubs_unquoted_paths_with_spaces_without_swallowing_prose() {
        let shortcut_err = "C:\\Users\\Alice Smith\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\LightFrame.lnk: Access denied";
        let scrubbed_shortcut = redact_text(shortcut_err);
        assert!(!scrubbed_shortcut.contains("Alice"), "scrubbed: {scrubbed_shortcut}");
        assert!(!scrubbed_shortcut.contains("Smith"), "scrubbed: {scrubbed_shortcut}");
        assert!(!scrubbed_shortcut.contains("Start Menu"), "scrubbed: {scrubbed_shortcut}");
        assert!(!scrubbed_shortcut.contains("LightFrame.lnk"), "scrubbed: {scrubbed_shortcut}");
        assert!(
            scrubbed_shortcut.ends_with("(.lnk): Access denied"),
            "scrubbed: {scrubbed_shortcut}"
        );

        let cases = [
            (
                "C:\\Users\\Alice\\My Photos\\secret.jpg",
                "(.jpg)",
                &["Alice", "My Photos", "secret"][..],
            ),
            ("\\\\?\\C:\\Users\\Alice Smith\\pic.jpg", "(.jpg)", &["Alice", "Smith", "pic"][..]),
            (
                "\\\\nas\\My Share\\album\\pic.png",
                "(.png)",
                &["nas", "My Share", "album", "pic"][..],
            ),
            (
                "/Users/Alice Smith/Pictures/pic.heic",
                "(.heic)",
                &["Alice", "Smith", "Pictures", "pic"][..],
            ),
            (
                "Error in C:\\Users\\Alice\\my cool photo.jpg: Access denied",
                "(.jpg): Access denied",
                &["Alice", "my cool", "photo"][..],
            ),
            ("C:\\Users\\Alice\\my cool photo.jpg", "(.jpg)", &["Alice", "my cool", "photo"][..]),
        ];
        for (input, expected_suffix, forbidden) in cases {
            let scrubbed = redact_text(input);
            assert!(scrubbed.ends_with(expected_suffix), "input={input} scrubbed={scrubbed}");
            for token in forbidden {
                assert!(!scrubbed.contains(token), "leaked '{token}' in '{scrubbed}'");
            }
        }

        let prose = redact_text("Failed on C:\\Users\\Alice\\photo.jpg with code 5");
        assert!(!prose.contains("Alice"), "prose: {prose}");
        assert!(!prose.contains("photo"), "prose: {prose}");
        assert!(prose.starts_with("Failed on path#"), "prose: {prose}");
        assert!(prose.ends_with("(.jpg) with code 5"), "prose: {prose}");

        let paren_prose = redact_text("Open C:\\Users\\Alice\\photo.jpg (read-only)");
        assert!(!paren_prose.contains("Alice"), "paren_prose: {paren_prose}");
        assert!(paren_prose.ends_with("(.jpg) (read-only)"), "paren_prose: {paren_prose}");
    }

    #[test]
    fn redact_text_scrubs_file_urls() {
        let cases = [
            "Open file:///Users/alice/Pictures/photo.jpg failed",
            "Read file:///home/carol/raw.nef",
            "Load file://localhost/Users/alice/pic.jpg (retry)",
            "Denied FILE:///C:/Users/Alice%20Smith/My%20Photos/cat.jpg: error",
            "Failed 'file:///Users/Alice Smith/My Photos/cat.jpg'",
        ];
        for input in cases {
            let scrubbed = redact_text(input);
            assert!(!scrubbed.contains("file://"), "leaked file:// in {scrubbed}");
            assert!(!scrubbed.contains("FILE://"), "leaked FILE:// in {scrubbed}");
            assert!(!scrubbed.contains("alice"), "leaked alice in {scrubbed}");
            assert!(!scrubbed.contains("Alice"), "leaked Alice in {scrubbed}");
            assert!(!scrubbed.contains("carol"), "leaked carol in {scrubbed}");
            assert!(!scrubbed.contains("cat.jpg"), "leaked cat.jpg in {scrubbed}");
            assert!(scrubbed.contains("[redacted-path]"), "missing [redacted-path] in {scrubbed}");
        }
    }

    #[test]
    fn redact_text_handles_multibyte_utf8_across_byte_boundary_7() {
        assert_eq!(redact_text("日本語"), "日本語");
        assert_eq!(redact_text("Café ☕"), "Café ☕");
        assert_eq!(redact_text("123456é"), "123456é");

        let drive_utf8 = redact_text("C:\\Users\\Alice 123456é\\pic.jpg");
        assert!(!drive_utf8.contains("Alice"), "scrubbed: {drive_utf8}");
        assert!(!drive_utf8.contains("123456é"), "scrubbed: {drive_utf8}");
        assert!(!drive_utf8.contains("pic.jpg"), "scrubbed: {drive_utf8}");
        assert!(drive_utf8.ends_with("(.jpg)"), "scrubbed: {drive_utf8}");

        let folder_utf8 = redact_text("C:\\Users\\Alice\\My 日本語\\pic.jpg");
        assert!(!folder_utf8.contains("Alice"), "scrubbed: {folder_utf8}");
        assert!(!folder_utf8.contains("日本語"), "scrubbed: {folder_utf8}");
        assert!(!folder_utf8.contains("pic.jpg"), "scrubbed: {folder_utf8}");
        assert!(folder_utf8.ends_with("(.jpg)"), "scrubbed: {folder_utf8}");

        let file_url_utf8 = redact_text("file:///Users/Alice/café.jpg");
        assert!(!file_url_utf8.contains("Alice"), "scrubbed: {file_url_utf8}");
        assert!(!file_url_utf8.contains("café"), "scrubbed: {file_url_utf8}");
        assert_eq!(file_url_utf8, "[redacted-path]");
    }

    #[test]
    fn redact_text_scrubs_adversarial_real_world_filenames_and_folders() {
        let cases: &[(&str, &[&str], &[&str])] = &[
            (
                r"Failed to read C:\Users\Alice Smith\My Photos\my secret photo.jpg",
                &["Alice", "Smith", "My Photos", "secret", "photo.jpg"],
                &["Failed to read ", "(.jpg)"],
            ),
            (
                r"Error in C:\Users\Alice\Alice's Photos\secret.jpg",
                &["Alice", "'s", "Photos", "secret"],
                &["Error in ", "(.jpg)"],
            ),
            (
                "Error in /Users/Alice Smith/My Photos/my secret photo.jpg",
                &["Alice", "Smith", "My Photos", "secret", "photo.jpg"],
                &["Error in ", "(.jpg)"],
            ),
            (
                r"Failed to open C:\Users\Alice\My Secret Folder",
                &["Alice", "My", "Secret", "Folder"],
                &["Failed to open path#"],
            ),
            (
                r"Failed to open C:\Users\Alice\My Secret Folder: Permission denied",
                &["Alice", "Secret", "Folder"],
                &["Failed to open path#", ": Permission denied"],
            ),
            (
                r"C:\Users\Alice\Alice's Photos\IMG (1).jpg",
                &["Alice", "'s", "Photos", "IMG", "(1)"],
                &["path#", "(.jpg)"],
            ),
            (
                r"C:\Users\Alice\Vacation (2026)\secret.jpg",
                &["Alice", "Vacation", "(2026)", "secret"],
                &["path#", "(.jpg)"],
            ),
            (
                r"C:\Users\Alice\Photos, Summer\secret.jpg",
                &["Alice", "Photos", "Summer", "secret"],
                &["path#", "(.jpg)"],
            ),
            (
                r"C:\Users\Alice\john.doe Pictures\secret.jpg",
                &["Alice", "john.doe", "Pictures", "secret"],
                &["path#", "(.jpg)"],
            ),
            (
                r"C:\Users\Alice\my.photo 2.jpg",
                &["Alice", "my.photo", "2.jpg"],
                &["path#", "(.jpg)"],
            ),
            (
                "Failed on /Volumes/Alice's Drive/Summer, 2026/IMG (1).heic: permission denied",
                &["Alice", "Drive", "Summer", "2026", "IMG", "(1)"],
                &["Failed on path#", "(.heic): permission denied"],
            ),
            (
                r"Error in 'C:\Users\Alice\Alice's Photos\secret.jpg': denied",
                &["Alice", "'s", "Photos", "secret"],
                &["Error in 'path#", "(.jpg)': denied"],
            ),
            (
                r"'C:\Users\O'Connor\secret.jpg'",
                &["O'Connor", "Connor", "secret"],
                &["'path#", "(.jpg)'"],
            ),
            (
                r"'C:\Users\Chris' Photos\secret.jpg'",
                &["Chris", "Photos", "secret"],
                &["'path#", "(.jpg)'"],
            ),
            (
                r"Failed on C:\Users\Alice\Mom and Dad\Bride and Groom.jpg",
                &["Alice", "Mom", "Dad", "Bride", "Groom"],
                &["Failed on path#", "(.jpg)"],
            ),
            (
                r"Failed on C:\Users\Alice\Trip to Paris.jpg with code 5",
                &["Alice", "Trip", "Paris"],
                &["Failed on path#", "(.jpg) with code 5"],
            ),
        ];

        for (input, forbidden, required) in cases {
            let scrubbed = redact_text(input);
            for token in *forbidden {
                assert!(
                    !scrubbed.contains(token),
                    "leaked '{token}' from '{input}' -> '{scrubbed}'"
                );
            }
            for token in *required {
                assert!(
                    scrubbed.contains(token),
                    "missing '{token}' from '{input}' -> '{scrubbed}'"
                );
            }
        }
    }

    #[test]
    fn redact_text_runs_in_linear_time_on_pathological_inputs() {
        let long_spaced = format!(r"Failed on C:\a {}end", "word ".repeat(3000));
        let started = Instant::now();
        let scrubbed_spaced = redact_text(&long_spaced);
        let elapsed_spaced = started.elapsed();
        assert!(scrubbed_spaced.starts_with("Failed on path#"));
        assert!(
            elapsed_spaced < Duration::from_millis(200),
            "long spaced path redaction took {elapsed_spaced:?}"
        );

        let long_quotes = format!(r"'C:\Users\Alice\a'{}", "'".repeat(5000));
        let started_quotes = Instant::now();
        let scrubbed_quotes = redact_text(&long_quotes);
        let elapsed_quotes = started_quotes.elapsed();
        assert!(!scrubbed_quotes.contains("Alice"));
        assert!(
            elapsed_quotes < Duration::from_millis(200),
            "repeated quote redaction took {elapsed_quotes:?}"
        );
    }

    #[test]
    fn panic_hook_reentrancy_guard_resets_flag_on_unwind() {
        IN_PANIC_HOOK.with(|flag| flag.set(false));
        let _ = std::panic::catch_unwind(|| {
            IN_PANIC_HOOK.with(|flag| flag.set(true));
            let _guard = PanicHookReentrancyGuard;
            panic!("simulated nested panic");
        });
        assert!(
            !IN_PANIC_HOOK.with(|flag| flag.get()),
            "IN_PANIC_HOOK must reset to false even after unwinding"
        );
    }

    #[test]
    fn logger_rotates_when_exceeding_max_bytes_and_caps_total_files() {
        let dir = tempdir().unwrap();
        let logger = Logger::new_for_tests(dir.path().to_path_buf(), Level::Info, 512);

        for idx in 0..30 {
            logger.write_record(
                Level::Info,
                "test",
                &format!("entry-{idx:02}-payload-padding-0123456789"),
            );
        }

        let active = dir.path().join(ACTIVE_LOG_FILE);
        let rotated = dir.path().join(ROTATED_LOG_FILE);
        assert!(active.is_file(), "active log must exist");
        assert!(rotated.is_file(), "rotated log.1 must exist");
        assert!(fs::metadata(&active).unwrap().len() <= 512);
        assert!(fs::metadata(&rotated).unwrap().len() <= 512);

        let tail = read_tail_lines(dir.path(), 50);
        assert!(tail.iter().any(|l| l.contains("entry-29")));
    }

    #[test]
    fn level_filtering_respects_lightframe_log_env_and_release_defaults() {
        assert_eq!(resolve_min_level(Some("debug")), Level::Debug);
        assert_eq!(resolve_min_level(Some(" DEBUG ")), Level::Debug);
        if cfg!(debug_assertions) {
            assert_eq!(resolve_min_level(None), Level::Debug);
        } else {
            assert_eq!(resolve_min_level(None), Level::Info);
        }

        let dir = tempdir().unwrap();
        let logger =
            Logger::new_for_tests(dir.path().to_path_buf(), Level::Info, MAX_LOG_FILE_BYTES);
        logger.write_record(Level::Debug, "test", "debug-should-drop");
        logger.write_record(Level::Info, "test", "info-should-keep");
        logger.write_record(Level::Warn, "test", "warn-should-keep");
        logger.write_record(Level::Error, "test", "error-should-keep");

        let lines = read_tail_lines(dir.path(), 20);
        assert_eq!(lines.len(), 3);
        assert!(!lines.iter().any(|l| l.contains("debug-should-drop")));
        assert!(lines[0].contains("[INFO]"));
        assert!(lines[1].contains("[WARN]"));
        assert!(lines[2].contains("[ERROR]"));
    }

    #[test]
    fn panic_report_formats_writes_and_parses_without_deadlocking_held_logger() {
        let dir = tempdir().unwrap();
        let logger =
            Logger::new_for_tests(dir.path().to_path_buf(), Level::Info, MAX_LOG_FILE_BYTES);

        // Hold logger lock on this thread to prove try_append_panic_line does not deadlock.
        let _held = logger.inner.lock().unwrap();
        logger.try_append_panic_line("panic", "should skip cleanly while locked");
        drop(_held);

        let report = format_panic_report(
            "2026-12-31T12:00:00.000Z",
            env!("CARGO_PKG_VERSION"),
            "worker-1",
            "C:\\Users\\alice\\repo\\src-tauri\\src\\lib.rs:10:2",
            "boom at C:\\Users\\alice\\Pictures\\cat.jpg",
            "   0: frame_one\n   1: C:\\Users\\alice\\src\\main.rs:5",
        );
        write_panic_report_to_dir(dir.path(), &report).unwrap();

        let summary = read_last_panic_summary(dir.path()).expect("last-panic.log summary");
        assert_eq!(summary.timestamp, "2026-12-31T12:00:00.000Z");
        assert_eq!(summary.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(summary.thread, "worker-1");
        assert!(!summary.location.contains("alice"));
        assert!(!summary.message.contains("alice"));
        assert!(!summary.message.contains("cat"));
        assert!(!summary.backtrace_preview.contains("alice"));
        assert!(summary.backtrace_preview.contains("frame_one"));
    }

    #[test]
    fn client_event_validation_sanitization_and_rate_limiting_work_in_isolated_temp_dir() {
        let dir = tempdir().unwrap();
        let _guard = install_test_logger(dir.path(), Level::Info);
        let limiter = Mutex::new(VecDeque::new());
        let base_now = Instant::now();

        let err = log_client_event_with_limiter(
            &limiter,
            base_now,
            "trace".to_string(),
            "ErrorBoundary".to_string(),
            "msg".to_string(),
            None,
        )
        .unwrap_err();
        assert!(err.contains("Unsupported client log level"));

        for idx in 0..MAX_CLIENT_EVENTS_PER_WINDOW {
            log_client_event_with_limiter(
                &limiter,
                base_now,
                "error".to_string(),
                "ErrorBoundary".to_string(),
                format!("crash-{idx} on C:\\Users\\alice\\secret.jpg"),
                Some("componentStack".to_string()),
            )
            .unwrap();
        }
        // 61st event inside 10s window is dropped without returning Err.
        log_client_event_with_limiter(
            &limiter,
            base_now + Duration::from_secs(1),
            "warn".to_string(),
            "ErrorBoundary".to_string(),
            "dropped-61st-event".to_string(),
            None,
        )
        .unwrap();
        // After 10s window expires, events are accepted again.
        log_client_event_with_limiter(
            &limiter,
            base_now + CLIENT_EVENT_WINDOW + Duration::from_millis(1),
            "info".to_string(),
            "ErrorBoundary".to_string(),
            "accepted-after-window".to_string(),
            None,
        )
        .unwrap();

        let lines = read_tail_lines(dir.path(), 100);
        assert_eq!(lines.len(), MAX_CLIENT_EVENTS_PER_WINDOW + 1);
        assert!(!lines.iter().any(|l| l.contains("alice")));
        assert!(!lines.iter().any(|l| l.contains("dropped-61st-event")));
        assert!(lines.last().unwrap().contains("accepted-after-window"));
    }

    #[test]
    fn resolve_pre_setup_log_dir_prefers_isolated_data_dir() {
        let isolated = std::env::temp_dir().join("lightframe-isolated-log-test");
        assert_eq!(resolve_pre_setup_log_dir(Some(isolated.clone())), Some(isolated.join("logs")));
    }
}
