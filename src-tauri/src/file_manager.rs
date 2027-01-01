use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(any(windows, test))]
use std::sync::Mutex;
#[cfg(any(windows, test))]
use std::time::{Duration, Instant};

use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

#[cfg(any(windows, test))]
const LIGHTCOMMANDER_EXE_NAMES: [&str; 2] =
    ["LightCommander.exe", "lightcommander-windows-x64.exe"];
#[cfg(any(windows, test))]
const LIGHTCOMMANDER_CACHE_TTL: Duration = Duration::from_secs(60);

#[cfg(any(windows, test))]
#[derive(Clone, Debug)]
struct CachedLightCommanderDetection {
    exe: Option<PathBuf>,
    checked_at: Instant,
}

#[cfg(any(windows, test))]
struct LightCommanderCache {
    entry: Mutex<Option<CachedLightCommanderDetection>>,
}

#[cfg(any(windows, test))]
impl LightCommanderCache {
    const fn new() -> Self {
        Self { entry: Mutex::new(None) }
    }

    fn get_or_detect<Detect, Exists>(
        &self,
        ttl: Duration,
        now: Instant,
        detect: Detect,
        exists: Exists,
    ) -> Option<PathBuf>
    where
        Detect: FnOnce() -> Option<PathBuf>,
        Exists: Fn(&Path) -> bool,
    {
        let cached = self.entry.lock().ok().and_then(|guard| guard.clone());
        if let Some(cached) = cached {
            if now.saturating_duration_since(cached.checked_at) < ttl {
                match cached.exe {
                    Some(path) if exists(&path) => return Some(path),
                    Some(_) => {
                        // Cached executable disappeared from disk; fall through
                        // and re-detect outside the lock.
                    }
                    None => return None,
                }
            }
        }

        // Run potentially slow registry/PATH discovery outside the cache lock.
        let detected = detect();
        if let Ok(mut guard) = self.entry.lock() {
            *guard = Some(CachedLightCommanderDetection { exe: detected.clone(), checked_at: now });
        }
        detected
    }

    fn invalidate(&self) {
        if let Ok(mut guard) = self.entry.lock() {
            *guard = None;
        }
    }
}

#[cfg(windows)]
static LIGHTCOMMANDER_CACHE: LightCommanderCache = LightCommanderCache::new();

/// Detect LightCommander using a bounded TTL cache so repeated Reveal actions do
/// not rescan the Uninstall registry hives or `%PATH%`, while invalidating if a
/// previously cached executable disappears from disk.
pub fn detect_lightcommander_exe_cached() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        LIGHTCOMMANDER_CACHE.get_or_detect(
            LIGHTCOMMANDER_CACHE_TTL,
            Instant::now(),
            detect_lightcommander_exe,
            |path| path.is_file(),
        )
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn invalidate_lightcommander_cache() {
    #[cfg(windows)]
    {
        LIGHTCOMMANDER_CACHE.invalidate();
    }
}

/// Reveal a file or open a folder using LightCommander when installed on Windows,
/// automatically falling back to the OS file manager (`tauri_plugin_opener`).
pub fn reveal_item(app: &AppHandle, target_path: &Path) -> Result<(), String> {
    let detected = detect_lightcommander_exe_cached();
    reveal_item_with_detected(app, target_path, detected.as_deref())
}

/// Reveal a file or folder using a pre-resolved LightCommander executable path
/// (allowing callers to perform cached discovery outside `Authority.operation.read()`).
pub fn reveal_item_with_detected(
    app: &AppHandle,
    target_path: &Path,
    detected_exe: Option<&Path>,
) -> Result<(), String> {
    reveal_item_with(
        target_path,
        || detected_exe.map(Path::to_path_buf),
        |exe, path| {
            let result = launch_lightcommander(exe, path);
            if result.is_err() {
                invalidate_lightcommander_cache();
            }
            result
        },
        |path| fallback_reveal_in_os(app, path),
    )
}

