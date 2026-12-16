//! v2.39.0, issue #34: a plug-in's own editor in a window of the system's own kind (window.rs): a CLAP editor on
//! macOS (Cocoa) and Windows (Win32), where editor.rs's X11 window does not apply, and a VST3 editor on all three. As
//! with editor.rs, the plug-in is made with its saved state, its editor shown until the window is closed, the app
//! writes `close`, input ends or the time runs out, and its state is written back. A VST3 editor's changes reach the
//! controller only; they are handed to the processor (IComponentHandler's edits, offered in one process call of eight
//! silent frames) before the component's state is read, so what was set is what is kept.

use std::cell::RefCell;
use std::ffi::c_void;
use std::path::Path;
use std::ptr;
use std::time::{Duration, Instant};

use crate::window::{StdinWatch, Window};

/// What ended the editing, the state after it, and the editor's size.
pub struct Edited {
    pub state: Vec<u8>,
    pub why: &'static str,
    pub size: (u32, u32),
}

/// Runs the window until something ends it, calling `each` every turn with a size the person gave the window, if
/// any; on Linux the window also takes a size the editor asked for. Why it ended.
fn run(window: &mut Window, seconds: f64, mut each: impl FnMut(Option<(u32, u32)>)) -> &'static str {
    let watch = StdinWatch::start();
    let deadline = Instant::now() + Duration::from_secs_f64(seconds.max(1.0));
    // issue #48: while the editor is open, a size its own window keeps for two checks in a row (250 ms apart, none
    // during a person's resize) is given to the window, so no part of an editor is cut off or left empty when the
    // size the plug-in answered is not the one it draws at (Gridline's Membrane Pad answers 181 and draws 260)
    #[cfg(all(unix, not(target_os = "macos")))]
    let (mut next_check, mut last_drawn) = (Instant::now(), None::<(u32, u32)>);
    while Instant::now() < deadline {
        if !window.pump() {
            return "window closed";
        }
        if let Some(why) = watch.ended() {
            return why;
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        let given = {
            if let Some((w, h)) = crate::take_gui_resize() {
                let keep = window.resizable();
                window.resize(w, h, keep);
                last_drawn = None;
                next_check = Instant::now() + Duration::from_millis(750);
            }
            let given = window.resized();
            if given.is_some() {
                last_drawn = None;
                next_check = Instant::now() + Duration::from_millis(750);
            } else if Instant::now() >= next_check {
                next_check = Instant::now() + Duration::from_millis(250);
                let drawn = window.drawn();
                if let Some(d) = drawn.filter(|&d| Some(d) == last_drawn && d != window.size()) {
                    let keep = window.resizable();
                    window.resize(d.0, d.1, keep);
                }
                last_drawn = drawn;
            }
            given
        };
        #[cfg(not(all(unix, not(target_os = "macos"))))]
        let given = None;
        each(given);
    }
    "time"
}

