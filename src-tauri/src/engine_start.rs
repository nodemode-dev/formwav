use std::collections::VecDeque;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

pub const APP: &str = "FormWav";
pub const SHELL_ENV: &str = "FORMWAV_SHELL_PID";
pub const FORTRAN_STDIN: Option<(&str, &str)> = if cfg!(windows) { Some(("GFORTRAN_STDIN_UNIT", "-1")) } else { None };
pub const ADDRESS_WAIT: Duration = Duration::from_secs(90);
pub const KEY_WAIT: Duration = Duration::from_secs(10);
pub const EXIT_WAIT: Duration = Duration::from_secs(1);
pub const BUSY_CODE: i32 = 2;
const DATA_NAME: &str = "ai.nodemode.formwav";
const DATA_ENV: &str = "FORMWAV_DATA_DIR";
const LOG_NAME: &str = "formwav-engine.log";
const KEY_MARK: &str = "window-key";
const TAIL_LINES: usize = 12;
const LINE_CHARS: usize = 300;
const LOG_READ_MAX: u64 = 65_536;

static LOG_MARK: OnceLock<u64> = OnceLock::new();

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Wait {
    Address,
    Key,
}

impl Wait {
    pub fn limit(self) -> Duration {
        match self {
            Wait::Address => ADDRESS_WAIT,
            Wait::Key => KEY_WAIT,
        }
    }