fn reveal_item_with<Detect, Launch, Fallback>(
    target_path: &Path,
    detect: Detect,
    launch: Launch,
    fallback: Fallback,
) -> Result<(), String>
where
    Detect: FnOnce() -> Option<PathBuf>,
    Launch: FnOnce(&Path, &Path) -> Result<(), String>,
    Fallback: FnOnce(&Path) -> Result<(), String>,
{
    if let Some(exe) = detect() {
        match launch(&exe, target_path) {
            Ok(()) => return Ok(()),
            Err(lc_error) => {
                crate::logging::warn!(
                    "file_manager",
                    "Failed to launch LightCommander ({}): {}; falling back to OS file manager",
                    crate::logging::redact_path(&exe),
                    lc_error
                );
                return fallback(target_path).map_err(|fallback_error| {
                    format!(
                        "LightCommander launch failed ({lc_error}); OS file manager fallback failed ({fallback_error})"
                    )
                });
            }
        }
    }

    fallback(target_path)
}

fn build_lightcommander_args(target_path: &Path) -> Result<Vec<OsString>, String> {
    if !target_path.is_absolute() {
        return Err("Target path must be absolute".to_string());
    }

    let path_str = target_path.to_string_lossy();
    if path_str.is_empty() {
        return Err("Target path must not be empty".to_string());
    }
    if path_str.starts_with("--") {
        return Err("Target path must not start with '--'".to_string());
    }

    Ok(vec![OsString::from("--shell-open"), target_path.as_os_str().to_os_string()])
}

fn launch_lightcommander(exe: &Path, target_path: &Path) -> Result<(), String> {
    let args = build_lightcommander_args(target_path)?;
    Command::new(exe)
        .args(&args)
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("Failed to spawn LightCommander: {error}"))
}

fn fallback_reveal_in_os(app: &AppHandle, target_path: &Path) -> Result<(), String> {
    if target_path.is_dir() {
        app.opener()
            .open_path(target_path.to_string_lossy().into_owned(), None::<&str>)
            .map_err(|error| error.to_string())
    } else {
        app.opener().reveal_item_in_dir(target_path).map_err(|error| error.to_string())
    }
}

#[cfg(any(windows, test))]
fn extract_exe_from_command_line(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Some(rest) = trimmed.strip_prefix('"') {
        let end_quote = rest.find('"')?;
        let candidate = rest[..end_quote].trim();
        return (!candidate.is_empty()).then(|| PathBuf::from(candidate));
    }

    let lower = trimmed.to_ascii_lowercase();
    if let Some(pos) = lower.find(".exe") {
        let end = pos + 4;
        let after = &trimmed[end..];
        if after.is_empty() || after.starts_with(char::is_whitespace) {
            let candidate = trimmed[..end].trim();
            if !candidate.is_empty() {
                return Some(PathBuf::from(candidate));
            }
        }
    }

    trimmed.split_whitespace().next().filter(|token| !token.is_empty()).map(PathBuf::from)
}

#[cfg(any(windows, test))]
fn strip_trailing_icon_index(value: &str) -> &str {
    if let Some((path_part, idx_part)) = value.rsplit_once(',') {
        if idx_part.trim().parse::<i32>().is_ok() {
            return path_part.trim();
        }
    }
    value
}

#[cfg(any(windows, test))]
fn extract_exe_from_display_icon(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let unquoted = if let Some(rest) = trimmed.strip_prefix('"') {
        if let Some(end_quote) = rest.find('"') {
            rest[..end_quote].trim()
        } else {
            rest.trim()
        }
    } else {
        trimmed
    };

    let cleaned = strip_trailing_icon_index(unquoted).trim_matches('"').trim();
    (!cleaned.is_empty()).then(|| PathBuf::from(cleaned))
}

#[cfg(any(windows, test))]
fn is_lightcommander_exe_name(path: &Path) -> bool {
    let file_name = path
        .to_str()
        .and_then(|raw| raw.rsplit(['\\', '/']).next())
        .or_else(|| path.file_name().and_then(|name| name.to_str()));
    let Some(file_name) = file_name else {
        return false;
    };
    LIGHTCOMMANDER_EXE_NAMES.iter().any(|allowed| file_name.eq_ignore_ascii_case(allowed))
}

#[cfg(any(windows, test))]
fn parse_backup_registered_exe(json_bytes: &[u8]) -> Option<PathBuf> {
    let value: serde_json::Value = serde_json::from_slice(json_bytes).ok()?;
    let registered = value.get("registered_exe")?.as_str()?.trim();
    (!registered.is_empty()).then(|| PathBuf::from(registered))
}

