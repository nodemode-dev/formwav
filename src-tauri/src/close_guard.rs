//! Issue #48: the main window's close (its close button, Alt F4, the window manager, the taskbar) asks the page first,
//! so unsaved changes are never dropped unasked. The page arms the guard once it can ask (`close_guard` "ready"); a
//! close request is then held and the page hears `fw-close-requested`, asks, and answers `close_guard` "close" to let
//! the window go. A page that never armed the guard (the engine's failure page, a page still loading) closes at once,
//! and a second request more than ASK_LIMIT after an unanswered one closes too, so a stuck page can never trap the window.
//! While its question is open or it saves, the page answers every further request with "ask", and the window stays.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, Runtime, Window, WindowEvent};

const ASK_LIMIT: Duration = Duration::from_secs(8);
const ASKING_LIMIT: Duration = Duration::from_secs(60);

#[derive(Default)]
pub struct CloseGuard {
    armed: Mutex<bool>,
    allowed: Mutex<bool>,
    asking: Mutex<bool>,
    asked: Mutex<Option<Instant>>,
}

impl CloseGuard {
    fn answered(&self, asking: bool) {
        *self.asking.lock().unwrap() = asking;
        *self.asked.lock().unwrap() = None;
    }
}

/// The page's side: "ready" arms the guard, "ask" brings the window forward for the question, "close" closes it now,
/// "off" disarms the guard.
#[tauri::command]
pub fn close_guard(window: tauri::WebviewWindow, action: String) -> Result<(), String> {
    let guard = window.state::<CloseGuard>();
    match action.as_str() {
        "ready" => {
            *guard.armed.lock().unwrap() = true;
            guard.answered(false);
        }
        "off" => *guard.armed.lock().unwrap() = false,
        "ask" => {
            guard.answered(true);
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        "close" => {
            *guard.allowed.lock().unwrap() = true;
            guard.answered(false);
            window.close().map_err(|e| e.to_string())?;
        }
        "stay" => guard.answered(false),
        _ => return Err(format!("close_guard: no action {action}")),
    }
    Ok(())
}

/// Quit in the macOS menu: closes the main window, the app's last one, so the page is asked as for any other close. A page
/// that cannot be asked yet ends the app at once.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn quit<R: Runtime>(app: &AppHandle<R>) {
    let armed = *app.state::<CloseGuard>().armed.lock().unwrap();
    match app.get_webview_window("main").filter(|_| armed) {
        Some(window) => {
            let _ = window.close();
        }
        None => app.exit(0),
    }
}

/// Gives a session file opened with the app to the page, which asks about unsaved changes before it opens it; false when
/// no page listens yet.
pub fn hand_over(app: &AppHandle, path: &str) -> bool {
    *app.state::<CloseGuard>().armed.lock().unwrap() && app.emit_to("main", "fw-open-file", path).is_ok()
}

/// Called for every window event: holds the main window's close while the page decides.
pub fn on_event(window: &Window, event: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = event else { return };
    if window.label() != "main" {
        return;
    }
    let guard = window.state::<CloseGuard>();
    if *guard.allowed.lock().unwrap() || !*guard.armed.lock().unwrap() {
        return;
    }
    let limit = if *guard.asking.lock().unwrap() { ASKING_LIMIT } else { ASK_LIMIT };
    let mut asked = guard.asked.lock().unwrap();
    if asked.is_some_and(|at| at.elapsed() > limit) {
        return;
    }
    api.prevent_close();
    if asked.is_none() {
        *asked = Some(Instant::now());
        let _ = window.emit_to("main", "fw-close-requested", ());
    }
}