/// A CLAP plug-in's editor (`file.clap#index` for a bundle's others) in a Cocoa or Win32 window.
#[cfg(any(target_os = "macos", windows))]
pub fn edit_clap(path: &Path, state_in: Option<&[u8]>, seconds: f64) -> Result<Edited, String> {
    use clap_sys::events::{clap_event_header, clap_input_events, clap_output_events};
    use clap_sys::ext::gui::{clap_plugin_gui, clap_window, clap_window_handle};
    use clap_sys::ext::params::{clap_plugin_params, CLAP_EXT_PARAMS};
    use clap_sys::ext::state::{clap_plugin_state, CLAP_EXT_STATE};
    use clap_sys::factory::plugin_factory::{clap_plugin_factory, CLAP_PLUGIN_FACTORY_ID};
    use clap_sys::host::clap_host;
    use clap_sys::version::CLAP_VERSION;
    use std::ffi::CStr;
    #[cfg(target_os = "macos")]
    let api = clap_sys::ext::gui::CLAP_WINDOW_API_COCOA;
    #[cfg(windows)]
    let api = clap_sys::ext::gui::CLAP_WINDOW_API_WIN32;

    unsafe extern "C" fn none_size(_list: *const clap_input_events) -> u32 {
        0
    }
    unsafe extern "C" fn none_get(_list: *const clap_input_events, _index: u32) -> *const clap_event_header {
        ptr::null()
    }

    let text = path.to_string_lossy();
    let (file, index) = match text.rsplit_once('#') {
        Some((f, n)) if n.parse::<u32>().is_ok() => (Path::new(f).to_path_buf(), n.parse::<u32>().unwrap_or(0)),
        _ => (path.to_path_buf(), 0),
    };
    unsafe {
        let (lib, entry) = crate::offline::clap_open(&file)?;
        let factory = ((*entry).get_factory.ok_or("no get_factory")?)(CLAP_PLUGIN_FACTORY_ID.as_ptr()) as *const clap_plugin_factory;
        if factory.is_null() {
            return Err("no plugin factory".into());
        }
        let desc = ((*factory).get_plugin_descriptor.ok_or("no descriptors")?)(factory, index);
        if desc.is_null() {
            return Err("the file holds no such plugin".into());
        }
        let host = Box::new(clap_host {
            clap_version: CLAP_VERSION,
            host_data: ptr::null_mut(),
            name: c"formwav".as_ptr(),
            vendor: c"nodemode-ai".as_ptr(),
            url: c"https://github.com/nodemode-ai/formwav".as_ptr(),
            version: c"1".as_ptr(),
            get_extension: Some(crate::host_get_extension),
            request_restart: Some(crate::host_request),
            request_process: Some(crate::host_request),
            request_callback: Some(crate::host_callback),
        });
        let plugin = ((*factory).create_plugin.ok_or("no create")?)(factory, &*host, (*desc).id);
        if plugin.is_null() || !((*plugin).init.ok_or("no init")?)(plugin) {
            return Err("the plugin would not initialise".into());
        }
        let ext = |id: &CStr| ((*plugin).get_extension.unwrap())(plugin, id.as_ptr());
        let state = (ext(CLAP_EXT_STATE) as *const clap_plugin_state).as_ref().ok_or("the plugin keeps no state, so nothing set in its editor could be kept")?;
        if let Some(bytes) = state_in {
            let mut reader = crate::params::StateReader { bytes, at: 0 };
            let stream = clap_sys::stream::clap_istream { ctx: &mut reader as *mut crate::params::StateReader as *mut c_void, read: Some(crate::params::state_read) };
            if !(state.load.ok_or("no state load")?)(plugin, &stream) {
                return Err("the plugin refused the saved state".into());
            }
        }
        let gui = (ext(clap_sys::ext::gui::CLAP_EXT_GUI) as *const clap_plugin_gui).as_ref().ok_or("the plugin has no editor of its own")?;
        if !(gui.is_api_supported.ok_or("gui without is_api_supported")?)(plugin, api.as_ptr(), false) {
            return Err("the editor cannot embed in a window of this system's kind".into());
        }
        let hold = crate::live_editor::hold_display();
        if !(gui.create.ok_or("gui without create")?)(plugin, api.as_ptr(), false) {
            return Err("the editor would not be created".into());
        }
        let (mut width, mut height) = (0u32, 0u32);
        (gui.get_size.ok_or("gui without get_size")?)(plugin, &mut width, &mut height);
        let title = format!("{} (formwav)", CStr::from_ptr((*desc).name).to_string_lossy());
        let mut window = Window::open(&title, width, height)?;
        drop(hold);
        #[cfg(target_os = "macos")]
        let specific = clap_window_handle { cocoa: window.handle() };
        #[cfg(windows)]
        let specific = clap_window_handle { win32: window.handle() };
        let parent = clap_window { api: api.as_ptr(), specific };
        if !(gui.set_parent.ok_or("gui without set_parent")?)(plugin, &parent) {
            return Err("the editor would not take the window".into());
        }
        (gui.show.ok_or("gui without show")?)(plugin);
        let timer_ext = (ext(clap_sys::ext::timer_support::CLAP_EXT_TIMER_SUPPORT) as *const clap_sys::ext::timer_support::clap_plugin_timer_support).as_ref();
        let why = run(&mut window, seconds, |_| {
            if crate::take_main_callback() {
                if let Some(on_main) = (*plugin).on_main_thread {
                    on_main(plugin);
                }
            }
            let now = Instant::now();
            let due: Vec<u32> = crate::TIMERS
                .lock()
                .unwrap()
                .iter_mut()
                .filter(|t| now >= t.2)
                .map(|t| {
                    t.2 = now + Duration::from_millis(t.1 as u64);
                    t.0
                })
                .collect();
            if let Some(on_timer) = timer_ext.and_then(|e| e.on_timer) {
                for id in due {
                    on_timer(plugin, id);
                }
            }
        });
        (gui.hide.ok_or("gui without hide")?)(plugin);
        (gui.destroy.ok_or("gui without destroy")?)(plugin);
        drop(window);
        if let Some(flush) = (ext(CLAP_EXT_PARAMS) as *const clap_plugin_params).as_ref().and_then(|p| p.flush) {
            let in_events = clap_input_events { ctx: ptr::null_mut(), size: Some(none_size), get: Some(none_get) };
            let out_events = clap_output_events { ctx: ptr::null_mut(), try_push: Some(crate::no_events_push) };
            flush(plugin, &in_events, &out_events);
        }
        let mut saved = Vec::new();
        let stream = clap_sys::stream::clap_ostream { ctx: &mut saved as *mut Vec<u8> as *mut c_void, write: Some(crate::params::state_write) };
        if !(state.save.ok_or("no state save")?)(plugin, &stream) {
            return Err("the plugin would not save its state".into());
        }
        ((*plugin).destroy.ok_or("no destroy")?)(plugin);
        ((*entry).deinit.ok_or("no deinit")?)();
        drop(lib);
        Ok(Edited { state: saved, why, size: (width, height) })
    }
}