#[cfg(any(windows, test))]
fn find_lightcommander_in_dirs(dirs: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    for dir in dirs {
        if !dir.is_absolute() {
            continue;
        }
        for exe_name in LIGHTCOMMANDER_EXE_NAMES {
            let candidate = dir.join(exe_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(windows)]
mod platform {
    use super::{
        extract_exe_from_command_line, extract_exe_from_display_icon, find_lightcommander_in_dirs,
        is_lightcommander_exe_name, parse_backup_registered_exe,
    };
    use std::ffi::OsStr;
    use std::fs::File;
    use std::io::Read;
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};

    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{ERROR_MORE_DATA, ERROR_NO_MORE_ITEMS, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER,
        HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_SZ,
    };

    const MAX_REGISTRY_STRING_BYTES: u32 = 32 * 1024;
    const MAX_BACKUP_JSON_BYTES: u64 = 256 * 1024;
    const MAX_UNINSTALL_SUBKEYS: u32 = 4096;

    pub(super) struct RegKeyGuard(HKEY);

    impl Drop for RegKeyGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    fn is_valid_lightcommander_exe(path: &Path) -> bool {
        path.is_absolute() && path.is_file() && is_lightcommander_exe_name(path)
    }

    pub(super) fn open_reg_key(root: HKEY, subkey: &str) -> Option<RegKeyGuard> {
        let wide_subkey = to_wide_null(subkey);
        let mut hkey = HKEY::default();
        let status = unsafe {
            RegOpenKeyExW(root, PCWSTR(wide_subkey.as_ptr()), Some(0), KEY_READ, &mut hkey)
        };
        (status == ERROR_SUCCESS).then_some(RegKeyGuard(hkey))
    }

    pub(super) fn read_reg_string_from_key(
        key: &RegKeyGuard,
        value_name: Option<&str>,
    ) -> Option<String> {
        let wide_value = value_name.map(to_wide_null);
        let value_ptr = wide_value.as_ref().map_or(PCWSTR::null(), |buf| PCWSTR(buf.as_ptr()));
        // Per Win32 RegGetValueW docs, RRF_RT_REG_SZ without RRF_NOEXPAND accepts
        // REG_SZ and automatically expands REG_EXPAND_SZ.
        let flags = RRF_RT_REG_SZ;

        let mut byte_len: u32 = 0;
        let status = unsafe {
            RegGetValueW(key.0, PCWSTR::null(), value_ptr, flags, None, None, Some(&mut byte_len))
        };
        if status != ERROR_SUCCESS || byte_len == 0 || byte_len > MAX_REGISTRY_STRING_BYTES {
            return None;
        }

        let mut buffer = vec![0u16; (byte_len as usize).div_ceil(2)];
        let mut out_len = (buffer.len() * 2) as u32;
        let status = unsafe {
            RegGetValueW(
                key.0,
                PCWSTR::null(),
                value_ptr,
                flags,
                None,
                Some(buffer.as_mut_ptr().cast()),
                Some(&mut out_len),
            )
        };
        if status != ERROR_SUCCESS {
            return None;
        }

        let valid_units = (out_len as usize / 2).min(buffer.len());
        let slice = &buffer[..valid_units];
        let trimmed_len = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        Some(String::from_utf16_lossy(&slice[..trimmed_len]))
    }

    fn read_reg_default_string(root: HKEY, subkey: &str) -> Option<String> {
        let key = open_reg_key(root, subkey)?;
        read_reg_string_from_key(&key, None)
    }

    fn detect_from_registry_commands() -> Option<PathBuf> {
        const KEYS: [(HKEY, &str); 7] = [
            (HKEY_CURRENT_USER, r"Software\Classes\Directory\shell\open\command"),
            (HKEY_CURRENT_USER, r"Software\Classes\Drive\shell\open\command"),
            (
                HKEY_CURRENT_USER,
                r"Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}\shell\opennewwindow\command",
            ),
            (
                HKEY_CURRENT_USER,
                r"Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}\shell\open\command",
            ),
            (
                HKEY_CURRENT_USER,
                r"Software\Classes\Applications\LightCommander.exe\shell\open\command",
            ),
            (
                HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\App Paths\LightCommander.exe",
            ),
            (
                HKEY_LOCAL_MACHINE,
                r"Software\Microsoft\Windows\CurrentVersion\App Paths\LightCommander.exe",
            ),
        ];

        for (root, subkey) in KEYS {
            if let Some(raw) = read_reg_default_string(root, subkey) {
                if let Some(exe) = extract_exe_from_command_line(&raw) {
                    if is_valid_lightcommander_exe(&exe) {
                        return Some(exe);
                    }
                }
            }
        }
        None
    }

    fn detect_from_backup_json() -> Option<PathBuf> {
        let local_app_data = std::env::var_os("LOCALAPPDATA")?;
        let backup_path = PathBuf::from(local_app_data)
            .join("LightCommander")
            .join("default-explorer-backup.json");

        let file = File::open(&backup_path).ok()?;
        let mut buf = Vec::new();
        file.take(MAX_BACKUP_JSON_BYTES + 1).read_to_end(&mut buf).ok()?;
        if (buf.len() as u64) > MAX_BACKUP_JSON_BYTES {
            return None;
        }

        let exe = parse_backup_registered_exe(&buf)?;
        is_valid_lightcommander_exe(&exe).then_some(exe)
    }

    fn detect_from_standard_dirs() -> Option<PathBuf> {
        let mut dirs = Vec::new();

        if let Ok(current_exe) = std::env::current_exe() {
            if let Some(sibling_apps_root) = current_exe.parent().and_then(|p| p.parent()) {
                dirs.push(sibling_apps_root.join("LightCommander"));
            }
        }

        dirs.push(PathBuf::from(r"C:\Apps\LightCommander"));

        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_app_data);
            dirs.push(base.join("LightCommander"));
            dirs.push(base.join("Programs").join("LightCommander"));
        }
        if let Some(program_files) = std::env::var_os("ProgramFiles") {
            dirs.push(PathBuf::from(program_files).join("LightCommander"));
        }
        if let Some(program_files_x86) = std::env::var_os("ProgramFiles(x86)") {
            dirs.push(PathBuf::from(program_files_x86).join("LightCommander"));
        }
        if let Some(path_var) = std::env::var_os("PATH") {
            dirs.extend(std::env::split_paths(&path_var));
        }

        let found = find_lightcommander_in_dirs(dirs)?;
        is_valid_lightcommander_exe(&found).then_some(found)
    }

    fn detect_from_uninstall_hive(root: HKEY) -> Option<PathBuf> {
        const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
        let parent = open_reg_key(root, UNINSTALL_KEY)?;
        let mut name_buf = vec![0u16; 256];

        for index in 0..MAX_UNINSTALL_SUBKEYS {
            let mut name_len = name_buf.len() as u32;
            let status = unsafe {
                RegEnumKeyExW(
                    parent.0,
                    index,
                    Some(PWSTR(name_buf.as_mut_ptr())),
                    &mut name_len,
                    None,
                    None,
                    None,
                    None,
                )
            };

            if status == ERROR_NO_MORE_ITEMS {
                break;
            }
            if status == ERROR_MORE_DATA {
                continue;
            }
            if status != ERROR_SUCCESS {
                break;
            }

            let subkey_name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
            let Some(entry_key) = open_reg_key(parent.0, &subkey_name) else {
                continue;
            };

            let Some(display_name) = read_reg_string_from_key(&entry_key, Some("DisplayName"))
            else {
                continue;
            };
            if !display_name.trim().eq_ignore_ascii_case("LightCommander") {
                continue;
            }

            if let Some(display_icon) = read_reg_string_from_key(&entry_key, Some("DisplayIcon")) {
                if let Some(exe) = extract_exe_from_display_icon(&display_icon) {
                    if is_valid_lightcommander_exe(&exe) {
                        return Some(exe);
                    }
                }
            }

            if let Some(install_location) =
                read_reg_string_from_key(&entry_key, Some("InstallLocation"))
            {
                let cleaned = install_location.trim().trim_matches('"').trim();
                if !cleaned.is_empty() {
                    if let Some(exe) = find_lightcommander_in_dirs([PathBuf::from(cleaned)]) {
                        if is_valid_lightcommander_exe(&exe) {
                            return Some(exe);
                        }
                    }
                }
            }
        }

        None
    }

    pub(super) fn detect_lightcommander_exe() -> Option<PathBuf> {
        detect_from_registry_commands()
            .or_else(detect_from_backup_json)
            .or_else(detect_from_standard_dirs)
            .or_else(|| detect_from_uninstall_hive(HKEY_CURRENT_USER))
            .or_else(|| detect_from_uninstall_hive(HKEY_LOCAL_MACHINE))
    }
}

