use crate::commands::{AppSettings, WindowBounds};
use crate::media_executor::{MediaExecutor, MediaRequest, Priority};
use std::collections::HashMap;
use std::ffi::OsString;
use std::path::PathBuf;
use tauri::{AppHandle, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewWindow};

const STARTUP_PREVIEW_MAX_DIMENSION: u32 = 2048;

#[derive(Debug, Clone, PartialEq)]
pub struct DisplayIdentity {
    pub name: Option<String>,
    pub position_x: i32,
    pub position_y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
}

impl DisplayIdentity {
    fn from_monitor(monitor: &Monitor) -> Self {
        let position = monitor.position();
        let size = monitor.size();
        Self {
            name: monitor.name().cloned(),
            position_x: position.x,
            position_y: position.y,
            width: size.width,
            height: size.height,
            scale_factor: monitor.scale_factor(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct WindowRestorePlan {
    pub bounds: WindowBounds,
    pub display_key: Option<String>,
}

struct WindowRestoreCandidate {
    bounds: WindowBounds,
    display_key: Option<String>,
}

fn sanitize_display_name(raw: &str) -> String {
    let mut sanitized = String::with_capacity(raw.len());
    let mut in_invalid_run = false;
    for ch in raw.chars() {
        let is_allowed = ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-');
        if is_allowed {
            sanitized.push(ch);
            in_invalid_run = false;
        } else if !in_invalid_run {
            sanitized.push('_');
            in_invalid_run = true;
        }
    }
    sanitized
}

pub fn display_key_from_monitor(monitor: &DisplayIdentity) -> String {
    let trimmed_name =
        monitor.name.as_deref().map(str::trim).filter(|name| !name.is_empty()).unwrap_or("display");

    format!(
        "{}|{},{}|{}x{}|scale-{}",
        sanitize_display_name(trimmed_name),
        monitor.position_x,
        monitor.position_y,
        monitor.width,
        monitor.height,
        monitor.scale_factor,
    )
}

fn window_bounds_from_legacy_settings(settings: &AppSettings) -> Option<WindowBounds> {
    let (Some(x), Some(y), Some(width), Some(height)) =
        (settings.window_x, settings.window_y, settings.window_width, settings.window_height)
    else {
        return None;
    };

    if x.is_finite() && y.is_finite() && width.is_finite() && height.is_finite() {
        Some(WindowBounds { x, y, width, height })
    } else {
        None
    }
}

fn displays_by_key(displays: &[DisplayIdentity]) -> HashMap<String, &DisplayIdentity> {
    let mut by_key = HashMap::with_capacity(displays.len());
    for display in displays {
        by_key.insert(display_key_from_monitor(display), display);
    }
    by_key
}

fn display_specific_restore_candidate(
    settings: &AppSettings,
    display_key: Option<&str>,
    display_by_key: &HashMap<String, &DisplayIdentity>,
) -> Option<WindowRestoreCandidate> {
    let key = display_key?;
    if !display_by_key.contains_key(key) {
        return None;
    }
    let bounds = settings.window_bounds_by_display.get(key)?.clone();
    Some(WindowRestoreCandidate { bounds, display_key: Some(key.to_string()) })
}

fn legacy_restore_candidate(
    settings: &AppSettings,
    startup_display_key: Option<&str>,
    display_by_key: &HashMap<String, &DisplayIdentity>,
) -> Option<WindowRestoreCandidate> {
    if !display_by_key.is_empty() && !settings.window_bounds_by_display.is_empty() {
        return None;
    }
    let bounds = window_bounds_from_legacy_settings(settings)?;
    Some(WindowRestoreCandidate { bounds, display_key: startup_display_key.map(str::to_string) })
}

fn first_window_restore_candidate(
    settings: &AppSettings,
    startup_display_key: Option<&str>,
    display_by_key: &HashMap<String, &DisplayIdentity>,
) -> Option<WindowRestoreCandidate> {
    let last_display_key =
        settings.last_window_display_key.as_deref().map(str::trim).filter(|key| !key.is_empty());

    display_specific_restore_candidate(settings, last_display_key, display_by_key)
        .or_else(|| {
            display_specific_restore_candidate(settings, startup_display_key, display_by_key)
        })
        .or_else(|| legacy_restore_candidate(settings, startup_display_key, display_by_key))
}

fn display_containing_window_center<'a>(
    bounds: &WindowBounds,
    displays: &'a [DisplayIdentity],
) -> Option<&'a DisplayIdentity> {
    let center_x = bounds.x + bounds.width / 2.0;
    let center_y = bounds.y + bounds.height / 2.0;

    displays.iter().find(|display| {
        let left = f64::from(display.position_x);
        let top = f64::from(display.position_y);
        let right = left + f64::from(display.width);
        let bottom = top + f64::from(display.height);
        center_x >= left && center_x < right && center_y >= top && center_y < bottom
    })
}

fn display_for_restore_candidate<'a>(
    candidate: &WindowRestoreCandidate,
    display_by_key: &HashMap<String, &'a DisplayIdentity>,
    displays: &'a [DisplayIdentity],
) -> Option<&'a DisplayIdentity> {
    if let Some(key) = candidate.display_key.as_deref() {
        if let Some(display) = display_by_key.get(key) {
            return Some(*display);
        }
    }

