//! Issue #48: the main window's close (its close button, Alt F4, the window manager, the taskbar) asks the page first,
//! so unsaved changes are never dropped unasked. The page arms the guard once it can ask (`close_guard` "ready"); a
//! close request is then held and the page hears `fw-close-requested`, asks, and answers `close_guard` "close" to let
//! the window go. A page that never armed the guard (the engine's failure page, a page still loading) closes at once,
//! and a second request more than ASK_LIMIT after an unanswered one closes too, so a stuck page can never trap the window.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Emitter, Manager, Window, WindowEvent};

const ASK_LIMIT: Duration = Duration::from_secs(8);

#[derive(Default)]
pub struct CloseGuard {
    armed: Mutex<bool>,
    allowed: Mutex<bool>,
    asked: Mutex<Option<Instant>>,
}

/// The page's side: "ready" arms the guard, "close" closes the window now, "off" disarms it.
#[tauri::command]
pub fn close_guard(window: tauri::WebviewWindow, action: String) -> Result<(), String> {
    let guard = window.state::<CloseGuard>();
    match action.as_str() {
        "ready" => *guard.armed.lock().unwrap() = true,
        "off" => *guard.armed.lock().unwrap() = false,
        "close" => {
            *guard.allowed.lock().unwrap() = true;
            *guard.asked.lock().unwrap() = None;
            window.close().map_err(|e| e.to_string())?;
        }
        "stay" => *guard.asked.lock().unwrap() = None,
        _ => return Err(format!("close_guard: no action {action}")),
    }
    Ok(())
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
    let mut asked = guard.asked.lock().unwrap();
    if asked.is_some_and(|at| at.elapsed() > ASK_LIMIT) {
        return;
    }
    api.prevent_close();
    if asked.is_none() {
        *asked = Some(Instant::now());
        let _ = window.emit_to("main", "fw-close-requested", ());
    }
}
