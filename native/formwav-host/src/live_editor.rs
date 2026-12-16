//! v2.48.0, issue #59: a live plug-in's own editor, opened on the instance that plays (live.rs), so the editor sees
//! the signal the session sends it, an instrument's editor sounds through the session, and what is set there is heard
//! at once. The live helper turns the editor between blocks on its one thread (live.rs `serve`): a block that arrives
//! is answered first, and the editor's window, timers and descriptors are handled while none is waiting, so the plug-in
//! is never called from two threads at once.

use crate::window::Window;
use std::ffi::c_void;
use std::ptr;
use std::time::{Duration, Instant};

pub trait LiveEditor {
    /// One turn of the editor (its window's events, its timers, its descriptors); false once the person closed it.
    fn turn(&mut self) -> bool;
}

/// A connection to the X server, held from before the plug-in makes its editor until the editor's window is open. An
/// editor that opens and closes a connection of its own while it is made (DPF's do, in createView) leaves a server with
/// no other client to reset (Xvfb), and the window's connection a moment later is refused (connection reset by peer).
#[cfg(all(unix, not(target_os = "macos")))]
pub(crate) fn hold_display() -> Option<x11rb::rust_connection::RustConnection> {
    for _ in 0..20 {
        if let Ok((conn, _)) = x11rb::connect(None) {
            return Some(conn);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    None
}

#[cfg(not(all(unix, not(target_os = "macos"))))]
pub(crate) struct NoHold;

#[cfg(not(all(unix, not(target_os = "macos"))))]
pub(crate) fn hold_display() -> Option<NoHold> {
    None
}

/// The plug-in's due timers (CLAP timer-support), restarted from now.
fn due_timers() -> Vec<u32> {
    let now = Instant::now();
    crate::TIMERS
        .lock()
        .unwrap()
        .iter_mut()
        .filter(|t| now >= t.2)
        .map(|t| {
            t.2 = now + Duration::from_millis(t.1 as u64);
            t.0
        })
        .collect()
}

pub struct ClapEditor {
    plugin: *const clap_sys::plugin::clap_plugin,
    gui: *const clap_sys::ext::gui::clap_plugin_gui,
    timers: *const clap_sys::ext::timer_support::clap_plugin_timer_support,
    #[cfg(all(unix, not(target_os = "macos")))]
    fds: *const clap_sys::ext::posix_fd_support::clap_plugin_posix_fd_support,
    #[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
    resizable: bool,
    /// the timers and descriptors the plug-in had before its editor was made, kept when the editor closes
    kept_timers: Vec<u32>,
    kept_fds: Vec<i32>,
    window: Window,
}

impl ClapEditor {
    /// The editor of `plugin`, which stays alive (and activated and processing) for as long as the editor is open.
    pub unsafe fn open(plugin: *const clap_sys::plugin::clap_plugin, title: &str) -> Result<ClapEditor, String> {
        use clap_sys::ext::gui::{clap_plugin_gui, clap_window, clap_window_handle, CLAP_EXT_GUI};
        #[cfg(all(unix, not(target_os = "macos")))]
        let api = clap_sys::ext::gui::CLAP_WINDOW_API_X11;
        #[cfg(target_os = "macos")]
        let api = clap_sys::ext::gui::CLAP_WINDOW_API_COCOA;
        #[cfg(windows)]
        let api = clap_sys::ext::gui::CLAP_WINDOW_API_WIN32;
        let ext = |id: &std::ffi::CStr| ((*plugin).get_extension.unwrap())(plugin, id.as_ptr());
        let gui_ptr = ext(CLAP_EXT_GUI) as *const clap_plugin_gui;
        let gui = gui_ptr.as_ref().ok_or("the plugin has no editor of its own")?;
        if !(gui.is_api_supported.ok_or("gui without is_api_supported")?)(plugin, api.as_ptr(), false) {
            return Err("the editor cannot embed in a window of this system's kind".into());
        }
        let get_size = gui.get_size.ok_or("gui without get_size")?;
        let set_parent = gui.set_parent.ok_or("gui without set_parent")?;
        let show = gui.show.ok_or("gui without show")?;
        let kept_timers: Vec<u32> = crate::TIMERS.lock().unwrap().iter().map(|t| t.0).collect();
        let kept_fds: Vec<i32> = crate::FDS.lock().unwrap().iter().map(|f| f.0).collect();
        let hold = hold_display();
        if !(gui.create.ok_or("gui without create")?)(plugin, api.as_ptr(), false) {
            return Err("the editor would not be created".into());
        }
        let (mut width, mut height) = (0u32, 0u32);
        get_size(plugin, &mut width, &mut height);
        let window = match Window::open(title, width.max(1), height.max(1)) {
            Ok(w) => w,
            Err(e) => {
                if let Some(destroy) = gui.destroy {
                    destroy(plugin);
                }
                crate::TIMERS.lock().unwrap().retain(|t| kept_timers.contains(&t.0));
                crate::FDS.lock().unwrap().retain(|f| kept_fds.contains(&f.0));
                return Err(e);
            }
        };
        drop(hold);
        #[cfg(all(unix, not(target_os = "macos")))]
        let specific = clap_window_handle { x11: window.handle() as usize as std::ffi::c_ulong };
        #[cfg(target_os = "macos")]
        let specific = clap_window_handle { cocoa: window.handle() };
        #[cfg(windows)]
        let specific = clap_window_handle { win32: window.handle() };
        let parent = clap_window { api: api.as_ptr(), specific };
        let resizable = gui.can_resize.is_some_and(|f| f(plugin));
        let mut made = ClapEditor {
            plugin,
            gui: gui_ptr,
            timers: ext(clap_sys::ext::timer_support::CLAP_EXT_TIMER_SUPPORT) as *const _,
            #[cfg(all(unix, not(target_os = "macos")))]
            fds: ext(clap_sys::ext::posix_fd_support::CLAP_EXT_POSIX_FD_SUPPORT) as *const _,
            resizable,
            kept_timers,
            kept_fds,
            window,
        };
        if !set_parent(plugin, &parent) {
            return Err("the editor would not take the window".into());
        }
        show(plugin);
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            if let Some((w, h)) = crate::take_gui_resize() {
                (width, height) = (w, h);
            } else if width == 0 || height == 0 {
                get_size(plugin, &mut width, &mut height);
            }
            made.window.resize(width, height, resizable);
        }
        let _ = &mut made;
        eprintln!("fwhost live: editor {width}x{height}, resizable {resizable}");
        Ok(made)
    }
}

impl LiveEditor for ClapEditor {
    fn turn(&mut self) -> bool {
        if !self.window.events() {
            return false;
        }
        unsafe {
            let plugin = self.plugin;
            if crate::take_main_callback() {
                if let Some(on_main) = (*plugin).on_main_thread {
                    on_main(plugin);
                }
            }
            if let Some(on_timer) = self.timers.as_ref().and_then(|t| t.on_timer) {
                for id in due_timers() {
                    on_timer(plugin, id);
                }
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            if let Some(on_fd) = self.fds.as_ref().and_then(|f| f.on_fd) {
                use clap_sys::ext::posix_fd_support::{CLAP_POSIX_FD_ERROR, CLAP_POSIX_FD_READ, CLAP_POSIX_FD_WRITE};
                let fds: Vec<(i32, u32)> = crate::FDS.lock().unwrap().clone();
                let mut polls: Vec<libc::pollfd> = fds
                    .iter()
                    .map(|(fd, flags)| libc::pollfd { fd: *fd, events: (if flags & CLAP_POSIX_FD_READ != 0 { libc::POLLIN } else { 0 }) | (if flags & CLAP_POSIX_FD_WRITE != 0 { libc::POLLOUT } else { 0 }), revents: 0 })
                    .collect();
                if !polls.is_empty() && libc::poll(polls.as_mut_ptr(), polls.len() as libc::nfds_t, 0) > 0 {
                    for p in polls.iter().filter(|p| p.revents != 0) {
                        let mut flags = 0;
                        if p.revents & libc::POLLIN != 0 {
                            flags |= CLAP_POSIX_FD_READ;
                        }
                        if p.revents & libc::POLLOUT != 0 {
                            flags |= CLAP_POSIX_FD_WRITE;
                        }
                        if p.revents & (libc::POLLERR | libc::POLLHUP) != 0 {
                            flags |= CLAP_POSIX_FD_ERROR;
                        }
                        on_fd(plugin, p.fd, flags);
                    }
                }
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                let gui = &*self.gui;
                if let Some((w, h)) = crate::take_gui_resize() {
                    self.window.resize(w, h, self.resizable);
                }
                if let (true, Some((mut w, mut h))) = (self.resizable, self.window.resized()) {
                    if let Some(adjust) = gui.adjust_size {
                        adjust(plugin, &mut w, &mut h);
                    }
                    if gui.set_size.is_some_and(|set| set(plugin, w, h)) && (w, h) != self.window.size() {
                        self.window.resize(w, h, true);
                    }
                }
            }
        }
        true
    }
}

impl Drop for ClapEditor {
    fn drop(&mut self) {
        unsafe {
            if let Some(gui) = self.gui.as_ref() {
                if let Some(hide) = gui.hide {
                    hide(self.plugin);
                }
                if let Some(destroy) = gui.destroy {
                    destroy(self.plugin);
                }
            }
        }
        crate::TIMERS.lock().unwrap().retain(|t| self.kept_timers.contains(&t.0));
        crate::FDS.lock().unwrap().retain(|f| self.kept_fds.contains(&f.0));
    }
}

/// What a VST3 editor set through its controller since the session last took it: each parameter's last value.
pub type Edits = std::rc::Rc<std::cell::RefCell<Vec<(u32, f64)>>>;

struct Handler {
    edits: Edits,
}

impl vst3::Class for Handler {
    type Interfaces = (vst3::Steinberg::Vst::IComponentHandler,);
}

impl vst3::Steinberg::Vst::IComponentHandlerTrait for Handler {
    unsafe fn beginEdit(&self, _id: u32) -> vst3::Steinberg::tresult {
        vst3::Steinberg::kResultOk
    }

    unsafe fn performEdit(&self, id: u32, value: f64) -> vst3::Steinberg::tresult {
        let mut edits = self.edits.borrow_mut();
        match edits.iter_mut().find(|e| e.0 == id) {
            Some(e) => e.1 = value,
            None => edits.push((id, value)),
        }
        vst3::Steinberg::kResultOk
    }

    unsafe fn endEdit(&self, _id: u32) -> vst3::Steinberg::tresult {
        vst3::Steinberg::kResultOk
    }

    unsafe fn restartComponent(&self, _flags: i32) -> vst3::Steinberg::tresult {
        vst3::Steinberg::kResultOk
    }
}

pub struct Vst3Editor {
    /// released in drop after removed(), before the controller is let go
    view: std::mem::ManuallyDrop<vst3::ComPtr<vst3::Steinberg::IPlugView>>,
    frame: vst3::ComWrapper<crate::EditorFrame>,
    _frame_ptr: vst3::ComPtr<vst3::Steinberg::IPlugFrame>,
    controller: vst3::ComPtr<vst3::Steinberg::Vst::IEditController>,
    _handler: vst3::ComPtr<vst3::Steinberg::Vst::IComponentHandler>,
    points: Option<(vst3::ComPtr<vst3::Steinberg::Vst::IConnectionPoint>, vst3::ComPtr<vst3::Steinberg::Vst::IConnectionPoint>)>,
    separate: bool,
    #[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
    resizable: bool,
    /// what the processor reported (its output parameters), for the controller to show
    reported: Edits,
    window: Window,
}

impl Vst3Editor {
    /// The editor of the session's `component`: its own controller when it is one, else the controller class it names
    /// (made from `factory`, connected to the component and given the component's state as it is now). Edits go into
    /// `edits`, for the session to hand the processor in its next block.
    pub unsafe fn open(
        factory: &vst3::ComPtr<vst3::Steinberg::IPluginFactory>,
        component: &vst3::ComPtr<vst3::Steinberg::Vst::IComponent>,
        context: *mut vst3::Steinberg::FUnknown,
        edits: Edits,
        reported: Edits,
        title: &str,
    ) -> Result<Vst3Editor, String> {
        use vst3::Steinberg::Vst::*;
        use vst3::Steinberg::{kResultOk, kResultTrue, IPlugFrame, IPlugViewTrait, IPluginBaseTrait, IPluginFactoryTrait, ViewRect};
        use vst3::{ComPtr, ComWrapper, Interface};
        #[cfg(all(unix, not(target_os = "macos")))]
        let platform = vst3::Steinberg::kPlatformTypeX11EmbedWindowID;
        #[cfg(target_os = "macos")]
        let platform = vst3::Steinberg::kPlatformTypeNSView;
        #[cfg(windows)]
        let platform = vst3::Steinberg::kPlatformTypeHWND;
        let hold = hold_display();
        let (controller, separate) = match component.cast::<IEditController>() {
            Some(c) => (c, false),
            None => {
                let mut cid = [0 as std::ffi::c_char; 16];
                if component.getControllerClassId(&mut cid) != kResultOk {
                    return Err("the component names no edit controller, so it has no editor".into());
                }
                let mut obj: *mut c_void = ptr::null_mut();
                factory.createInstance(cid.as_ptr(), IEditController::IID.as_ptr() as *const std::ffi::c_char, &mut obj);
                let c = ComPtr::from_raw(obj as *mut IEditController).ok_or("the factory would not create the edit controller")?;
                if c.initialize(context) != kResultOk {
                    return Err("the edit controller would not initialise".into());
                }
                (c, true)
            }
        };
        let points = if separate {
            match (component.cast::<IConnectionPoint>(), controller.cast::<IConnectionPoint>()) {
                (Some(a), Some(b)) => {
                    a.connect(b.as_ptr());
                    b.connect(a.as_ptr());
                    Some((a, b))
                }
                _ => None,
            }
        } else {
            None
        };
        if separate {
            let stream = ComWrapper::new(crate::params::MemStream::new(Vec::new()));
            if let Some(out) = stream.to_com_ptr::<vst3::Steinberg::IBStream>() {
                if component.getState(out.as_ptr()) == kResultOk {
                    drop(out);
                    let bytes = stream.bytes.borrow().clone();
                    let again = ComWrapper::new(crate::params::MemStream::new(bytes));
                    if let Some(p) = again.to_com_ptr::<vst3::Steinberg::IBStream>() {
                        controller.setComponentState(p.as_ptr());
                    }
                }
            }
        }
        let finish = |controller: &ComPtr<IEditController>, points: &Option<(ComPtr<IConnectionPoint>, ComPtr<IConnectionPoint>)>| {
            controller.setComponentHandler(ptr::null_mut());
            if let Some((a, b)) = points {
                a.disconnect(b.as_ptr());
                b.disconnect(a.as_ptr());
            }
            if separate {
                controller.terminate();
            }
        };
        let Some(handler) = ComWrapper::new(Handler { edits }).to_com_ptr::<IComponentHandler>() else {
            finish(&controller, &points);
            return Err("component handler".into());
        };
        controller.setComponentHandler(handler.as_ptr());
        let Some(view) = ComPtr::from_raw(controller.createView(c"editor".as_ptr())) else {
            finish(&controller, &points);
            return Err("the plugin has no editor of its own".into());
        };
        if view.isPlatformTypeSupported(platform) != kResultTrue {
            drop(view);
            finish(&controller, &points);
            return Err("the editor cannot embed in a window of this system's kind".into());
        }
        let frame = ComWrapper::new(crate::EditorFrame { handlers: Default::default(), timers: Default::default() });
        let Some(frame_ptr) = frame.to_com_ptr::<IPlugFrame>() else {
            drop(view);
            finish(&controller, &points);
            return Err("frame".into());
        };
        view.setFrame(frame_ptr.as_ptr());
        let mut rect: ViewRect = std::mem::zeroed();
        view.getSize(&mut rect);
        let (width, height) = ((rect.right - rect.left).max(1) as u32, (rect.bottom - rect.top).max(1) as u32);
        let window = match Window::open(title, width, height) {
            Ok(w) => w,
            Err(e) => {
                view.setFrame(ptr::null_mut());
                drop(view);
                finish(&controller, &points);
                return Err(e);
            }
        };
        drop(hold);
        if view.attached(window.handle(), platform) != kResultOk {
            view.setFrame(ptr::null_mut());
            drop(view);
            finish(&controller, &points);
            return Err("the editor would not attach to the window".into());
        }
        let resizable = view.canResize() == kResultTrue;
        let mut made = Vst3Editor { view: std::mem::ManuallyDrop::new(view), frame, _frame_ptr: frame_ptr, controller, _handler: handler, points, separate, resizable, reported, window };
        #[cfg(all(unix, not(target_os = "macos")))]
        made.window.resize(width, height, resizable);
        let _ = &mut made;
        eprintln!("fwhost live: editor {width}x{height}, resizable {resizable}");
        Ok(made)
    }
}

impl LiveEditor for Vst3Editor {
    fn turn(&mut self) -> bool {
        if !self.window.events() {
            return false;
        }
        unsafe {
            use vst3::Steinberg::Vst::IEditControllerTrait;
            for (id, value) in self.reported.borrow_mut().drain(..) {
                self.controller.setParamNormalized(id, value);
            }
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        unsafe {
            use vst3::Steinberg::Linux::{IEventHandlerTrait, ITimerHandlerTrait};
            use vst3::Steinberg::{IPlugViewTrait, ViewRect};
            if let Some((w, h)) = crate::take_gui_resize() {
                self.window.resize(w, h, self.resizable);
            }
            if let (true, Some((w, h))) = (self.resizable, self.window.resized()) {
                let mut rect: ViewRect = std::mem::zeroed();
                rect.right = w as i32;
                rect.bottom = h as i32;
                self.view.checkSizeConstraint(&mut rect);
                self.view.onSize(&mut rect);
                let (cw, ch) = ((rect.right - rect.left).max(1) as u32, (rect.bottom - rect.top).max(1) as u32);
                if (cw, ch) != (w, h) {
                    self.window.resize(cw, ch, true);
                }
            }
            let handlers: Vec<_> = self.frame.handlers.borrow().iter().map(|(h, fd)| (h.clone(), *fd)).collect();
            let mut polls: Vec<libc::pollfd> = handlers.iter().map(|(_, fd)| libc::pollfd { fd: *fd, events: libc::POLLIN, revents: 0 }).collect();
            if !polls.is_empty() {
                libc::poll(polls.as_mut_ptr(), polls.len() as libc::nfds_t, 0);
            }
            for (p, (h, fd)) in polls.iter().zip(&handlers) {
                if p.revents != 0 {
                    h.onFDIsSet(*fd);
                }
            }
            let now = Instant::now();
            let due: Vec<_> = self
                .frame
                .timers
                .borrow_mut()
                .iter_mut()
                .filter(|t| now >= t.2)
                .map(|t| {
                    t.2 = now + Duration::from_millis(t.1);
                    t.0.clone()
                })
                .collect();
            for t in due {
                t.onTimer();
            }
        }
        true
    }
}

impl Drop for Vst3Editor {
    fn drop(&mut self) {
        use vst3::Steinberg::Vst::{IConnectionPointTrait, IEditControllerTrait};
        use vst3::Steinberg::{IPlugViewTrait, IPluginBaseTrait};
        unsafe {
            self.view.removed();
            self.view.setFrame(ptr::null_mut());
            std::mem::ManuallyDrop::drop(&mut self.view);
            self.frame.timers.borrow_mut().clear();
            self.frame.handlers.borrow_mut().clear();
            self.controller.setComponentHandler(ptr::null_mut());
            if let Some((a, b)) = self.points.take() {
                a.disconnect(b.as_ptr());
                b.disconnect(a.as_ptr());
            }
            if self.separate {
                self.controller.terminate();
            }
        }
    }
}

/// Whether the engine's next message is waiting on standard input, within `ms` milliseconds.
#[cfg(unix)]
pub fn input_waiting(ms: i32) -> bool {
    let mut p = libc::pollfd { fd: 0, events: libc::POLLIN, revents: 0 };
    unsafe { libc::poll(&mut p, 1, ms) > 0 }
}

#[cfg(windows)]
pub fn input_waiting(ms: i32) -> bool {
    extern "system" {
        fn GetStdHandle(which: u32) -> *mut c_void;
        fn PeekNamedPipe(pipe: *mut c_void, buf: *mut c_void, size: u32, read: *mut u32, avail: *mut u32, left: *mut u32) -> i32;
    }
    let until = Instant::now() + Duration::from_millis(ms.max(0) as u64);
    loop {
        let mut avail = 0u32;
        let ok = unsafe { PeekNamedPipe(GetStdHandle(-10i32 as u32), ptr::null_mut(), 0, ptr::null_mut(), &mut avail, ptr::null_mut()) };
        if ok == 0 || avail > 0 {
            return true;
        }
        if Instant::now() >= until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}