    display_containing_window_center(&candidate.bounds, displays).or_else(|| displays.first())
}

fn clamp_f64(value: f64, min: f64, max: f64) -> f64 {
    if max < min {
        min
    } else {
        value.clamp(min, max)
    }
}

pub fn clamp_window_bounds_to_display(
    bounds: &WindowBounds,
    display: &DisplayIdentity,
) -> WindowBounds {
    let display_left = f64::from(display.position_x);
    let display_top = f64::from(display.position_y);
    let display_width = f64::from(display.width.max(1));
    let display_height = f64::from(display.height.max(1));
    let width = bounds.width.round().max(1.0).min(display_width);
    let height = bounds.height.round().max(1.0).min(display_height);
    let max_x = display_left + display_width - width;
    let max_y = display_top + display_height - height;

    WindowBounds {
        x: clamp_f64(bounds.x.round(), display_left, max_x),
        y: clamp_f64(bounds.y.round(), display_top, max_y),
        width,
        height,
    }
}

fn round_window_bounds(bounds: &WindowBounds) -> WindowBounds {
    WindowBounds {
        x: bounds.x.round(),
        y: bounds.y.round(),
        width: bounds.width.round().max(1.0),
        height: bounds.height.round().max(1.0),
    }
}

pub fn window_restore_plan_for_displays(
    settings: &AppSettings,
    startup_display_key: Option<&str>,
    displays: &[DisplayIdentity],
) -> Option<WindowRestorePlan> {
    let display_by_key = displays_by_key(displays);
    let candidate = first_window_restore_candidate(settings, startup_display_key, &display_by_key)?;
    let display = display_for_restore_candidate(&candidate, &display_by_key, displays);
    let bounds = match display {
        Some(display) => clamp_window_bounds_to_display(&candidate.bounds, display),
        None => round_window_bounds(&candidate.bounds),
    };

    Some(WindowRestorePlan { bounds, display_key: candidate.display_key })
}

pub fn restore_main_window_bounds(window: &WebviewWindow, settings: &AppSettings) {
    if !settings.remember_window_bounds {
        return;
    }

    let current = window
        .current_monitor()
        .ok()
        .flatten()
        .map(|monitor| DisplayIdentity::from_monitor(&monitor));
    let available: Vec<DisplayIdentity> = window
        .available_monitors()
        .ok()
        .unwrap_or_default()
        .into_iter()
        .map(|monitor| DisplayIdentity::from_monitor(&monitor))
        .collect();

    let startup_display_key = current.as_ref().map(display_key_from_monitor);
    let Some(plan) =
        window_restore_plan_for_displays(settings, startup_display_key.as_deref(), &available)
    else {
        return;
    };

    let width = plan.bounds.width.round().max(1.0) as u32;
    let height = plan.bounds.height.round().max(1.0) as u32;
    let x = plan.bounds.x.round() as i32;
    let y = plan.bounds.y.round() as i32;

    // Move onto the target monitor before sizing so Windows multi-DPI
    // WM_DPICHANGED scaling does not distort the restored physical dimensions.
    let _ = window.set_position(PhysicalPosition::new(x, y));
    let _ = window.set_size(PhysicalSize::new(width, height));
}

pub fn extract_cli_startup_file_arg<I>(args: I) -> Option<PathBuf>
where
    I: IntoIterator<Item = OsString>,
{
    let mut arguments = args.into_iter();
    let first = arguments.next()?;
    if first == "--folder" || first == "-f" {
        return None;
    }
    if first.to_string_lossy().starts_with('-') {
        return None;
    }
    Some(PathBuf::from(first))
}