#[cfg(windows)]
fn detect_lightcommander_exe() -> Option<PathBuf> {
    platform::detect_lightcommander_exe()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn build_lightcommander_args_accepts_absolute_file_and_dir_paths() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("photo.jpg");

        let dir_args = build_lightcommander_args(dir.path()).unwrap();
        assert_eq!(
            dir_args,
            vec![OsString::from("--shell-open"), dir.path().as_os_str().to_os_string()]
        );

        let file_args = build_lightcommander_args(&file).unwrap();
        assert_eq!(
            file_args,
            vec![OsString::from("--shell-open"), file.as_os_str().to_os_string()]
        );
    }

    #[test]
    fn build_lightcommander_args_rejects_relative_empty_and_option_like_paths() {
        assert!(build_lightcommander_args(Path::new("")).is_err());
        assert!(build_lightcommander_args(Path::new("relative/photo.jpg")).is_err());
        assert!(build_lightcommander_args(Path::new("--evil-flag")).is_err());
    }

    #[test]
    fn extract_exe_from_command_line_handles_quoted_unquoted_and_empty_inputs() {
        assert_eq!(
            extract_exe_from_command_line(
                r#""C:\Program Files\LightCommander\LightCommander.exe" --shell-open "%1""#
            ),
            Some(PathBuf::from(r"C:\Program Files\LightCommander\LightCommander.exe"))
        );
        assert_eq!(
            extract_exe_from_command_line(r#"  "C:\Apps\LightCommander.exe" "%1"  "#),
            Some(PathBuf::from(r"C:\Apps\LightCommander.exe"))
        );
        assert_eq!(
            extract_exe_from_command_line(r"C:\Apps\LightCommander\LightCommander.exe %1"),
            Some(PathBuf::from(r"C:\Apps\LightCommander\LightCommander.exe"))
        );
        assert_eq!(
            extract_exe_from_command_line(r"C:\Program Files\LightCommander\LightCommander.exe %1"),
            Some(PathBuf::from(r"C:\Program Files\LightCommander\LightCommander.exe"))
        );
        assert_eq!(extract_exe_from_command_line(""), None);
        assert_eq!(extract_exe_from_command_line("   "), None);
        assert_eq!(extract_exe_from_command_line(r#""""#), None);
    }

    #[test]
    fn is_lightcommander_exe_name_validates_known_executable_names_only() {
        assert!(is_lightcommander_exe_name(Path::new(
            r"C:\Apps\LightCommander\LightCommander.exe"
        )));
        assert!(is_lightcommander_exe_name(Path::new(r"C:\Apps\LIGHTCOMMANDER.EXE")));
        assert!(is_lightcommander_exe_name(Path::new(r"C:\Apps\lightcommander-windows-x64.exe")));
        assert!(is_lightcommander_exe_name(Path::new(r"C:\Apps\LIGHTCOMMANDER-WINDOWS-X64.EXE")));

        assert!(!is_lightcommander_exe_name(Path::new(r"C:\Windows\explorer.exe")));
        assert!(!is_lightcommander_exe_name(Path::new(r"C:\Apps\LightCommander.bat")));
        assert!(!is_lightcommander_exe_name(Path::new(r"C:\Apps\LightCommander")));
    }

    #[test]
    fn parse_backup_registered_exe_parses_valid_and_rejects_invalid_json() {
        let valid = br#"{"registered_exe":"C:\\Apps\\LightCommander\\LightCommander.exe"}"#;
        assert_eq!(
            parse_backup_registered_exe(valid),
            Some(PathBuf::from(r"C:\Apps\LightCommander\LightCommander.exe"))
        );

        assert_eq!(parse_backup_registered_exe(br#"{"other":"value"}"#), None);
        assert_eq!(parse_backup_registered_exe(br#"{"registered_exe":"   "}"#), None);
        assert_eq!(parse_backup_registered_exe(br#"not-json"#), None);
    }

    #[test]
    fn find_lightcommander_in_dirs_respects_order_and_ignores_unrelated_executables() {
        let first = tempdir().unwrap();
        let second = tempdir().unwrap();
        let third = tempdir().unwrap();

        fs::write(first.path().join("explorer.exe"), b"stub").unwrap();
        let expected_second = second.path().join("lightcommander-windows-x64.exe");
        fs::write(&expected_second, b"stub").unwrap();
        let third_exe = third.path().join("LightCommander.exe");
        fs::write(&third_exe, b"stub").unwrap();

        assert_eq!(
            find_lightcommander_in_dirs([
                first.path().to_path_buf(),
                second.path().to_path_buf(),
                third.path().to_path_buf(),
            ]),
            Some(expected_second)
        );

        assert_eq!(find_lightcommander_in_dirs([third.path().to_path_buf()]), Some(third_exe));

        assert_eq!(find_lightcommander_in_dirs([first.path().to_path_buf()]), None);
    }

    #[test]
    fn reveal_item_with_uses_lightcommander_and_skips_fallback_on_success() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("photo.jpg");
        let fallback_called = Cell::new(false);
        let launched_exe = std::cell::RefCell::new(None);

        let result = reveal_item_with(
            &target,
            || Some(PathBuf::from(r"C:\Apps\LightCommander\LightCommander.exe")),
            |exe, path| {
                *launched_exe.borrow_mut() = Some((exe.to_path_buf(), path.to_path_buf()));
                Ok(())
            },
            |_| {
                fallback_called.set(true);
                Ok(())
            },
        );

        assert!(result.is_ok());
        assert!(!fallback_called.get());
        assert_eq!(
            launched_exe.into_inner(),
            Some((PathBuf::from(r"C:\Apps\LightCommander\LightCommander.exe"), target))
        );
    }

    #[test]
    fn reveal_item_with_falls_back_when_lightcommander_is_absent() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("photo.jpg");
        let fallback_called = Cell::new(false);

        let result = reveal_item_with(
            &target,
            || None,
            |_, _| panic!("launch should not be called when LightCommander is absent"),
            |path| {
                assert_eq!(path, target.as_path());
                fallback_called.set(true);
                Ok(())
            },
        );

        assert!(result.is_ok());
        assert!(fallback_called.get());
    }

    #[test]
    fn reveal_item_with_falls_back_when_lightcommander_launch_fails() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("photo.jpg");
        let fallback_called = Cell::new(false);

        let result = reveal_item_with(
            &target,
            || Some(PathBuf::from(r"C:\Apps\LightCommander\LightCommander.exe")),
            |_, _| Err("spawn failed".to_string()),
            |path| {
                assert_eq!(path, target.as_path());
                fallback_called.set(true);
                Ok(())
            },
        );

        assert!(result.is_ok());
        assert!(fallback_called.get());
    }

    #[test]
    fn reveal_item_with_returns_combined_error_when_both_fail() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("photo.jpg");

        let err = reveal_item_with(
            &target,
            || Some(PathBuf::from(r"C:\Apps\LightCommander\LightCommander.exe")),
            |_, _| Err("lc spawn failed".to_string()),
            |_| Err("os opener failed".to_string()),
        )
        .unwrap_err();

        assert!(err.contains("lc spawn failed"), "unexpected error: {err}");
        assert!(err.contains("os opener failed"), "unexpected error: {err}");
    }

    #[test]
    fn extract_exe_from_display_icon_strips_quotes_and_icon_indices() {
        assert_eq!(
            extract_exe_from_display_icon(
                r#""C:\Program Files\LightCommander\LightCommander.exe,0""#
            ),
            Some(PathBuf::from(r"C:\Program Files\LightCommander\LightCommander.exe"))
        );
        assert_eq!(
            extract_exe_from_display_icon(
                r#""C:\Program Files\LightCommander\LightCommander.exe",0"#
            ),
            Some(PathBuf::from(r"C:\Program Files\LightCommander\LightCommander.exe"))
        );
        assert_eq!(
            extract_exe_from_display_icon(r"C:\Apps\LightCommander\LightCommander.exe,0"),
            Some(PathBuf::from(r"C:\Apps\LightCommander\LightCommander.exe"))
        );
        assert_eq!(
            extract_exe_from_display_icon(r"C:\Apps\LightCommander\LightCommander.exe,-1"),
            Some(PathBuf::from(r"C:\Apps\LightCommander\LightCommander.exe"))
        );
        assert_eq!(
            extract_exe_from_display_icon(r#""C:\Apps\LightCommander\LightCommander.exe""#),
            Some(PathBuf::from(r"C:\Apps\LightCommander\LightCommander.exe"))
        );
        assert_eq!(extract_exe_from_display_icon(""), None);
        assert_eq!(extract_exe_from_display_icon("   "), None);
        assert_eq!(extract_exe_from_display_icon(r#""""#), None);
        assert_eq!(extract_exe_from_display_icon(",0"), None);
    }

    #[test]
    fn find_lightcommander_in_dirs_skips_relative_and_empty_directories() {
        let abs_dir = tempdir().unwrap();
        let expected = abs_dir.path().join("LightCommander.exe");
        fs::write(&expected, b"stub").unwrap();

        assert_eq!(
            find_lightcommander_in_dirs([
                PathBuf::from(""),
                PathBuf::from("."),
                PathBuf::from("relative/bin"),
                abs_dir.path().to_path_buf(),
            ]),
            Some(expected)
        );
        assert_eq!(
            find_lightcommander_in_dirs([
                PathBuf::from(""),
                PathBuf::from("."),
                PathBuf::from("relative/bin"),
            ]),
            None
        );
    }

    #[test]
    fn lightcommander_cache_reuses_positive_and_negative_results_and_invalidates_when_missing() {
        let cache = LightCommanderCache::new();
        let dir = tempdir().unwrap();
        let exe = dir.path().join("LightCommander.exe");
        fs::write(&exe, b"stub").unwrap();
        let ttl = LIGHTCOMMANDER_CACHE_TTL;
        let t0 = Instant::now();
        let calls = Cell::new(0usize);

        // Positive lookup populates cache and avoids re-probing within TTL.
        let first = cache.get_or_detect(
            ttl,
            t0,
            || {
                calls.set(calls.get() + 1);
                Some(exe.clone())
            },
            |p| p.is_file(),
        );
        assert_eq!(first.as_ref(), Some(&exe));
        assert_eq!(calls.get(), 1);

        let second = cache.get_or_detect(
            ttl,
            t0 + Duration::from_secs(10),
            || {
                calls.set(calls.get() + 1);
                panic!("positive cache hit should not re-probe");
            },
            |p| p.is_file(),
        );
        assert_eq!(second.as_ref(), Some(&exe));
        assert_eq!(calls.get(), 1);

        // Deleting the cached executable invalidates immediately even within TTL.
        fs::remove_file(&exe).unwrap();
        let third = cache.get_or_detect(
            ttl,
            t0 + Duration::from_secs(15),
            || {
                calls.set(calls.get() + 1);
                None
            },
            |p| p.is_file(),
        );
        assert_eq!(third, None);
        assert_eq!(calls.get(), 2);

        // Negative lookup is cached within TTL and re-probed after TTL expires.
        let fourth = cache.get_or_detect(
            ttl,
            t0 + Duration::from_secs(20),
            || {
                calls.set(calls.get() + 1);
                panic!("negative cache hit should not re-probe within TTL");
            },
            |p| p.is_file(),
        );
        assert_eq!(fourth, None);
        assert_eq!(calls.get(), 2);

        let fifth = cache.get_or_detect(
            ttl,
            t0 + Duration::from_secs(90),
            || {
                calls.set(calls.get() + 1);
                None
            },
            |p| p.is_file(),
        );
        assert_eq!(fifth, None);
        assert_eq!(calls.get(), 3);

        // Explicit invalidation forces an immediate re-probe.
        cache.invalidate();
        let sixth = cache.get_or_detect(
            ttl,
            t0 + Duration::from_secs(95),
            || {
                calls.set(calls.get() + 1);
                None
            },
            |p| p.is_file(),
        );
        assert_eq!(sixth, None);
        assert_eq!(calls.get(), 4);
    }

    #[cfg(windows)]
    #[test]
    fn read_reg_string_from_key_reads_reg_sz_and_expands_reg_expand_sz() {
        use windows::Win32::System::Registry::HKEY_LOCAL_MACHINE;

        let cv_key = platform::open_reg_key(
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
        )
        .expect("expected Windows NT CurrentVersion registry key");
        let system_root = platform::read_reg_string_from_key(&cv_key, Some("SystemRoot"))
            .expect("expected REG_SZ SystemRoot value");
        assert!(!system_root.is_empty(), "SystemRoot should be non-empty");

        let env_key = platform::open_reg_key(
            HKEY_LOCAL_MACHINE,
            r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
        )
        .expect("expected Session Manager Environment registry key");
        let comspec = platform::read_reg_string_from_key(&env_key, Some("ComSpec"))
            .expect("expected REG_EXPAND_SZ ComSpec value");
        assert!(!comspec.is_empty(), "ComSpec should be non-empty");
        assert!(
            !comspec.contains('%'),
            "ComSpec should have environment variables expanded, got: {comspec}"
        );
    }
}
