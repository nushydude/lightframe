use crate::commands::RecentFolder;

#[cfg(windows)]
mod imp {
    use super::RecentFolder;
    use std::collections::HashSet;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    use windows::core::{Interface, PCWSTR};
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND};
    use windows::Win32::Storage::EnhancedStorage::PKEY_Title;
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::Common::{IObjectArray, IObjectCollection};
    use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
    use windows::Win32::UI::Shell::{
        DestinationList, EnumerableObjectCollection, ICustomDestinationList, IShellLinkW, ShellLink,
    };

    const APP_USER_MODEL_ID: &str = "com.lightframe.app";
    const CATEGORY_NAME: &str = "Recent Folders";
    const FOLDER_ARGUMENT: &str = "--folder";

    pub fn set_process_app_user_model_id() -> Result<(), String> {
        let app_id = wide_string(APP_USER_MODEL_ID);
        unsafe {
            windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(PCWSTR(
                app_id.as_ptr(),
            ))
        }
        .map_err(|error| format!("failed to set LightFrame AppUserModelID: {error}"))
    }

    pub fn update_recent_folders_jump_list(
        recent_folders: Vec<RecentFolder>,
    ) -> Result<Vec<String>, String> {
        run_on_sta_thread(move || update_recent_folders_jump_list_sta(recent_folders))
    }

    fn run_on_sta_thread<T, F>(work: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, String> + Send + 'static,
    {
        let handle = std::thread::Builder::new()
            .name("lightframe-jump-list-sta".to_string())
            .spawn(move || {
                let _com = ComApartment::new()?;
                work()
            })
            .map_err(|error| format!("failed to spawn Jump List STA thread: {error}"))?;

        handle.join().map_err(|_| "Jump List STA worker thread panicked".to_string())?
    }

    fn delete_jump_list(
        destination_list: &ICustomDestinationList,
        app_id: &[u16],
    ) -> Result<(), String> {
        let result = unsafe { destination_list.DeleteList(PCWSTR(app_id.as_ptr())) };
        match result {
            Ok(()) => Ok(()),
            Err(error)
                if error.code() == ERROR_FILE_NOT_FOUND.to_hresult()
                    || error.code() == ERROR_PATH_NOT_FOUND.to_hresult() =>
            {
                Ok(())
            }
            Err(error) => Err(format!("failed to clear Windows Jump List: {error}")),
        }
    }

    fn update_recent_folders_jump_list_sta(
        recent_folders: Vec<RecentFolder>,
    ) -> Result<Vec<String>, String> {
        let destination_list: ICustomDestinationList =
            unsafe { CoCreateInstance(&DestinationList, None, CLSCTX_INPROC_SERVER) }
                .map_err(|error| format!("failed to create Windows Jump List: {error}"))?;

        let app_id = wide_string(APP_USER_MODEL_ID);
        if recent_folders.is_empty() {
            delete_jump_list(&destination_list, &app_id)?;
            return Ok(Vec::new());
        }

        let executable_path = std::env::current_exe()
            .map_err(|error| format!("failed to resolve LightFrame executable: {error}"))?;
        unsafe {
            destination_list
                .SetAppID(PCWSTR(app_id.as_ptr()))
                .map_err(|error| format!("failed to set Jump List application ID: {error}"))?;
        }

        let mut minimum_slots = 0;
        let removed_destinations: IObjectArray =
            unsafe { destination_list.BeginList(&mut minimum_slots) }
                .map_err(|error| format!("failed to begin Windows Jump List update: {error}"))?;
        let transaction = JumpListTransaction::new(&destination_list);

        let removed_paths = removed_folder_paths(&removed_destinations)?;
        let removed_keys: HashSet<String> =
            removed_paths.iter().map(|path| normalize_path(path)).collect();
        let filtered_folders = dedupe_and_filter_recent_folders(recent_folders, &removed_keys);

        let collection: IObjectCollection =
            unsafe { CoCreateInstance(&EnumerableObjectCollection, None, CLSCTX_INPROC_SERVER) }
                .map_err(|error| format!("failed to create Jump List item collection: {error}"))?;
        let mut added_count = 0usize;

        for folder in filtered_folders {
            let shell_link: IShellLinkW =
                unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }
                    .map_err(|error| format!("failed to create Jump List folder link: {error}"))?;
            let executable_wide = wide_string(executable_path.as_os_str());
            let arguments_wide = wide_string(format!(
                "{FOLDER_ARGUMENT} {}",
                quote_windows_command_line_argument(&folder.path)
            ));
            let label_wide = wide_string(&folder.label);
            let title = PROPVARIANT::from(folder.label.as_str());

            unsafe {
                shell_link
                    .SetPath(PCWSTR(executable_wide.as_ptr()))
                    .map_err(|error| format!("failed to set Jump List link target: {error}"))?;
                shell_link
                    .SetArguments(PCWSTR(arguments_wide.as_ptr()))
                    .map_err(|error| format!("failed to set Jump List folder argument: {error}"))?;
                shell_link
                    .SetDescription(PCWSTR(label_wide.as_ptr()))
                    .map_err(|error| format!("failed to set Jump List folder label: {error}"))?;
                shell_link
                    .SetIconLocation(PCWSTR(executable_wide.as_ptr()), 0)
                    .map_err(|error| format!("failed to set Jump List folder icon: {error}"))?;
                let property_store: IPropertyStore = shell_link.cast().map_err(|error| {
                    format!("failed to open Jump List folder properties: {error}")
                })?;
                property_store
                    .SetValue(&PKEY_Title, &title)
                    .map_err(|error| format!("failed to set Jump List folder title: {error}"))?;
                property_store.Commit().map_err(|error| {
                    format!("failed to commit Jump List folder properties: {error}")
                })?;
                let shell_link_unknown: windows::core::IUnknown = shell_link
                    .cast()
                    .map_err(|error| format!("failed to cast Jump List folder link: {error}"))?;
                collection
                    .AddObject(&shell_link_unknown)
                    .map_err(|error| format!("failed to add folder to Jump List: {error}"))?;
            }
            added_count += 1;
        }

        if added_count > 0 {
            let category_wide = wide_string(CATEGORY_NAME);
            unsafe {
                destination_list
                    .AppendCategory(PCWSTR(category_wide.as_ptr()), &collection)
                    .map_err(|error| {
                        format!("failed to append Recent Folders Jump List category: {error}")
                    })?;
            }
            transaction.commit()?;
        } else {
            // Commit first so Windows acknowledges any user-removed items, then remove the
            // custom Jump List entirely so no stale entries remain pinned.
            transaction.commit()?;
            delete_jump_list(&destination_list, &app_id)?;
        }

        Ok(removed_paths)
    }

    fn dedupe_and_filter_recent_folders(
        recent_folders: Vec<RecentFolder>,
        removed_keys: &HashSet<String>,
    ) -> Vec<RecentFolder> {
        dedupe_and_filter_recent_folders_with(recent_folders, removed_keys, |path| {
            Path::new(path).is_dir()
        })
    }

    fn dedupe_and_filter_recent_folders_with(
        recent_folders: Vec<RecentFolder>,
        removed_keys: &HashSet<String>,
        mut is_dir: impl FnMut(&str) -> bool,
    ) -> Vec<RecentFolder> {
        let mut seen = HashSet::new();
        recent_folders
            .into_iter()
            .filter(|folder| {
                let key = normalize_path(&folder.path);
                !removed_keys.contains(&key) && seen.insert(key) && is_dir(&folder.path)
            })
            .collect()
    }

    struct AbortOnDropGuard<F: FnOnce()> {
        on_abort: Option<F>,
    }

    impl<F: FnOnce()> AbortOnDropGuard<F> {
        fn new(on_abort: F) -> Self {
            Self { on_abort: Some(on_abort) }
        }

        fn disarm(&mut self) {
            self.on_abort = None;
        }
    }

    impl<F: FnOnce()> Drop for AbortOnDropGuard<F> {
        fn drop(&mut self) {
            if let Some(on_abort) = self.on_abort.take() {
                on_abort();
            }
        }
    }

    struct JumpListTransaction<'a> {
        list: &'a ICustomDestinationList,
        guard: AbortOnDropGuard<Box<dyn FnOnce() + 'a>>,
    }

    impl<'a> JumpListTransaction<'a> {
        fn new(list: &'a ICustomDestinationList) -> Self {
            let abort: Box<dyn FnOnce() + 'a> = Box::new(move || unsafe {
                let _ = list.AbortList();
            });
            Self { list, guard: AbortOnDropGuard::new(abort) }
        }

        fn commit(mut self) -> Result<(), String> {
            unsafe {
                self.list
                    .CommitList()
                    .map_err(|error| format!("failed to commit Windows Jump List: {error}"))?;
            }
            self.guard.disarm();
            Ok(())
        }
    }

    fn removed_folder_paths(removed_destinations: &IObjectArray) -> Result<Vec<String>, String> {
        let count = unsafe { removed_destinations.GetCount() }
            .map_err(|error| format!("failed to inspect removed Jump List items: {error}"))?;
        let mut paths = Vec::new();

        for index in 0..count {
            let removed_object: windows::core::IUnknown =
                unsafe { removed_destinations.GetAt(index) }
                    .map_err(|error| format!("failed to read removed Jump List item: {error}"))?;
            let shell_link: IShellLinkW = match removed_object.cast() {
                Ok(shell_link) => shell_link,
                Err(_) => continue,
            };
            let mut arguments = vec![0u16; 32_768];
            unsafe {
                shell_link
                    .GetArguments(&mut arguments)
                    .map_err(|error| format!("failed to read removed folder argument: {error}"))?;
            }
            if let Some(path) = parse_folder_argument(&wide_buffer_to_string(&arguments)) {
                paths.push(path);
            }
        }

        Ok(paths)
    }

    fn parse_folder_argument(arguments: &str) -> Option<String> {
        let prefix = format!("{FOLDER_ARGUMENT} ");
        let value = arguments.strip_prefix(&prefix)?.trim_start();
        let value = value.strip_prefix('"')?;
        let mut backslash_count = 0;

        for (index, character) in value.char_indices() {
            if character == '\\' {
                backslash_count += 1;
                continue;
            }

            if character == '"' && backslash_count % 2 == 0 {
                let quoted_path = &value[..index];
                let trailing_backslashes =
                    quoted_path.chars().rev().take_while(|character| *character == '\\').count();
                let prefix_length = quoted_path.len() - trailing_backslashes;
                let mut path = quoted_path[..prefix_length].to_string();
                path.extend(std::iter::repeat_n('\\', trailing_backslashes / 2));
                return (!path.is_empty()).then_some(path);
            }

            backslash_count = 0;
        }

        None
    }

    fn quote_windows_command_line_argument(value: &str) -> String {
        let mut quoted = String::with_capacity(value.len() + 2);
        let mut backslash_count = 0;
        quoted.push('"');

        for character in value.chars() {
            if character == '\\' {
                backslash_count += 1;
                continue;
            }

            if character == '"' {
                quoted.extend(std::iter::repeat_n('\\', backslash_count * 2 + 1));
                quoted.push('"');
            } else {
                quoted.extend(std::iter::repeat_n('\\', backslash_count));
                quoted.push(character);
            }
            backslash_count = 0;
        }

        quoted.extend(std::iter::repeat_n('\\', backslash_count * 2));
        quoted.push('"');
        quoted
    }

    fn normalize_path(path: &str) -> String {
        let normalized = path.replace('/', "\\");
        let trimmed = normalized.trim_end_matches('\\');
        let result = if (trimmed.len() == 2 && trimmed.ends_with(':'))
            || (trimmed.len() == 6 && trimmed.starts_with(r"\\?\") && trimmed.ends_with(':'))
        {
            format!("{trimmed}\\")
        } else if trimmed.is_empty() && !normalized.is_empty() {
            "\\".to_string()
        } else {
            trimmed.to_string()
        };
        result.to_lowercase()
    }

    fn wide_string<T: AsRef<OsStr>>(value: T) -> Vec<u16> {
        value.as_ref().encode_wide().chain(std::iter::once(0)).collect()
    }

    fn wide_buffer_to_string(buffer: &[u16]) -> String {
        let end = buffer.iter().position(|value| *value == 0).unwrap_or(buffer.len());
        String::from_utf16_lossy(&buffer[..end])
    }

    struct ComApartment;

    impl ComApartment {
        fn new() -> Result<Self, String> {
            let result = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            if result.is_ok() {
                Ok(Self)
            } else {
                Err(format!("failed to initialize COM for Jump List: {result}"))
            }
        }
    }

    impl Drop for ComApartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        use windows::Win32::System::Com::COINIT_MULTITHREADED;

        #[test]
        fn parses_folder_jump_list_argument() {
            assert_eq!(
                parse_folder_argument(r#"--folder "C:\Images\Summer""#),
                Some(r"C:\Images\Summer".to_string())
            );
        }

        #[test]
        fn quotes_drive_root_without_escaping_the_closing_quote() {
            let arguments = format!("--folder {}", quote_windows_command_line_argument(r#"C:\"#));

            assert_eq!(arguments, format!("--folder \"C:{}\"", r"\\"));
            assert_eq!(parse_folder_argument(&arguments), Some(r#"C:\"#.to_string()));
        }

        #[test]
        fn preserves_trailing_separators_when_quoting_and_parsing() {
            for path in [r#"C:\Images\"#, r#"C:\Images\\"#] {
                let arguments = format!("--folder {}", quote_windows_command_line_argument(path));
                assert_eq!(parse_folder_argument(&arguments), Some(path.to_string()));
            }
        }

        #[test]
        fn ignores_non_folder_jump_list_arguments() {
            assert_eq!(parse_folder_argument("--file photo.jpg"), None);
        }

        #[test]
        fn normalizes_windows_path_case_and_slashes() {
            assert_eq!(normalize_path("C:/Images"), normalize_path(r"c:\images"));
            assert_eq!(normalize_path(r"C:\Images\"), normalize_path("c:/images"));
            assert_eq!(normalize_path(r"C:\"), normalize_path("c:/"));
            assert_eq!(normalize_path(r"C:\\"), normalize_path(r"c:\"));
        }

        #[test]
        fn normalizes_and_deduplicates_unicode_case_variants() {
            assert_eq!(normalize_path(r"C:\Photos\Été"), normalize_path("c:/photos/été"));
            assert_eq!(normalize_path(r"C:\Bilder\Übung"), normalize_path(r"c:\bilder\übung"));
            assert_eq!(normalize_path(r"C:\Фото"), normalize_path(r"c:\фото"));

            let removed = HashSet::from([normalize_path(r"C:\Bilder\Übung")]);
            let folders = vec![
                RecentFolder {
                    path: r"C:\Photos\Été".to_string(),
                    label: "Été".to_string(),
                    opened_at: 3,
                },
                RecentFolder {
                    path: "c:/photos/été/".to_string(),
                    label: "été".to_string(),
                    opened_at: 2,
                },
                RecentFolder {
                    path: r"c:\bilder\übung".to_string(),
                    label: "übung".to_string(),
                    opened_at: 1,
                },
            ];

            let kept = dedupe_and_filter_recent_folders_with(folders, &removed, |_| true);
            assert_eq!(kept.len(), 1);
            assert_eq!(kept[0].path, r"C:\Photos\Été");
        }

        #[test]
        fn abort_on_drop_guard_aborts_on_error_and_skips_when_disarmed() {
            let aborted = Arc::new(AtomicBool::new(false));
            {
                let flag = Arc::clone(&aborted);
                let _guard = AbortOnDropGuard::new(move || flag.store(true, Ordering::SeqCst));
            }
            assert!(aborted.load(Ordering::SeqCst));

            let committed_aborted = Arc::new(AtomicBool::new(false));
            {
                let flag = Arc::clone(&committed_aborted);
                let mut guard = AbortOnDropGuard::new(move || flag.store(true, Ordering::SeqCst));
                guard.disarm();
            }
            assert!(!committed_aborted.load(Ordering::SeqCst));
        }

        #[test]
        fn sta_worker_succeeds_even_when_caller_thread_is_mta() {
            let handle = std::thread::spawn(|| {
                let mta_init = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
                let result = run_on_sta_thread(|| Ok(123usize));
                if mta_init.is_ok() {
                    unsafe { CoUninitialize() };
                }
                result
            });

            assert_eq!(handle.join().unwrap().unwrap(), 123);
        }
    }
}

#[cfg(windows)]
pub fn update_recent_folders_jump_list(
    recent_folders: Vec<RecentFolder>,
) -> Result<Vec<String>, String> {
    imp::update_recent_folders_jump_list(recent_folders)
}

#[cfg(windows)]
pub fn set_process_app_user_model_id() -> Result<(), String> {
    imp::set_process_app_user_model_id()
}

#[cfg(not(windows))]
pub fn update_recent_folders_jump_list(
    _recent_folders: Vec<RecentFolder>,
) -> Result<Vec<String>, String> {
    Ok(Vec::new())
}

#[cfg(not(windows))]
pub fn set_process_app_user_model_id() -> Result<(), String> {
    Ok(())
}