    pub fn what(self) -> &'static str {
        match self {
            Wait::Address => "its engine to say which address it serves on",
            Wait::Key => "its engine to hand over the key for the window",
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Failure {
    Missing,
    NotStarted(String),
    Stopped(Option<i32>),
    TimedOut(Wait),
    Window,
}

#[derive(Default)]
pub struct Tail(VecDeque<String>);

impl Tail {
    pub fn push(&mut self, line: &str) {
        if line.contains(KEY_MARK) {
            return;
        }
        let clean: String = line.chars().filter(|c| !c.is_control()).take(LINE_CHARS).collect();
        if clean.trim().is_empty() {
            return;
        }
        if self.0.len() == TAIL_LINES {
            self.0.pop_front();
        }
        self.0.push_back(clean);
    }

    pub fn lines(&self) -> Vec<String> {
        self.0.iter().cloned().collect()
    }
}

pub fn sentence(failure: &Failure) -> String {
    match failure {
        Failure::Missing => format!("{APP} could not start: its engine program is missing from the install. Installing {APP} again puts it back."),
        Failure::NotStarted(reason) => format!("{APP} could not start its engine: {reason}"),
        Failure::Stopped(Some(BUSY_CODE)) => format!("{APP} could not start: another copy of its engine holds its data folder."),
        Failure::Stopped(Some(code)) => format!("{APP} could not start: its engine stopped with code {code} before the window could open."),
        Failure::Stopped(None) => format!("{APP} could not start: its engine stopped before the window could open."),
        Failure::TimedOut(wait) => format!("{APP} could not start: it waited {} seconds for {} and that did not happen.", wait.limit().as_secs(), wait.what()),
        Failure::Window => format!("{APP} could not open its window."),
    }
}

pub fn message(failure: &Failure, tail: &[String], logged: Option<&[String]>, log: Option<&Path>) -> String {
    let mut text = sentence(failure);
    if !tail.is_empty() {
        text.push_str("\n\nThe engine's last lines:\n");
        text.push_str(&tail.join("\n"));
    } else if matches!(failure, Failure::Stopped(_) | Failure::TimedOut(_)) {
        match logged {
            Some(lines) if !lines.is_empty() => {
                text.push_str("\n\nThe engine started, then wrote nothing more to the app. The last lines of its log from this start:\n");
                text.push_str(&lines.join("\n"));
            }
            Some(_) if matches!(failure, Failure::TimedOut(_)) => text.push_str(
                "\n\nThe engine never started running: it wrote nothing, not even the first line of its log. Security software that checks or holds a program as it starts can do this; allowing FormWav's folder there, or starting FormWav again once the check has finished, may let it start.",
            ),
            _ => text.push_str("\n\nThe engine wrote nothing before that."),
        }
    }
    if let Some(path) = log {
        text.push_str("\n\nThe engine's log: ");
        text.push_str(&path.to_string_lossy());
    }
    text
}

pub fn data_folder(os: &str, var: &dyn Fn(&str) -> Option<String>, home: Option<&Path>) -> Option<PathBuf> {
    if let Some(raw) = var(DATA_ENV).filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(raw));
    }
    let home = home?;
    let base = match os {
        "macos" => home.join("Library").join("Application Support"),
        "windows" => var("APPDATA").map(PathBuf::from).unwrap_or_else(|| home.to_path_buf()),
        _ => var("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".local").join("share")),
    };
    Some(base.join(DATA_NAME))
}

pub fn log_path(os: &str, var: &dyn Fn(&str) -> Option<String>, home: Option<&Path>) -> Option<PathBuf> {
    data_folder(os, var, home).map(|folder| folder.join("Logs").join(LOG_NAME))
}

/// Linux: whether the person chose the desktop's own titlebar in Preferences (the engine keeps it in its settings.json
/// as desktopTitlebar); read when the main window is made, so a change shows at the next start.
pub fn desktop_titlebar() -> bool {
    let var = |name: &str| std::env::var(name).ok();
    data_folder(std::env::consts::OS, &var, std::env::home_dir().as_deref())
        .and_then(|folder| std::fs::read_to_string(folder.join("settings.json")).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| value.get("desktopTitlebar").and_then(|on| on.as_bool()))
        .unwrap_or(false)
}

pub fn engine_log() -> Option<PathBuf> {
    let var = |name: &str| std::env::var(name).ok();
    log_path(std::env::consts::OS, &var, std::env::home_dir().as_deref())
}

pub fn log_length(path: Option<&Path>) -> u64 {
    path.and_then(|p| std::fs::metadata(p).ok()).map(|m| m.len()).unwrap_or(0)
}

pub fn lines_since(path: &Path, mark: u64) -> Vec<String> {
    let Ok(mut file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let length = file.metadata().map(|m| m.len()).unwrap_or(0);
    let from = if length < mark { 0 } else { mark };
    let from = from.max(length.saturating_sub(LOG_READ_MAX));
    if file.seek(SeekFrom::Start(from)).is_err() {
        return Vec::new();
    }
    let mut bytes = Vec::new();
    if file.take(LOG_READ_MAX).read_to_end(&mut bytes).is_err() {
        return Vec::new();
    }
    let mut tail = Tail::default();
    for line in String::from_utf8_lossy(&bytes).lines() {
        tail.push(line);
    }
    tail.lines()
}

pub fn mark_log() {
    let _ = LOG_MARK.set(log_length(engine_log().as_deref()));
}

pub fn logged_this_start() -> Option<Vec<String>> {
    let mark = *LOG_MARK.get()?;
    Some(engine_log().map(|path| lines_since(&path, mark)).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn only(name: &'static str, value: &'static str) -> impl Fn(&str) -> Option<String> {
        move |asked| (asked == name).then(|| value.to_string())
    }

    #[test]
    fn the_tail_keeps_the_last_lines_and_never_the_window_key() {
        let mut tail = Tail::default();
        for n in 0..15 {
            tail.push(&format!("line {n}"));
        }
        tail.push("formwav-window-key: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
        tail.push("   ");
        tail.push(&"x".repeat(1000));
        let lines = tail.lines();
        assert_eq!(lines.len(), TAIL_LINES);
        assert_eq!(lines[0], "line 4");
        assert_eq!(lines[TAIL_LINES - 1].len(), LINE_CHARS);
        assert!(lines.iter().all(|line| !line.contains("window-key")));
    }

    #[test]
    fn every_failure_has_its_sentence_the_last_lines_and_the_log() {
        let log = Path::new("/data/Logs/formwav-engine.log");
        let said = vec!["formwav is already running on /data (engine process 7).".to_string()];
        let busy = message(&Failure::Stopped(Some(BUSY_CODE)), &said, None, Some(log));
        assert!(busy.starts_with("FormWav could not start: another copy of its engine holds its data folder."));
        assert!(busy.contains("The engine's last lines:\nformwav is already running on /data (engine process 7)."));
        assert!(busy.ends_with("The engine's log: /data/Logs/formwav-engine.log"));
        assert!(message(&Failure::Stopped(Some(3)), &[], None, Some(log)).contains("stopped with code 3"));
        assert!(message(&Failure::Stopped(None), &[], None, None).ends_with("The engine wrote nothing before that."));
        assert!(message(&Failure::Missing, &[], None, None).ends_with("puts it back."));
        assert!(sentence(&Failure::NotStarted("Access is denied.".to_string())).ends_with("its engine: Access is denied."));
        assert_eq!(sentence(&Failure::Window), "FormWav could not open its window.");
    }

    #[test]
    fn a_wait_that_runs_out_says_how_long_and_for_what() {
        assert!(sentence(&Failure::TimedOut(Wait::Address)).contains("waited 90 seconds for its engine to say which address it serves on"));
        assert!(sentence(&Failure::TimedOut(Wait::Key)).contains("waited 10 seconds for its engine to hand over the key for the window"));
    }

    #[test]
    fn the_log_is_where_the_engine_writes_it() {
        let home = Path::new("/home/u");
        let none = |_: &str| None;
        let end = Path::new("ai.nodemode.formwav").join("Logs").join("formwav-engine.log");
        let tail = Path::new("Logs").join("formwav-engine.log");
        assert_eq!(log_path("linux", &none, Some(home)), Some(home.join(".local").join("share").join(&end)));
        assert_eq!(log_path("linux", &only("XDG_DATA_HOME", "/x/share"), Some(home)), Some(Path::new("/x/share").join(&end)));
        assert_eq!(log_path("macos", &none, Some(home)), Some(home.join("Library").join("Application Support").join(&end)));
        assert_eq!(log_path("windows", &only("APPDATA", "/roaming"), Some(home)), Some(Path::new("/roaming").join(&end)));
        assert_eq!(log_path("windows", &none, Some(home)), Some(home.join(&end)));
        assert_eq!(log_path("windows", &only("FORMWAV_DATA_DIR", "/d/x"), None), Some(Path::new("/d/x").join(&tail)));
        assert_eq!(log_path("linux", &only("FORMWAV_DATA_DIR", ""), Some(home)), Some(home.join(".local").join("share").join(&end)));
        assert_eq!(log_path("linux", &none, None), None);
    }
}