fn startup_prewarm_request() -> MediaRequest {
    // Align generation_token with the frontend's initial preview request
    // (mutation version 0 -> "0") so coalescing keys match in MediaExecutor.
    let mut request = MediaRequest::internal(Priority::CurrentPreview);
    request.generation_token = Some("0".to_string());
    request
}

fn resolve_cli_prewarm_image_path(candidate: &PathBuf) -> Option<PathBuf> {
    let canonical = dunce::canonicalize(candidate).ok()?;
    if !canonical.is_file() || !crate::commands::is_supported_image_path(&canonical) {
        return None;
    }
    Some(canonical)
}

pub fn spawn_cli_preview_prewarm(app: &AppHandle) {
    let Some(candidate) = extract_cli_startup_file_arg(std::env::args_os().skip(1)) else {
        return;
    };

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        // Perform canonicalization and file checks off the UI and Tokio worker threads.
        let Ok(Some(canonical)) = tauri::async_runtime::spawn_blocking(move || {
            resolve_cli_prewarm_image_path(&candidate)
        })
        .await
        else {
            return;
        };

        let file_path = canonical.to_string_lossy().into_owned();
        let executor = app_handle.state::<MediaExecutor>();
        let request = Some(startup_prewarm_request());
        let scoped_op = app_handle
            .try_state::<crate::authority::Authority>()
            .and_then(|authority| authority.current_session_operation_for_path(&canonical));

        let future = crate::commands::get_preview_image(
            app_handle.clone(),
            executor,
            request,
            file_path,
            STARTUP_PREVIEW_MAX_DIMENSION,
            None,
        );
        if let Some(op) = scoped_op {
            let _ = crate::authority::scope(op, future).await;
        } else {
            let _ = future.await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn primary_display() -> DisplayIdentity {
        DisplayIdentity {
            name: Some(r"\\.\DISPLAY1".to_string()),
            position_x: 0,
            position_y: 0,
            width: 1920,
            height: 1080,
            scale_factor: 1.0,
        }
    }

    fn secondary_display() -> DisplayIdentity {
        DisplayIdentity {
            name: Some(r"\\.\DISPLAY2".to_string()),
            position_x: 1920,
            position_y: 0,
            width: 2560,
            height: 1440,
            scale_factor: 1.25,
        }
    }

    #[test]
    fn display_key_matches_frontend_format() {
        assert_eq!(
            display_key_from_monitor(&primary_display()),
            "_._DISPLAY1|0,0|1920x1080|scale-1"
        );
        assert_eq!(
            display_key_from_monitor(&secondary_display()),
            "_._DISPLAY2|1920,0|2560x1440|scale-1.25"
        );

        let unnamed = DisplayIdentity { name: Some("   ".to_string()), ..primary_display() };
        assert_eq!(display_key_from_monitor(&unnamed), "display|0,0|1920x1080|scale-1");
    }

    #[test]
    fn restores_display_specific_bounds_preferring_last_display_key() {
        let primary = primary_display();
        let secondary = secondary_display();
        let primary_key = display_key_from_monitor(&primary);
        let secondary_key = display_key_from_monitor(&secondary);

        let mut settings = AppSettings {
            last_window_display_key: Some(secondary_key.clone()),
            ..AppSettings::default()
        };
        settings.window_bounds_by_display.insert(
            primary_key.clone(),
            WindowBounds { x: 100.0, y: 120.0, width: 1200.0, height: 800.0 },
        );
        settings.window_bounds_by_display.insert(
            secondary_key.clone(),
            WindowBounds { x: 2050.0, y: 80.0, width: 1600.0, height: 1000.0 },
        );

        let plan =
            window_restore_plan_for_displays(&settings, Some(&primary_key), &[primary, secondary])
                .expect("should produce a restore plan");

        assert_eq!(plan.display_key.as_deref(), Some(secondary_key.as_str()));
        assert_eq!(plan.bounds, WindowBounds { x: 2050.0, y: 80.0, width: 1600.0, height: 1000.0 });
    }

    #[test]
    fn falls_back_to_startup_display_when_last_display_is_disconnected() {
        let primary = primary_display();
        let secondary = secondary_display();
        let primary_key = display_key_from_monitor(&primary);
        let secondary_key = display_key_from_monitor(&secondary);

        let mut settings = AppSettings {
            last_window_display_key: Some(secondary_key.clone()),
            ..AppSettings::default()
        };
        settings.window_bounds_by_display.insert(
            primary_key.clone(),
            WindowBounds { x: 140.0, y: 90.0, width: 1280.0, height: 720.0 },
        );
        settings.window_bounds_by_display.insert(
            secondary_key,
            WindowBounds { x: 2000.0, y: 100.0, width: 1600.0, height: 900.0 },
        );

        let plan = window_restore_plan_for_displays(&settings, Some(&primary_key), &[primary])
            .expect("should fall back to connected startup display");

        assert_eq!(plan.display_key.as_deref(), Some(primary_key.as_str()));
        assert_eq!(plan.bounds, WindowBounds { x: 140.0, y: 90.0, width: 1280.0, height: 720.0 });
    }

    #[test]
    fn returns_none_when_only_disconnected_display_specific_bounds_exist() {
        let primary = primary_display();
        let secondary = secondary_display();
        let primary_key = display_key_from_monitor(&primary);
        let secondary_key = display_key_from_monitor(&secondary);

        let mut settings = AppSettings {
            window_x: Some(2100.0),
            window_y: Some(100.0),
            window_width: Some(1280.0),
            window_height: Some(720.0),
            ..AppSettings::default()
        };
        settings.last_window_display_key = Some(secondary_key.clone());
        settings.window_bounds_by_display.insert(
            secondary_key,
            WindowBounds { x: 2100.0, y: 100.0, width: 1280.0, height: 720.0 },
        );

        assert!(
            window_restore_plan_for_displays(&settings, Some(&primary_key), &[primary]).is_none()
        );
    }

    #[test]
    fn restores_legacy_bounds_and_clamps_offscreen_coordinates_onto_live_display() {
        let primary = primary_display();
        let primary_key = display_key_from_monitor(&primary);

        let settings = AppSettings {
            window_x: Some(-500.0),
            window_y: Some(900.0),
            window_width: Some(2400.0),
            window_height: Some(600.0),
            ..AppSettings::default()
        };

        let plan = window_restore_plan_for_displays(&settings, Some(&primary_key), &[primary])
            .expect("legacy bounds should restore");

        assert_eq!(plan.bounds, WindowBounds { x: 0.0, y: 480.0, width: 1920.0, height: 600.0 });
    }

    #[test]
    fn clamp_window_bounds_keeps_window_within_display_edges() {
        let display = secondary_display();
        let clamped = clamp_window_bounds_to_display(
            &WindowBounds { x: 4400.0, y: -120.0, width: 1000.0, height: 2000.0 },
            &display,
        );

        assert_eq!(clamped, WindowBounds { x: 3480.0, y: 0.0, width: 1000.0, height: 1440.0 });
    }

    #[test]
    fn cli_startup_file_arg_extracts_direct_file_and_skips_flags() {
        assert_eq!(extract_cli_startup_file_arg(Vec::<OsString>::new()), None);
        assert_eq!(
            extract_cli_startup_file_arg(vec![
                OsString::from("--folder"),
                OsString::from("C:/Img")
            ]),
            None
        );
        assert_eq!(
            extract_cli_startup_file_arg(vec![OsString::from("-f"), OsString::from("C:/Img")]),
            None
        );
        assert_eq!(extract_cli_startup_file_arg(vec![OsString::from("--version")]), None);
        assert_eq!(
            extract_cli_startup_file_arg(vec![OsString::from(r"C:\Photos\hero.jpg")]),
            Some(PathBuf::from(r"C:\Photos\hero.jpg"))
        );
    }

    #[test]
    fn startup_prewarm_request_aligns_priority_and_initial_generation_token() {
        let request = startup_prewarm_request();
        assert_eq!(request.priority, Priority::CurrentPreview);
        assert_eq!(request.generation_token.as_deref(), Some("0"));
        assert!(!request.request_id.is_empty());
    }

    #[test]
    fn resolve_cli_prewarm_image_path_accepts_supported_images_and_rejects_others() {
        let dir = tempfile::tempdir().unwrap();
        let canonical_dir = dunce::canonicalize(dir.path()).unwrap();
        let photo = canonical_dir.join("hero.png");
        let notes = canonical_dir.join("notes.txt");
        std::fs::write(&photo, b"png").unwrap();
        std::fs::write(&notes, b"txt").unwrap();

        assert_eq!(resolve_cli_prewarm_image_path(&photo), Some(photo));
        assert_eq!(resolve_cli_prewarm_image_path(&notes), None);
        assert_eq!(resolve_cli_prewarm_image_path(&canonical_dir), None);
        assert_eq!(resolve_cli_prewarm_image_path(&canonical_dir.join("missing.jpg")), None);
    }
}
