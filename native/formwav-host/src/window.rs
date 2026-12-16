//! v2.39.0, issue #34: a plain top-level window of this system's own kind for a plug-in's editor to sit in: an X11
//! window (Linux and the BSDs), a Cocoa NSWindow (macOS) or a Win32 window (Windows), each made with the system's
//! own calls, declared here rather than through a crate. `pump` handles the window's events and says whether the
//! person has closed it. `StdinWatch` reads the app's `close` line (or the end of input) on a thread of its own, so
//! every system's loop can ask without blocking.

use std::ffi::c_void;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;

/// What the app said on standard input: 0 nothing yet, 1 `close`, 2 input closed.
pub struct StdinWatch(Arc<AtomicU8>);

impl StdinWatch {
    pub fn start() -> StdinWatch {
        let flag = Arc::new(AtomicU8::new(0));
        let mine = flag.clone();
        let _ = std::thread::Builder::new().name("fwhost-stdin".into()).spawn(move || {
            use std::io::BufRead;
            let stdin = std::io::stdin();
            for line in stdin.lock().lines() {
                match line {
                    Ok(l) if l.trim() == "close" => {
                        mine.store(1, Ordering::SeqCst);
                        return;
                    }
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
            mine.store(2, Ordering::SeqCst);
        });
        StdinWatch(flag)
    }

    /// Why to stop, if the app has said so.
    pub fn ended(&self) -> Option<&'static str> {
        match self.0.load(Ordering::SeqCst) {
            1 => Some("closed from the app"),
            2 => Some("input closed"),
            _ => None,
        }
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod imp {
    use super::*;
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{AtomEnum, ConnectionExt as _, CreateWindowAux, EventMask, PropMode, WindowClass};
    use x11rb::protocol::Event as XEvent;
    use x11rb::wrapper::ConnectionExt as _;

    /// The size of the largest window an editor shows inside `win`: what it draws at, whatever size it answered.
    pub fn drawn_in(conn: &impl Connection, win: u32) -> Option<(u32, u32)> {
        let tree = conn.query_tree(win).ok()?.reply().ok()?;
        tree.children
            .iter()
            .filter(|&&c| conn.get_window_attributes(c).ok().and_then(|a| a.reply().ok()).is_some_and(|a| a.map_state == x11rb::protocol::xproto::MapState::VIEWABLE))
            .filter_map(|&c| conn.get_geometry(c).ok()?.reply().ok())
            .filter(|g| g.width > 1 && g.height > 1)
            .max_by_key(|g| g.width as u32 * g.height as u32)
            .map(|g| (g.width as u32, g.height as u32))
    }

    pub struct Window {
        conn: x11rb::rust_connection::RustConnection,
        win: u32,
        delete: u32,
        size: (u32, u32),
        moved: Option<(u32, u32)>,
        free: bool,
    }

    impl Window {
        pub fn open(title: &str, width: u32, height: u32) -> Result<Window, String> {
            let (conn, screen_num) = x11rb::connect(None).map_err(|e| format!("no X display: {e}"))?;
            let screen = &conn.setup().roots[screen_num];
            let win = conn.generate_id().map_err(|e| e.to_string())?;
            conn.create_window(x11rb::COPY_DEPTH_FROM_PARENT, win, screen.root, 40, 40, width.max(1) as u16, height.max(1) as u16, 0, WindowClass::INPUT_OUTPUT, 0, &CreateWindowAux::new().background_pixel(screen.black_pixel).event_mask(EventMask::STRUCTURE_NOTIFY))
                .map_err(|e| e.to_string())?;
            conn.change_property8(PropMode::REPLACE, win, AtomEnum::WM_NAME, AtomEnum::STRING, title.as_bytes()).map_err(|e| e.to_string())?;
            let protocols = conn.intern_atom(false, b"WM_PROTOCOLS").map_err(|e| e.to_string())?.reply().map_err(|e| e.to_string())?.atom;
            let delete = conn.intern_atom(false, b"WM_DELETE_WINDOW").map_err(|e| e.to_string())?.reply().map_err(|e| e.to_string())?.atom;
            conn.change_property32(PropMode::REPLACE, win, protocols, AtomEnum::ATOM, &[delete]).map_err(|e| e.to_string())?;
            conn.map_window(win).map_err(|e| e.to_string())?;
            conn.flush().map_err(|e| e.to_string())?;
            Ok(Window { conn, win, delete, size: (width.max(1), height.max(1)), moved: None, free: true })
        }

        /// The X11 window id, as a VST3 view (X11EmbedWindowID) and a CLAP editor take it.
        pub fn handle(&self) -> *mut c_void {
            self.win as usize as *mut c_void
        }

        /// Gives the window this size, and lets the person resize it only when the editor can follow.
        pub fn resize(&mut self, width: u32, height: u32, resizable: bool) {
            let (w, h) = (width.max(1), height.max(1));
            let _ = self.conn.configure_window(self.win, &x11rb::protocol::xproto::ConfigureWindowAux::new().width(w).height(h));
            let mut hints = x11rb::properties::WmSizeHints::new();
            hints.size = Some((x11rb::properties::WmSizeHintsSpecification::ProgramSpecified, w as i32, h as i32));
            hints.min_size = Some(if resizable { (64, 64) } else { (w as i32, h as i32) });
            if !resizable {
                hints.max_size = Some((w as i32, h as i32));
            }
            let _ = hints.set_normal_hints(&self.conn, self.win);
            let _ = self.conn.flush();
            self.size = (w, h);
            self.free = resizable;
        }

        /// Whether the person may resize the window (as last set by resize).
        pub fn resizable(&self) -> bool {
            self.free
        }

        /// A size the person gave the window since the last call, if it differs from the one it had.
        pub fn resized(&mut self) -> Option<(u32, u32)> {
            self.moved.take()
        }

        /// The size the editor gave its own window inside this one (the largest it shows there), if it has one.
        pub fn drawn(&self) -> Option<(u32, u32)> {
            drawn_in(&self.conn, self.win)
        }

        /// The size the window has now.
        pub fn size(&self) -> (u32, u32) {
            self.size
        }

        /// The window's events; false once the person has closed it.
        pub fn pump(&mut self) -> bool {
            let open = self.events();
            std::thread::sleep(std::time::Duration::from_millis(5));
            open
        }

        /// v2.48.0: the window's events without the pause after them, for a live helper turning the editor between
        /// audio blocks; false once the person has closed it.
        pub fn events(&mut self) -> bool {
            while let Ok(Some(event)) = self.conn.poll_for_event() {
                match event {
                    XEvent::ClientMessage(m) if m.data.as_data32()[0] == self.delete => return false,
                    XEvent::DestroyNotify(d) if d.window == self.win => return false,
                    XEvent::ConfigureNotify(c) if c.window == self.win && (c.width as u32, c.height as u32) != self.size => {
                        self.size = (c.width as u32, c.height as u32);
                        self.moved = Some(self.size);
                    }
                    _ => {}
                }
            }
            true
        }
    }

    impl Drop for Window {
        fn drop(&mut self) {
            let _ = self.conn.destroy_window(self.win);
            let _ = self.conn.flush();
        }
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use std::ffi::{c_char, CString};

    type Id = *mut c_void;
    type Sel = *mut c_void;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct NSRect {
        x: f64,
        y: f64,
        w: f64,
        h: f64,
    }

    #[link(name = "AppKit", kind = "framework")]
    extern "C" {}
    #[link(name = "objc")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> Id;
        fn sel_registerName(name: *const c_char) -> Sel;
        fn objc_msgSend();
        fn objc_autoreleasePoolPush() -> *mut c_void;
        fn objc_autoreleasePoolPop(pool: *mut c_void);
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFRunLoopDefaultMode: *const c_void;
        fn CFRunLoopRunInMode(mode: *const c_void, seconds: f64, return_after_source: u8) -> i32;
    }

    unsafe fn class(name: &str) -> Id {
        let c = CString::new(name).unwrap_or_default();
        objc_getClass(c.as_ptr())
    }

    unsafe fn sel(name: &str) -> Sel {
        let c = CString::new(name).unwrap_or_default();
        sel_registerName(c.as_ptr())
    }

    // objc_msgSend cast to each shape it is called with
    unsafe fn send0(obj: Id, s: &str) -> Id {
        let f: unsafe extern "C" fn(Id, Sel) -> Id = std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        f(obj, sel(s))
    }
    unsafe fn send1(obj: Id, s: &str, a: Id) -> Id {
        let f: unsafe extern "C" fn(Id, Sel, Id) -> Id = std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        f(obj, sel(s), a)
    }
    unsafe fn send_bool(obj: Id, s: &str, a: bool) -> Id {
        let f: unsafe extern "C" fn(Id, Sel, bool) -> Id = std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        f(obj, sel(s), a)
    }
    unsafe fn send_int(obj: Id, s: &str, a: i64) -> Id {
        let f: unsafe extern "C" fn(Id, Sel, i64) -> Id = std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        f(obj, sel(s), a)
    }
    unsafe fn ask_bool(obj: Id, s: &str) -> bool {
        let f: unsafe extern "C" fn(Id, Sel) -> bool = std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        f(obj, sel(s))
    }

    unsafe fn ns_string(text: &str) -> Id {
        let c = CString::new(text.replace('\0', "")).unwrap_or_default();
        let f: unsafe extern "C" fn(Id, Sel, *const c_char) -> Id = std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        f(class("NSString"), sel("stringWithUTF8String:"), c.as_ptr())
    }

    pub struct Window {
        app: Id,
        window: Id,
    }

    impl Window {
        pub fn open(title: &str, width: u32, height: u32) -> Result<Window, String> {
            unsafe {
                let pool = objc_autoreleasePoolPush();
                let app = send0(class("NSApplication"), "sharedApplication");
                if app.is_null() {
                    objc_autoreleasePoolPop(pool);
                    return Err("no NSApplication".into());
                }
                send_int(app, "setActivationPolicy:", 0);
                send0(app, "finishLaunching");
                let alloc = send0(class("NSWindow"), "alloc");
                let rect = NSRect { x: 0.0, y: 0.0, w: width.max(1) as f64, h: height.max(1) as f64 };
                // titled (1), closable (2), miniaturizable (4); buffered backing (2)
                let init: unsafe extern "C" fn(Id, Sel, NSRect, u64, u64, bool) -> Id = std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
                let window = init(alloc, sel("initWithContentRect:styleMask:backing:defer:"), rect, 1 | 2 | 4, 2, false);
                if window.is_null() {
                    objc_autoreleasePoolPop(pool);
                    return Err("the window would not be made".into());
                }
                send_bool(window, "setReleasedWhenClosed:", false);
                send1(window, "setTitle:", ns_string(title));
                send0(window, "center");
                send1(window, "makeKeyAndOrderFront:", std::ptr::null_mut());
                send_bool(app, "activateIgnoringOtherApps:", true);
                objc_autoreleasePoolPop(pool);
                Ok(Window { app, window })
            }
        }

        /// The window's content view (an NSView), as a VST3 view (NSView) and a CLAP editor (cocoa) take it.
        pub fn handle(&self) -> *mut c_void {
            unsafe { send0(self.window, "contentView") }
        }

        /// The application's events and the run loop's sources (a plug-in's timers); false once the window is closed.
        pub fn pump(&mut self) -> bool {
            self.run(0.005)
        }

        /// v2.48.0: the same without waiting on the run loop, for a live helper turning the editor between blocks.
        pub fn events(&mut self) -> bool {
            self.run(0.0)
        }

        fn run(&mut self, wait: f64) -> bool {
            unsafe {
                let pool = objc_autoreleasePoolPush();
                let until = send0(class("NSDate"), "distantPast");
                let next: unsafe extern "C" fn(Id, Sel, u64, Id, *const c_void, bool) -> Id = std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
                loop {
                    let event = next(self.app, sel("nextEventMatchingMask:untilDate:inMode:dequeue:"), u64::MAX, until, kCFRunLoopDefaultMode, true);
                    if event.is_null() {
                        break;
                    }
                    send1(self.app, "sendEvent:", event);
                }
                send0(self.app, "updateWindows");
                CFRunLoopRunInMode(kCFRunLoopDefaultMode, wait, 0);
                let open = ask_bool(self.window, "isVisible") || ask_bool(self.window, "isMiniaturized");
                objc_autoreleasePoolPop(pool);
                open
            }
        }
    }

    impl Drop for Window {
        fn drop(&mut self) {
            unsafe {
                send0(self.window, "close");
                send0(self.window, "release");
            }
        }
    }
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::sync::atomic::AtomicBool;

    type Hwnd = *mut c_void;

    #[repr(C)]
    struct WndClassExW {
        size: u32,
        style: u32,
        proc_: unsafe extern "system" fn(Hwnd, u32, usize, isize) -> isize,
        cls_extra: i32,
        wnd_extra: i32,
        instance: *mut c_void,
        icon: *mut c_void,
        cursor: *mut c_void,
        background: *mut c_void,
        menu_name: *const u16,
        class_name: *const u16,
        icon_small: *mut c_void,
    }

    #[repr(C)]
    struct Msg {
        hwnd: Hwnd,
        message: u32,
        wparam: usize,
        lparam: isize,
        time: u32,
        pt: [i32; 2],
        private: u32,
    }

    #[repr(C)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn RegisterClassExW(class: *const WndClassExW) -> u16;
        fn CreateWindowExW(ex: u32, class: *const u16, title: *const u16, style: u32, x: i32, y: i32, w: i32, h: i32, parent: Hwnd, menu: *mut c_void, instance: *mut c_void, param: *mut c_void) -> Hwnd;
        fn DefWindowProcW(hwnd: Hwnd, msg: u32, w: usize, l: isize) -> isize;
        fn ShowWindow(hwnd: Hwnd, cmd: i32) -> i32;
        fn PeekMessageW(msg: *mut Msg, hwnd: Hwnd, min: u32, max: u32, remove: u32) -> i32;
        fn TranslateMessage(msg: *const Msg) -> i32;
        fn DispatchMessageW(msg: *const Msg) -> isize;
        fn DestroyWindow(hwnd: Hwnd) -> i32;
        fn IsWindow(hwnd: Hwnd) -> i32;
        fn AdjustWindowRect(rect: *mut Rect, style: u32, menu: i32) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(name: *const u16) -> *mut c_void;
    }

    const WS_OVERLAPPED_SYSMENU: u32 = 0x00C0_0000 | 0x0008_0000 | 0x0002_0000; // caption, system menu, minimize box
    const WM_CLOSE: u32 = 0x0010;
    static CLOSED: AtomicBool = AtomicBool::new(false);

    unsafe extern "system" fn proc_(hwnd: Hwnd, msg: u32, w: usize, l: isize) -> isize {
        if msg == WM_CLOSE {
            CLOSED.store(true, Ordering::SeqCst);
            return 0;
        }
        DefWindowProcW(hwnd, msg, w, l)
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn outer(width: u32, height: u32) -> (i32, i32) {
        let mut r = Rect { left: 0, top: 0, right: width.max(1) as i32, bottom: height.max(1) as i32 };
        unsafe { AdjustWindowRect(&mut r, WS_OVERLAPPED_SYSMENU, 0) };
        (r.right - r.left, r.bottom - r.top)
    }

    pub struct Window {
        hwnd: Hwnd,
    }

    impl Window {
        pub fn open(title: &str, width: u32, height: u32) -> Result<Window, String> {
            unsafe {
                let instance = GetModuleHandleW(std::ptr::null());
                let class_name = wide("formwavPluginEditor");
                let class = WndClassExW {
                    size: std::mem::size_of::<WndClassExW>() as u32,
                    style: 0,
                    proc_,
                    cls_extra: 0,
                    wnd_extra: 0,
                    instance,
                    icon: std::ptr::null_mut(),
                    cursor: std::ptr::null_mut(),
                    background: std::ptr::null_mut(),
                    menu_name: std::ptr::null(),
                    class_name: class_name.as_ptr(),
                    icon_small: std::ptr::null_mut(),
                };
                RegisterClassExW(&class); // 0 when already registered by an earlier window: CreateWindowExW still finds it
                let (w, h) = outer(width, height);
                let title = wide(title);
                CLOSED.store(false, Ordering::SeqCst);
                let hwnd = CreateWindowExW(0, class_name.as_ptr(), title.as_ptr(), WS_OVERLAPPED_SYSMENU, 80, 80, w, h, std::ptr::null_mut(), std::ptr::null_mut(), instance, std::ptr::null_mut());
                if hwnd.is_null() {
                    return Err("the window would not be made".into());
                }
                ShowWindow(hwnd, 5); // SW_SHOW
                Ok(Window { hwnd })
            }
        }

        /// The HWND, as a VST3 view (HWND) and a CLAP editor (win32) take it.
        pub fn handle(&self) -> *mut c_void {
            self.hwnd
        }

        /// The thread's messages (the plug-in's own windows and timers among them); false once the window is closed.
        pub fn pump(&mut self) -> bool {
            let open = self.events();
            std::thread::sleep(std::time::Duration::from_millis(5));
            open
        }

        /// v2.48.0: the same without the pause after them, for a live helper turning the editor between blocks.
        pub fn events(&mut self) -> bool {
            unsafe {
                let mut msg: Msg = std::mem::zeroed();
                while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, 1) != 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            !CLOSED.load(Ordering::SeqCst) && unsafe { IsWindow(self.hwnd) } != 0
        }
    }

    impl Drop for Window {
        fn drop(&mut self) {
            unsafe {
                if IsWindow(self.hwnd) != 0 {
                    DestroyWindow(self.hwnd);
                }
            }
        }
    }
}

pub use imp::Window;
#[cfg(all(unix, not(target_os = "macos")))]
pub use imp::drawn_in;