/// The edits a VST3 editor made through its controller, the last value of each parameter.
struct Handler {
    edits: RefCell<Vec<(u32, f64)>>,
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

/// A VST3 plug-in's editor (its first instrument class when `instrument`, else its first effect) with `state_in`
/// loaded into the component and the controller.
pub fn edit_vst3(path: &Path, state_in: Option<&[u8]>, seconds: f64, instrument: bool) -> Result<Edited, String> {
    use vst3::Steinberg::Vst::*;
    use vst3::Steinberg::{kResultOk, kResultTrue, FUnknown, IPlugFrame, IPlugViewTrait, IPluginBaseTrait, IPluginFactoryTrait, ViewRect};
    use vst3::{ComPtr, ComWrapper, Interface};
    #[cfg(all(unix, not(target_os = "macos")))]
    let platform = vst3::Steinberg::kPlatformTypeX11EmbedWindowID;
    #[cfg(target_os = "macos")]
    let platform = vst3::Steinberg::kPlatformTypeNSView;
    #[cfg(windows)]
    let platform = vst3::Steinberg::kPlatformTypeHWND;
    unsafe {
        let (lib, factory) = crate::offline::vst3_open(path)?;
        let cid = crate::offline::vst3_class(&factory, path, instrument).ok_or("the module holds no such class")?;
        let title = crate::offline::vst3_effects(&factory).into_iter().find(|e| e.0 == cid).map_or_else(|| "VST3".to_string(), |e| e.1);
        let mut obj: *mut c_void = ptr::null_mut();
        if factory.createInstance(cid.as_ptr(), IComponent::IID.as_ptr() as *const std::ffi::c_char, &mut obj) != kResultOk {
            return Err("the factory would not create the component".into());
        }
        let component = ComPtr::from_raw(obj as *mut IComponent).ok_or("no component")?;
        let host = ComWrapper::new(crate::HostApplication);
        let context = host.to_com_ptr::<IHostApplication>().ok_or("host context")?;
        if component.initialize(context.as_ptr() as *mut FUnknown) != kResultOk {
            return Err("the component would not initialise".into());
        }
        let (controller, separate) = match component.cast::<IEditController>() {
            Some(c) => (c, false),
            None => {
                let mut controller_cid = [0 as std::ffi::c_char; 16];
                if component.getControllerClassId(&mut controller_cid) != kResultOk {
                    return Err("the component names no edit controller, so it has no editor".into());
                }
                let mut obj: *mut c_void = ptr::null_mut();
                factory.createInstance(controller_cid.as_ptr(), IEditController::IID.as_ptr() as *const std::ffi::c_char, &mut obj);
                let c = ComPtr::from_raw(obj as *mut IEditController).ok_or("the factory would not create the edit controller")?;
                c.initialize(context.as_ptr() as *mut FUnknown);
                (c, true)
            }
        };
        let points = (component.cast::<IConnectionPoint>(), controller.cast::<IConnectionPoint>());
        if separate {
            if let (Some(a), Some(b)) = (&points.0, &points.1) {
                a.connect(b.as_ptr());
                b.connect(a.as_ptr());
            }
        }
        if let Some(bytes) = state_in {
            let stream = ComWrapper::new(crate::params::MemStream::new(bytes.to_vec()));
            let stream_ptr = stream.to_com_ptr::<vst3::Steinberg::IBStream>().ok_or("state stream")?;
            if component.setState(stream_ptr.as_ptr()) != kResultOk {
                return Err("the plugin refused the saved state".into());
            }
            let again = ComWrapper::new(crate::params::MemStream::new(bytes.to_vec()));
            let again_ptr = again.to_com_ptr::<vst3::Steinberg::IBStream>().ok_or("state stream")?;
            controller.setComponentState(again_ptr.as_ptr());
        }
        let handler = ComWrapper::new(Handler { edits: RefCell::new(Vec::new()) });
        let handler_ptr = handler.to_com_ptr::<IComponentHandler>().ok_or("component handler")?;
        controller.setComponentHandler(handler_ptr.as_ptr());
        let hold = crate::live_editor::hold_display();
        let view = ComPtr::from_raw(controller.createView(c"editor".as_ptr())).ok_or("the plugin has no editor of its own")?;
        if view.isPlatformTypeSupported(platform) != kResultTrue {
            return Err("the editor cannot embed in a window of this system's kind".into());
        }
        let frame = ComWrapper::new(crate::EditorFrame { handlers: Default::default(), timers: Default::default() });
        let frame_ptr = frame.to_com_ptr::<IPlugFrame>().ok_or("frame")?;
        view.setFrame(frame_ptr.as_ptr());
        let mut rect: ViewRect = std::mem::zeroed();
        view.getSize(&mut rect);
        let (width, height) = ((rect.right - rect.left).max(1) as u32, (rect.bottom - rect.top).max(1) as u32);
        let mut window = Window::open(&format!("{title} (formwav)"), width, height)?;
        drop(hold);
        if view.attached(window.handle(), platform) != kResultOk {
            return Err("the editor would not attach to the window".into());
        }
        let resizable = view.canResize() == kResultTrue;
        #[cfg(all(unix, not(target_os = "macos")))]
        window.resize(width, height, resizable);
        let why = run(&mut window, seconds, |given| {
            // the person resized the window: a resizable view takes the nearest size it allows
            if let (true, Some((w, h))) = (resizable, given) {
                let mut rect: ViewRect = std::mem::zeroed();
                rect.right = w as i32;
                rect.bottom = h as i32;
                view.checkSizeConstraint(&mut rect);
                view.onSize(&mut rect);
                // issue #48: a view that keeps its proportions takes a nearby size; the window follows it, so no
                // strip of the window is left empty beside the editor
                let (cw, ch) = ((rect.right - rect.left).max(1) as u32, (rect.bottom - rect.top).max(1) as u32);
                #[cfg(all(unix, not(target_os = "macos")))]
                if (cw, ch) != (w, h) {
                    *crate::GUI_RESIZE.lock().unwrap() = Some((cw, ch));
                }
                #[cfg(not(all(unix, not(target_os = "macos"))))]
                let _ = (cw, ch);
            }
            // on Linux the view's descriptors and timers are the host's to call (IRunLoop, on the frame)
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                use vst3::Steinberg::Linux::{IEventHandlerTrait, ITimerHandlerTrait};
                let handlers: Vec<_> = frame.handlers.borrow().iter().map(|(h, fd)| (h.clone(), *fd)).collect();
                let mut polls: Vec<libc::pollfd> = handlers.iter().map(|(_, fd)| libc::pollfd { fd: *fd, events: libc::POLLIN, revents: 0 }).collect();
                libc::poll(polls.as_mut_ptr(), polls.len() as libc::nfds_t, 0);
                for (p, (h, fd)) in polls.iter().zip(&handlers) {
                    if p.revents != 0 {
                        h.onFDIsSet(*fd);
                    }
                }
                let now = Instant::now();
                let due: Vec<_> = frame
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
        });
        view.removed();
        view.setFrame(ptr::null_mut());
        frame.timers.borrow_mut().clear();
        frame.handlers.borrow_mut().clear();
        drop(view);
        drop(window);
        // the editor's edits into the processor (one short process call), then its state
        let edits = handler.edits.borrow().clone();
        if !edits.is_empty() {
            if let Some(processor) = component.cast::<IAudioProcessor>() {
                let mut outs = [SpeakerArr::kStereo];
                let mut ins = [SpeakerArr::kStereo];
                if instrument {
                    processor.setBusArrangements(ptr::null_mut(), 0, outs.as_mut_ptr(), 1);
                } else {
                    processor.setBusArrangements(ins.as_mut_ptr(), 1, outs.as_mut_ptr(), 1);
                }
                let mut setup = ProcessSetup { processMode: ProcessModes_::kOffline as i32, symbolicSampleSize: SymbolicSampleSizes_::kSample32 as i32, maxSamplesPerBlock: 512, sampleRate: 48000.0 };
                if processor.setupProcessing(&mut setup) == kResultOk && component.setActive(1) == kResultOk {
                    processor.setProcessing(1);
                    let changes = ComWrapper::new(crate::params::Vst3Changes::new(&edits));
                    let changes_ptr = changes.to_com_ptr::<IParameterChanges>().ok_or("parameter changes")?;
                    // eight frames of silence, as a plug-in may take a change only at a sample it processes
                    let mut scratch = [[0f32; 8]; 4];
                    let (a, b) = scratch.split_at_mut(2);
                    let mut in_ptrs = [a[0].as_mut_ptr(), a[1].as_mut_ptr()];
                    let mut out_ptrs = [b[0].as_mut_ptr(), b[1].as_mut_ptr()];
                    let mut in_bus = AudioBusBuffers { numChannels: 2, silenceFlags: 0, __field0: AudioBusBuffers__type0 { channelBuffers32: in_ptrs.as_mut_ptr() } };
                    let mut out_bus = AudioBusBuffers { numChannels: 2, silenceFlags: 0, __field0: AudioBusBuffers__type0 { channelBuffers32: out_ptrs.as_mut_ptr() } };
                    let mut data: ProcessData = std::mem::zeroed();
                    data.processMode = ProcessModes_::kOffline as i32;
                    data.symbolicSampleSize = SymbolicSampleSizes_::kSample32 as i32;
                    data.numSamples = 8;
                    data.numInputs = if instrument { 0 } else { 1 };
                    data.inputs = if instrument { ptr::null_mut() } else { &mut in_bus };
                    data.numOutputs = 1;
                    data.outputs = &mut out_bus;
                    data.inputParameterChanges = changes_ptr.as_ptr();
                    processor.process(&mut data);
                    processor.setProcessing(0);
                    component.setActive(0);
                }
            }
        }
        let stream = ComWrapper::new(crate::params::MemStream::new(Vec::new()));
        let stream_ptr = stream.to_com_ptr::<vst3::Steinberg::IBStream>().ok_or("state stream")?;
        let saved = if component.getState(stream_ptr.as_ptr()) == kResultOk { stream.bytes.borrow().clone() } else { Vec::new() };
        drop(stream_ptr);
        controller.setComponentHandler(ptr::null_mut());
        if separate {
            if let (Some(a), Some(b)) = (&points.0, &points.1) {
                a.disconnect(b.as_ptr());
                b.disconnect(a.as_ptr());
            }
            controller.terminate();
        }
        drop(points);
        drop(controller);
        component.terminate();
        drop(component);
        drop(factory);
        crate::offline::vst3_close(lib);
        let _ = edits;
        Ok(Edited { state: saved, why, size: (width, height) })
    }
}
