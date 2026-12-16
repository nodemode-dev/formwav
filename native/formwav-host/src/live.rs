//! v2.39.0, issue #34: a plug-in hosted live for the engine, block by block over standard input and output, so a
//! VST3 or Audio Unit insert plays while the session plays and a plug-in instrument answers a keyboard. The engine
//! runs `fwhost live <clap|vst3|au> <effect|instrument> <plugin> <rate> <state|->`; the protocol is in HASHOUT_LOG.md
//! (#live-helper). A plug-in that crashes here ends this process, not the engine.

use std::ffi::c_void;
use std::io::{Read, Write};
use std::path::Path;
use std::ptr;

/// The longest block the engine sends.
pub const MAX_BLOCK: usize = 4096;

/// One MIDI event in a block: its frame within the block and its three bytes.
#[derive(Clone, Copy, Debug)]
pub struct Ev {
    pub at: u32,
    pub status: u8,
    pub d1: u8,
    pub d2: u8,
}

impl Ev {
    fn kind(&self) -> u8 {
        self.status & 0xF0
    }

    /// The bend as -1 to 1 (0 in the middle), from a pitch-bend event's two data bytes.
    fn bend(&self) -> f64 {
        (((self.d2 as i32) << 7 | self.d1 as i32) - 8192) as f64 / 8192.0
    }
}

/// A plug-in kept running between blocks.
pub trait Session {
    fn latency(&self) -> u32;
    /// `left` and `right` hold the block's input (silence for an instrument) and receive its output.
    fn process(&mut self, events: &[Ev], left: &mut [f32], right: &mut [f32]) -> Result<(), String>;
    /// The plug-in's state, for the session to keep; empty when it keeps none.
    fn save(&mut self) -> Vec<u8>;
    /// v2.48.0: what the open editor set and the processor has not had yet (no block came since), handed to it now, so
    /// the state read next holds it while the session is stopped. `idle`: no block came for a while.
    fn flush(&mut self, _idle: bool) {}
    /// v2.48.0: the plug-in's own editor on this instance, turned between blocks by `serve`.
    fn open_editor(&mut self, _title: &str) -> Result<Box<dyn crate::live_editor::LiveEditor>, String> {
        Err("this plug-in's editor does not open on the playing instance here".into())
    }
}

/// v2.48.0: a message from the engine that is not a block: its frame count is CONTROL plus the code.
pub const CONTROL: u32 = 0xFFFF_FF00;
pub const OPEN_EDITOR: u32 = 1;
pub const CLOSE_EDITOR: u32 = 2;
pub const EDITOR_STATUS: u32 = 3;
pub const STATE_NOW: u32 = 4;
/// Written to standard error when the person closes the editor, so the engine knows without asking through the pipe.
pub const EDITOR_CLOSED_LINE: &str = "formwav-editor-closed";

/// Standard input without a buffer in front of it, so that whether a message waits there is what the descriptor says.
fn raw_input() -> std::mem::ManuallyDrop<std::fs::File> {
    #[cfg(unix)]
    {
        use std::os::fd::{AsRawFd, FromRawFd};
        std::mem::ManuallyDrop::new(unsafe { std::fs::File::from_raw_fd(std::io::stdin().as_raw_fd()) })
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::{AsRawHandle, FromRawHandle};
        std::mem::ManuallyDrop::new(unsafe { std::fs::File::from_raw_handle(std::io::stdin().as_raw_handle()) })
    }
}

fn answer(output: &mut impl Write, code: i32, bytes: &[u8]) -> std::io::Result<()> {
    output.write_all(&code.to_le_bytes())?;
    output.write_all(&(bytes.len() as u32).to_le_bytes())?;
    output.write_all(bytes)?;
    output.flush()
}

/// Serves blocks until the engine asks for the state (a block of 0 frames) or goes away. v2.48.0: the engine's
/// control messages open and close the plug-in's editor on this instance, say whether it is open, and give the state
/// without ending; while the editor is open it is turned whenever no message is waiting.
pub fn serve(session: &mut dyn Session, title: &str) -> Result<(), String> {
    let mut stdin = raw_input();
    let input = &mut *stdin;
    let mut editor: Option<Box<dyn crate::live_editor::LiveEditor>> = None;
    let stdout = std::io::stdout();
    let mut output = stdout.lock();
    let io = |e: std::io::Error| e.to_string();
    output.write_all(&(session.latency() as i32).to_le_bytes()).map_err(io)?;
    output.flush().map_err(io)?;
    let mut head = [0u8; 8];
    let mut raw = vec![0u8; 8 * 1024];
    let mut audio = vec![0u8; MAX_BLOCK * 8];
    let (mut left, mut right) = (vec![0f32; MAX_BLOCK], vec![0f32; MAX_BLOCK]);
    let mut events: Vec<Ev> = Vec::with_capacity(1024);
    let mut failed = false;
    let mut turned = std::time::Instant::now();
    let mut last_block: Option<std::time::Instant> = None;
    let idle = |last: Option<std::time::Instant>| last.is_none_or(|at| at.elapsed() >= std::time::Duration::from_millis(250));
    loop {
        // the editor turns while no message waits, and at least every 16 ms when blocks come back to back
        if editor.is_some() && turned.elapsed() >= std::time::Duration::from_millis(16) {
            if !editor.as_mut().is_some_and(|e| e.turn()) {
                editor = None;
                eprintln!("{EDITOR_CLOSED_LINE}");
            }
            turned = std::time::Instant::now();
        }
        while editor.is_some() && !crate::live_editor::input_waiting(5) {
            if !editor.as_mut().is_some_and(|e| e.turn()) {
                editor = None;
                eprintln!("{EDITOR_CLOSED_LINE}");
            }
            turned = std::time::Instant::now();
        }
        if input.read_exact(&mut head).is_err() {
            return Ok(());
        }
        let raw_frames = u32::from_le_bytes([head[0], head[1], head[2], head[3]]);
        let frames = raw_frames as usize;
        let count = (u32::from_le_bytes([head[4], head[5], head[6], head[7]]) as usize).min(1024);
        input.read_exact(&mut raw[..count * 8]).map_err(io)?;
        if raw_frames >= CONTROL {
            match raw_frames - CONTROL {
                OPEN_EDITOR if editor.is_some() => answer(&mut output, 2, b""),
                OPEN_EDITOR => match session.open_editor(title) {
                    Ok(made) => {
                        editor = Some(made);
                        answer(&mut output, 1, b"")
                    }
                    Err(why) => answer(&mut output, -1, why.as_bytes()),
                },
                CLOSE_EDITOR => {
                    editor = None;
                    answer(&mut output, 0, b"")
                }
                EDITOR_STATUS => answer(&mut output, editor.is_some() as i32, b""),
                STATE_NOW => {
                    session.flush(idle(last_block));
                    let state = session.save();
                    answer(&mut output, 0, &state)
                }
                _ => answer(&mut output, -1, b"not a control message this helper knows"),
            }
            .map_err(io)?;
            continue;
        }
        if frames == 0 {
            drop(editor.take());
            session.flush(idle(last_block));
            let state = session.save();
            output.write_all(&(state.len() as u32).to_le_bytes()).map_err(io)?;
            output.write_all(&state).map_err(io)?;
            output.flush().map_err(io)?;
            return Ok(());
        }
        if frames > MAX_BLOCK {
            return Err(format!("a block of {frames} frames is longer than {MAX_BLOCK}"));
        }
        input.read_exact(&mut audio[..frames * 8]).map_err(io)?;
        for i in 0..frames {
            left[i] = f32::from_le_bytes([audio[4 * i], audio[4 * i + 1], audio[4 * i + 2], audio[4 * i + 3]]);
            let j = 4 * (frames + i);
            right[i] = f32::from_le_bytes([audio[j], audio[j + 1], audio[j + 2], audio[j + 3]]);
        }
        events.clear();
        for e in raw[..count * 8].chunks_exact(8) {
            events.push(Ev { at: u32::from_le_bytes([e[0], e[1], e[2], e[3]]).min(frames as u32 - 1), status: e[4], d1: e[5] & 0x7F, d2: e[6] & 0x7F });
        }
        if let Err(e) = session.process(&events, &mut left[..frames], &mut right[..frames]) {
            if !failed {
                eprintln!("fwhost live: {e}");
                failed = true;
            }
            left[..frames].fill(0.0);
            right[..frames].fill(0.0);
        }
        for i in 0..frames {
            audio[4 * i..4 * i + 4].copy_from_slice(&left[i].to_le_bytes());
            audio[4 * (frames + i)..4 * (frames + i) + 4].copy_from_slice(&right[i].to_le_bytes());
        }
        output.write_all(&audio[..frames * 8]).map_err(io)?;
        output.flush().map_err(io)?;
        last_block = Some(std::time::Instant::now());
    }
}

/// `fwhost live <format> <effect|instrument> <plugin> <rate> <state|-> [{"<id>": value, ...}]`: the values, as
/// `fwhost process` takes them, are set at the first block (none for an Audio Unit here).
pub fn run(format: &str, kind: &str, plugin: &str, rate: u32, state: Option<Vec<u8>>, values: &[(u32, f64)]) -> Result<(), String> {
    let instrument = match kind {
        "effect" => false,
        "instrument" => true,
        other => return Err(format!("a live plug-in is an effect or an instrument, not {other}")),
    };
    let rate = rate.clamp(8000, 384_000);
    let mut session: Box<dyn Session> = match format {
        "clap" => Box::new(unsafe { clap::ClapSession::open(Path::new(plugin), rate, instrument, state.as_deref(), values)? }),
        "vst3" => Box::new(unsafe { vst3s::Vst3Session::open(Path::new(plugin), rate, instrument, state.as_deref(), values)? }),
        #[cfg(target_os = "macos")]
        "au" => Box::new(unsafe { au::AuSession::open(plugin, rate, instrument)? }),
        other => return Err(format!("no live hosting for {other} plug-ins here")),
    };
    let name = Path::new(plugin.split('#').next().unwrap_or(plugin)).file_stem().map_or_else(|| plugin.to_string(), |s| s.to_string_lossy().into_owned());
    serve(session.as_mut(), &format!("{name} (formwav)"))
}

mod clap {
    use super::*;
    use clap_sys::audio_buffer::clap_audio_buffer;
    use clap_sys::events::{
        clap_event_header, clap_event_midi, clap_event_note, clap_event_note_expression, clap_input_events, clap_output_events, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_MIDI, CLAP_EVENT_NOTE_EXPRESSION, CLAP_EVENT_NOTE_OFF,
        CLAP_EVENT_NOTE_ON, CLAP_NOTE_EXPRESSION_TUNING,
    };
    use clap_sys::ext::latency::{clap_plugin_latency, CLAP_EXT_LATENCY};
    use clap_sys::ext::note_ports::{clap_note_port_info, clap_plugin_note_ports, CLAP_EXT_NOTE_PORTS, CLAP_NOTE_DIALECT_MIDI};
    use clap_sys::ext::state::{clap_plugin_state, CLAP_EXT_STATE};
    use clap_sys::factory::plugin_factory::{clap_plugin_factory, CLAP_PLUGIN_FACTORY_ID};
    use clap_sys::host::clap_host;
    use clap_sys::plugin::clap_plugin;
    use clap_sys::process::{clap_process, CLAP_PROCESS_ERROR};
    use clap_sys::version::CLAP_VERSION;

    /// One input event of any of the kinds sent; each starts with its header.
    #[repr(C)]
    #[derive(Clone, Copy)]
    union Slot {
        note: clap_event_note,
        midi: clap_event_midi,
        expression: clap_event_note_expression,
        param: clap_sys::events::clap_event_param_value,
    }

    struct Slots {
        list: Vec<Slot>,
    }

    unsafe extern "C" fn slots_size(list: *const clap_input_events) -> u32 {
        (*((*list).ctx as *const Slots)).list.len() as u32
    }

    unsafe extern "C" fn slots_get(list: *const clap_input_events, index: u32) -> *const clap_event_header {
        let slots = &*((*list).ctx as *const Slots);
        slots.list.get(index as usize).map_or(ptr::null(), |s| s as *const Slot as *const clap_event_header)
    }

    fn header(size: usize, at: u32, kind: u16) -> clap_event_header {
        clap_event_header { size: size as u32, time: at, space_id: CLAP_CORE_EVENT_SPACE_ID, type_: kind, flags: 0 }
    }

    pub struct ClapSession {
        _lib: libloading::Library,
        entry: *const clap_sys::entry::clap_plugin_entry,
        _host: Box<clap_host>,
        plugin: *const clap_plugin,
        instrument: bool,
        midi: bool,
        latency: u32,
        slots: Box<Slots>,
        ins: [Vec<f32>; 2],
        outs: [Vec<f32>; 2],
        steady: i64,
        /// the values set at the first block
        values: Vec<(u32, f64)>,
    }

    impl ClapSession {
        pub unsafe fn open(path: &Path, rate: u32, instrument: bool, state: Option<&[u8]>, values: &[(u32, f64)]) -> Result<ClapSession, String> {
            let text = path.to_string_lossy();
            let (file, index) = match text.rsplit_once('#') {
                Some((f, n)) if n.parse::<u32>().is_ok() => (Path::new(f).to_path_buf(), n.parse::<u32>().unwrap_or(0)),
                _ => (path.to_path_buf(), 0),
            };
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
            let ext = |id: &std::ffi::CStr| ((*plugin).get_extension.unwrap())(plugin, id.as_ptr());
            if let Some(bytes) = state {
                let st = (ext(CLAP_EXT_STATE) as *const clap_plugin_state).as_ref().ok_or("the plugin keeps no state")?;
                let mut reader = crate::params::StateReader { bytes, at: 0 };
                let stream = clap_sys::stream::clap_istream { ctx: &mut reader as *mut crate::params::StateReader as *mut c_void, read: Some(crate::params::state_read) };
                if !(st.load.ok_or("no state load")?)(plugin, &stream) {
                    return Err("the plugin refused the saved state".into());
                }
            }
            // bend and the mod wheel go as MIDI where the note port takes MIDI, else the bend as a tuning expression
            let mut midi = false;
            if let Some(ports) = (ext(CLAP_EXT_NOTE_PORTS) as *const clap_plugin_note_ports).as_ref() {
                if ports.count.is_some_and(|c| c(plugin, true) > 0) {
                    let mut info: clap_note_port_info = std::mem::zeroed();
                    if ports.get.is_some_and(|g| g(plugin, 0, true, &mut info)) {
                        midi = info.supported_dialects & CLAP_NOTE_DIALECT_MIDI != 0;
                    }
                }
            }
            if !((*plugin).activate.ok_or("no activate")?)(plugin, rate as f64, 1, MAX_BLOCK as u32) || !((*plugin).start_processing.ok_or("no start_processing")?)(plugin) {
                return Err("the plugin would not start".into());
            }
            let latency = (ext(CLAP_EXT_LATENCY) as *const clap_plugin_latency).as_ref().and_then(|l| l.get).map_or(0, |g| g(plugin));
            Ok(ClapSession {
                _lib: lib,
                entry,
                _host: host,
                plugin,
                instrument,
                midi,
                latency,
                slots: Box::new(Slots { list: Vec::with_capacity(2048) }),
                ins: [vec![0f32; MAX_BLOCK], vec![0f32; MAX_BLOCK]],
                outs: [vec![0f32; MAX_BLOCK], vec![0f32; MAX_BLOCK]],
                steady: 0,
                values: values.to_vec(),
            })
        }

        fn push(&mut self, e: &Ev) {
            let list = &mut self.slots.list;
            match e.kind() {
                0x90 | 0x80 => {
                    let on = e.kind() == 0x90 && e.d2 > 0;
                    let kind = if on { CLAP_EVENT_NOTE_ON } else { CLAP_EVENT_NOTE_OFF };
                    let note = clap_event_note { header: header(std::mem::size_of::<clap_event_note>(), e.at, kind), note_id: -1, port_index: 0, channel: 0, key: e.d1 as i16, velocity: if on { e.d2 as f64 / 127.0 } else { 0.0 } };
                    list.push(Slot { note });
                }
                0xE0 if !self.midi => {
                    let expression = clap_event_note_expression {
                        header: header(std::mem::size_of::<clap_event_note_expression>(), e.at, CLAP_EVENT_NOTE_EXPRESSION),
                        expression_id: CLAP_NOTE_EXPRESSION_TUNING,
                        note_id: -1,
                        port_index: 0,
                        channel: -1,
                        key: -1,
                        value: e.bend() * 2.0,
                    };
                    list.push(Slot { expression });
                }
                0xB0 if e.d1 == 123 => {
                    for key in 0..128i16 {
                        let note = clap_event_note { header: header(std::mem::size_of::<clap_event_note>(), e.at, CLAP_EVENT_NOTE_OFF), note_id: -1, port_index: 0, channel: 0, key, velocity: 0.0 };
                        list.push(Slot { note });
                    }
                }
                0xE0 | 0xB0 if self.midi => {
                    let midi = clap_event_midi { header: header(std::mem::size_of::<clap_event_midi>(), e.at, CLAP_EVENT_MIDI), port_index: 0, data: [e.status & 0xF0, e.d1, e.d2] };
                    list.push(Slot { midi });
                }
                _ => {}
            }
        }
    }

    impl Session for ClapSession {
        fn latency(&self) -> u32 {
            self.latency
        }

        fn process(&mut self, events: &[Ev], left: &mut [f32], right: &mut [f32]) -> Result<(), String> {
            let n = left.len().min(right.len());
            self.slots.list.clear();
            for (id, value) in std::mem::take(&mut self.values) {
                let param = clap_sys::events::clap_event_param_value {
                    header: header(std::mem::size_of::<clap_sys::events::clap_event_param_value>(), 0, clap_sys::events::CLAP_EVENT_PARAM_VALUE),
                    param_id: id,
                    cookie: ptr::null_mut(),
                    note_id: -1,
                    port_index: -1,
                    channel: -1,
                    key: -1,
                    value,
                };
                self.slots.list.push(Slot { param });
            }
            for e in events {
                self.push(e);
            }
            self.ins[0][..n].copy_from_slice(&left[..n]);
            self.ins[1][..n].copy_from_slice(&right[..n]);
            unsafe {
                let in_events = clap_input_events { ctx: &*self.slots as *const Slots as *mut c_void, size: Some(slots_size), get: Some(slots_get) };
                let out_events = clap_output_events { ctx: ptr::null_mut(), try_push: Some(crate::no_events_push) };
                let mut in_ptrs = [self.ins[0].as_mut_ptr(), self.ins[1].as_mut_ptr()];
                let mut out_ptrs = [self.outs[0].as_mut_ptr(), self.outs[1].as_mut_ptr()];
                let in_buf = clap_audio_buffer { data32: in_ptrs.as_mut_ptr(), data64: ptr::null_mut(), channel_count: 2, latency: 0, constant_mask: 0 };
                let mut out_buf = clap_audio_buffer { data32: out_ptrs.as_mut_ptr(), data64: ptr::null_mut(), channel_count: 2, latency: 0, constant_mask: 0 };
                let process = clap_process {
                    steady_time: self.steady,
                    frames_count: n as u32,
                    transport: ptr::null(),
                    audio_inputs: if self.instrument { ptr::null() } else { &in_buf },
                    audio_outputs: &mut out_buf,
                    audio_inputs_count: if self.instrument { 0 } else { 1 },
                    audio_outputs_count: 1,
                    in_events: &in_events,
                    out_events: &out_events,
                };
                if ((*self.plugin).process.ok_or("no process")?)(self.plugin, &process) == CLAP_PROCESS_ERROR {
                    return Err("the plugin failed a block".into());
                }
            }
            self.steady += n as i64;
            left[..n].copy_from_slice(&self.outs[0][..n]);
            right[..n].copy_from_slice(&self.outs[1][..n]);
            Ok(())
        }

        fn save(&mut self) -> Vec<u8> {
            let mut saved = Vec::new();
            unsafe {
                let st = ((*self.plugin).get_extension.unwrap())(self.plugin, CLAP_EXT_STATE.as_ptr()) as *const clap_plugin_state;
                if let Some(save) = st.as_ref().and_then(|s| s.save) {
                    let stream = clap_sys::stream::clap_ostream { ctx: &mut saved as *mut Vec<u8> as *mut c_void, write: Some(crate::params::state_write) };
                    if !save(self.plugin, &stream) {
                        saved.clear();
                    }
                }
            }
            saved
        }

        fn flush(&mut self, idle: bool) {
            unsafe {
                let params = ((*self.plugin).get_extension.unwrap())(self.plugin, clap_sys::ext::params::CLAP_EXT_PARAMS.as_ptr()) as *const clap_sys::ext::params::clap_plugin_params;
                // what a CLAP editor set may reach the plug-in's state only in a process call (DPF's do; its flush
                // passes them by), and the host cannot see whether any waits: eight silent frames when no block came
                if idle {
                    let (mut left, mut right) = ([0f32; 8], [0f32; 8]);
                    let _ = self.process(&[], &mut left, &mut right);
                    return;
                }
                if let Some(flush) = params.as_ref().and_then(|p| p.flush) {
                    self.slots.list.clear();
                    let in_events = clap_input_events { ctx: &*self.slots as *const Slots as *mut c_void, size: Some(slots_size), get: Some(slots_get) };
                    let out_events = clap_output_events { ctx: ptr::null_mut(), try_push: Some(crate::no_events_push) };
                    flush(self.plugin, &in_events, &out_events);
                }
            }
        }

        fn open_editor(&mut self, title: &str) -> Result<Box<dyn crate::live_editor::LiveEditor>, String> {
            Ok(Box::new(unsafe { crate::live_editor::ClapEditor::open(self.plugin, title)? }))
        }
    }

    impl Drop for ClapSession {
        fn drop(&mut self) {
            unsafe {
                if let Some(stop) = (*self.plugin).stop_processing {
                    stop(self.plugin);
                }
                if let Some(deactivate) = (*self.plugin).deactivate {
                    deactivate(self.plugin);
                }
                if let Some(destroy) = (*self.plugin).destroy {
                    destroy(self.plugin);
                }
                if let Some(deinit) = (*self.entry).deinit {
                    deinit();
                }
            }
        }
    }
}

mod vst3s {
    use super::*;
    use std::cell::{Cell, RefCell};
    use vst3::Steinberg::Vst::Event_::EventTypes_::{kNoteOffEvent, kNoteOnEvent};
    use vst3::Steinberg::Vst::*;
    use vst3::Steinberg::{kResultFalse, kResultOk, tresult, FUnknown, IPluginBaseTrait, IPluginFactoryTrait};
    use vst3::{Class, ComPtr, ComWrapper, Interface};

    struct Notes {
        events: RefCell<Vec<Event>>,
    }

    impl Class for Notes {
        type Interfaces = (IEventList,);
    }

    impl IEventListTrait for Notes {
        unsafe fn getEventCount(&self) -> i32 {
            self.events.borrow().len() as i32
        }

        unsafe fn getEvent(&self, index: i32, e: *mut Event) -> tresult {
            match self.events.borrow().get(index.max(0) as usize) {
                Some(found) if index >= 0 => {
                    *e = *found;
                    kResultOk
                }
                _ => kResultFalse,
            }
        }

        unsafe fn addEvent(&self, _e: *mut Event) -> tresult {
            kResultFalse
        }
    }

    /// One mapped controller's value in this block: a single point, offered only when it moved.
    struct Point {
        id: u32,
        at: Cell<i32>,
        value: Cell<f64>,
    }

    impl Class for Point {
        type Interfaces = (IParamValueQueue,);
    }

    impl IParamValueQueueTrait for Point {
        unsafe fn getParameterId(&self) -> u32 {
            self.id
        }

        unsafe fn getPointCount(&self) -> i32 {
            1
        }

        unsafe fn getPoint(&self, index: i32, sample_offset: *mut i32, value: *mut f64) -> tresult {
            if index != 0 {
                return kResultFalse;
            }
            *sample_offset = self.at.get();
            *value = self.value.get();
            kResultOk
        }

        unsafe fn addPoint(&self, _sample_offset: i32, _value: f64, _index: *mut i32) -> tresult {
            kResultFalse
        }
    }

    /// The bend's and the mod wheel's parameters (where the plug-in maps them), those that moved this block.
    struct Changes {
        points: Vec<(ComWrapper<Point>, ComPtr<IParamValueQueue>)>,
        moved: RefCell<Vec<usize>>,
        /// v2.48.0: what the open editor set since the last block, offered after the moved points
        edited: RefCell<Vec<(ComWrapper<Point>, ComPtr<IParamValueQueue>)>>,
    }

    impl Class for Changes {
        type Interfaces = (IParameterChanges,);
    }

    impl IParameterChangesTrait for Changes {
        unsafe fn getParameterCount(&self) -> i32 {
            (self.moved.borrow().len() + self.edited.borrow().len()) as i32
        }

        unsafe fn getParameterData(&self, index: i32) -> *mut IParamValueQueue {
            let moved = self.moved.borrow();
            let i = index.max(0) as usize;
            match moved.get(i) {
                Some(&k) => self.points.get(k).map_or(ptr::null_mut(), |(_, p)| p.as_ptr()),
                None => self.edited.borrow().get(i - moved.len()).map_or(ptr::null_mut(), |(_, p)| p.as_ptr()),
            }
        }

        unsafe fn addParameterData(&self, _id: *const u32, _index: *mut i32) -> *mut IParamValueQueue {
            ptr::null_mut()
        }
    }

    /// v2.48.0: one output parameter's points in a block (a meter, a gain reduction); only the last is kept.
    struct OutQueue {
        id: u32,
        last: Cell<Option<f64>>,
    }

    impl Class for OutQueue {
        type Interfaces = (IParamValueQueue,);
    }

    impl IParamValueQueueTrait for OutQueue {
        unsafe fn getParameterId(&self) -> u32 {
            self.id
        }

        unsafe fn getPointCount(&self) -> i32 {
            self.last.get().is_some() as i32
        }

        unsafe fn getPoint(&self, index: i32, sample_offset: *mut i32, value: *mut f64) -> tresult {
            match self.last.get() {
                Some(v) if index == 0 => {
                    *sample_offset = 0;
                    *value = v;
                    kResultOk
                }
                _ => kResultFalse,
            }
        }

        unsafe fn addPoint(&self, _sample_offset: i32, value: f64, index: *mut i32) -> tresult {
            self.last.set(Some(value));
            if !index.is_null() {
                *index = 0;
            }
            kResultOk
        }
    }

    /// v2.48.0: what the processor reports back in a block (its output parameters), handed to the open editor's
    /// controller; a plug-in may also assert when the host offers no list for it.
    struct OutChanges {
        queues: RefCell<Vec<(ComWrapper<OutQueue>, ComPtr<IParamValueQueue>)>>,
    }

    impl Class for OutChanges {
        type Interfaces = (IParameterChanges,);
    }

    impl IParameterChangesTrait for OutChanges {
        unsafe fn getParameterCount(&self) -> i32 {
            self.queues.borrow().len() as i32
        }

        unsafe fn getParameterData(&self, index: i32) -> *mut IParamValueQueue {
            self.queues.borrow().get(index.max(0) as usize).map_or(ptr::null_mut(), |(_, p)| p.as_ptr())
        }

        unsafe fn addParameterData(&self, id: *const u32, index: *mut i32) -> *mut IParamValueQueue {
            let Some(&id) = id.as_ref() else { return ptr::null_mut() };
            let mut queues = self.queues.borrow_mut();
            let at = match queues.iter().position(|(q, _)| q.id == id) {
                Some(at) => at,
                None => {
                    let q = ComWrapper::new(OutQueue { id, last: Cell::new(None) });
                    let Some(p) = q.to_com_ptr::<IParamValueQueue>() else { return ptr::null_mut() };
                    queues.push((q, p));
                    queues.len() - 1
                }
            };
            if !index.is_null() {
                *index = at as i32;
            }
            queues[at].1.as_ptr()
        }
    }

    pub struct Vst3Session {
        lib: Option<crate::offline::Vst3Module>,
        /// v2.48.0: kept for the editor's controller class, and the editor's edits for the next block
        factory: Option<ComPtr<vst3::Steinberg::IPluginFactory>>,
        edits: crate::live_editor::Edits,
        reported: crate::live_editor::Edits,
        out_changes: ComWrapper<OutChanges>,
        out_changes_ptr: ComPtr<IParameterChanges>,
        component: ComPtr<IComponent>,
        processor: ComPtr<IAudioProcessor>,
        _host: ComWrapper<crate::HostApplication>,
        notes: ComWrapper<Notes>,
        notes_ptr: ComPtr<IEventList>,
        changes: ComWrapper<Changes>,
        changes_ptr: ComPtr<IParameterChanges>,
        /// the parameter ids the bend (0) and the mod wheel (1) are mapped to, when they are
        mapped: [Option<usize>; 2],
        /// the points of the values set at the first block, offered then only
        first: Vec<usize>,
        instrument: bool,
        latency: u32,
        outs: [Vec<f32>; 2],
        ins: [Vec<f32>; 2],
    }

    impl Vst3Session {
        pub unsafe fn open(path: &Path, rate: u32, instrument: bool, state: Option<&[u8]>, values: &[(u32, f64)]) -> Result<Vst3Session, String> {
            let (lib, factory) = crate::offline::vst3_open(path)?;
            let cid = crate::offline::vst3_class(&factory, path, instrument).ok_or("the module holds no such class")?;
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
            if let Some(bytes) = state {
                let stream = ComWrapper::new(crate::params::MemStream::new(bytes.to_vec()));
                let stream_ptr = stream.to_com_ptr::<vst3::Steinberg::IBStream>().ok_or("state stream")?;
                if component.setState(stream_ptr.as_ptr()) != kResultOk {
                    return Err("the plugin refused the saved state".into());
                }
            }
            let processor = component.cast::<IAudioProcessor>().ok_or("the component is not an audio processor")?;
            let mut outs = [SpeakerArr::kStereo];
            let mut ins = [SpeakerArr::kStereo];
            if instrument {
                processor.setBusArrangements(ptr::null_mut(), 0, outs.as_mut_ptr(), 1);
                component.activateBus(MediaTypes_::kEvent as i32, BusDirections_::kInput as i32, 0, 1);
            } else {
                processor.setBusArrangements(ins.as_mut_ptr(), 1, outs.as_mut_ptr(), 1);
                component.activateBus(MediaTypes_::kAudio as i32, BusDirections_::kInput as i32, 0, 1);
            }
            component.activateBus(MediaTypes_::kAudio as i32, BusDirections_::kOutput as i32, 0, 1);
            let mut setup = ProcessSetup { processMode: ProcessModes_::kRealtime as i32, symbolicSampleSize: SymbolicSampleSizes_::kSample32 as i32, maxSamplesPerBlock: MAX_BLOCK as i32, sampleRate: rate as f64 };
            if processor.setupProcessing(&mut setup) != kResultOk || component.setActive(1) != kResultOk {
                return Err("the plugin would not set up or activate".into());
            }
            processor.setProcessing(1);
            // bend and the mod wheel reach a VST3 plug-in as the parameters its IMidiMapping names for them
            let mut points = Vec::new();
            let mut mapped = [None, None];
            if let Some(mapping) = component.cast::<IMidiMapping>() {
                for (slot, controller) in [(0usize, ControllerNumbers_::kPitchBend as i16), (1, 1i16)] {
                    let mut id: u32 = 0;
                    if mapping.getMidiControllerAssignment(0, 0, controller, &mut id) == kResultOk {
                        let point = ComWrapper::new(Point { id, at: Cell::new(0), value: Cell::new(if slot == 0 { 0.5 } else { 0.0 }) });
                        if let Some(p) = point.to_com_ptr::<IParamValueQueue>() {
                            mapped[slot] = Some(points.len());
                            points.push((point, p));
                        }
                    }
                }
            }
            let mut first = Vec::new();
            for &(id, value) in values {
                let point = ComWrapper::new(Point { id, at: Cell::new(0), value: Cell::new(value) });
                if let Some(p) = point.to_com_ptr::<IParamValueQueue>() {
                    first.push(points.len());
                    points.push((point, p));
                }
            }
            let changes = ComWrapper::new(Changes { points, moved: RefCell::new(Vec::with_capacity(2 + first.len())), edited: RefCell::new(Vec::new()) });
            let changes_ptr = changes.to_com_ptr::<IParameterChanges>().ok_or("parameter changes")?;
            let notes = ComWrapper::new(Notes { events: RefCell::new(Vec::with_capacity(1024)) });
            let notes_ptr = notes.to_com_ptr::<IEventList>().ok_or("event list")?;
            let latency = processor.getLatencySamples();
            let out_changes = ComWrapper::new(OutChanges { queues: RefCell::new(Vec::new()) });
            let out_changes_ptr = out_changes.to_com_ptr::<IParameterChanges>().ok_or("output parameter changes")?;
            Ok(Vst3Session { lib: Some(lib), factory: Some(factory), edits: Default::default(), reported: Default::default(), out_changes, out_changes_ptr, component, processor, _host: host, notes, notes_ptr, changes, changes_ptr, mapped, first, instrument, latency, outs: [vec![0f32; MAX_BLOCK], vec![0f32; MAX_BLOCK]], ins: [vec![0f32; MAX_BLOCK], vec![0f32; MAX_BLOCK]] })
        }
    }

    impl Session for Vst3Session {
        fn latency(&self) -> u32 {
            self.latency
        }

        fn process(&mut self, events: &[Ev], left: &mut [f32], right: &mut [f32]) -> Result<(), String> {
            let n = left.len().min(right.len());
            {
                let mut list = self.notes.events.borrow_mut();
                list.clear();
                let mut moved = self.changes.moved.borrow_mut();
                moved.clear();
                moved.append(&mut self.first);
                for e in events {
                    unsafe {
                        match e.kind() {
                            0x90 | 0x80 => {
                                let mut ev: Event = std::mem::zeroed();
                                ev.sampleOffset = e.at as i32;
                                if e.kind() == 0x90 && e.d2 > 0 {
                                    ev.r#type = kNoteOnEvent as u16;
                                    ev.__field0.noteOn = NoteOnEvent { channel: 0, pitch: e.d1 as i16, tuning: 0.0, velocity: e.d2 as f32 / 127.0, length: 0, noteId: -1 };
                                } else {
                                    ev.r#type = kNoteOffEvent as u16;
                                    ev.__field0.noteOff = NoteOffEvent { channel: 0, pitch: e.d1 as i16, velocity: 0.0, noteId: -1, tuning: 0.0 };
                                }
                                list.push(ev);
                            }
                            0xB0 if e.d1 == 123 => {
                                for pitch in 0..128i16 {
                                    let mut ev: Event = std::mem::zeroed();
                                    ev.sampleOffset = e.at as i32;
                                    ev.r#type = kNoteOffEvent as u16;
                                    ev.__field0.noteOff = NoteOffEvent { channel: 0, pitch, velocity: 0.0, noteId: -1, tuning: 0.0 };
                                    list.push(ev);
                                }
                            }
                            kind @ (0xE0 | 0xB0) => {
                                let slot = if kind == 0xE0 { 0 } else if e.d1 == 1 { 1 } else { continue };
                                if let Some(k) = self.mapped[slot] {
                                    let (point, _) = &self.changes.points[k];
                                    point.at.set(e.at as i32);
                                    point.value.set(if slot == 0 { (e.bend() + 1.0) / 2.0 } else { e.d2 as f64 / 127.0 });
                                    if !moved.contains(&k) {
                                        moved.push(k);
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            self.ins[0][..n].copy_from_slice(&left[..n]);
            self.ins[1][..n].copy_from_slice(&right[..n]);
            unsafe {
                let mut in_ptrs = [self.ins[0].as_mut_ptr(), self.ins[1].as_mut_ptr()];
                let mut out_ptrs = [self.outs[0].as_mut_ptr(), self.outs[1].as_mut_ptr()];
                let mut in_bus = AudioBusBuffers { numChannels: 2, silenceFlags: 0, __field0: AudioBusBuffers__type0 { channelBuffers32: in_ptrs.as_mut_ptr() } };
                let mut out_bus = AudioBusBuffers { numChannels: 2, silenceFlags: 0, __field0: AudioBusBuffers__type0 { channelBuffers32: out_ptrs.as_mut_ptr() } };
                {
                    let mut edited = self.changes.edited.borrow_mut();
                    edited.clear();
                    for (id, value) in self.edits.borrow_mut().drain(..) {
                        let point = ComWrapper::new(Point { id, at: Cell::new(0), value: Cell::new(value) });
                        if let Some(p) = point.to_com_ptr::<IParamValueQueue>() {
                            edited.push((point, p));
                        }
                    }
                }
                let any_change = !self.changes.moved.borrow().is_empty() || !self.changes.edited.borrow().is_empty();
                let mut data = ProcessData {
                    processMode: ProcessModes_::kRealtime as i32,
                    symbolicSampleSize: SymbolicSampleSizes_::kSample32 as i32,
                    numSamples: n as i32,
                    numInputs: if self.instrument { 0 } else { 1 },
                    numOutputs: 1,
                    inputs: if self.instrument { ptr::null_mut() } else { &mut in_bus },
                    outputs: &mut out_bus,
                    inputParameterChanges: if any_change { self.changes_ptr.as_ptr() } else { ptr::null_mut() },
                    outputParameterChanges: self.out_changes_ptr.as_ptr(),
                    inputEvents: if self.instrument { self.notes_ptr.as_ptr() } else { ptr::null_mut() },
                    outputEvents: ptr::null_mut(),
                    processContext: ptr::null_mut(),
                };
                self.out_changes.queues.borrow_mut().iter().for_each(|(q, _)| q.last.set(None));
                if self.processor.process(&mut data) != kResultOk {
                    return Err("the plugin failed a block".into());
                }
                let mut reported = self.reported.borrow_mut();
                for (q, _) in self.out_changes.queues.borrow().iter() {
                    if let Some(v) = q.last.get() {
                        match reported.iter_mut().find(|r| r.0 == q.id) {
                            Some(r) => r.1 = v,
                            None => reported.push((q.id, v)),
                        }
                    }
                }
            }
            left[..n].copy_from_slice(&self.outs[0][..n]);
            right[..n].copy_from_slice(&self.outs[1][..n]);
            Ok(())
        }

        fn save(&mut self) -> Vec<u8> {
            unsafe {
                let stream = ComWrapper::new(crate::params::MemStream::new(Vec::new()));
                let Some(stream_ptr) = stream.to_com_ptr::<vst3::Steinberg::IBStream>() else { return Vec::new() };
                if self.component.getState(stream_ptr.as_ptr()) != kResultOk {
                    return Vec::new();
                }
                drop(stream_ptr);
                let bytes = stream.bytes.borrow().clone();
                bytes
            }
        }

        fn flush(&mut self, _idle: bool) {
            // eight silent frames, as editors.rs does: a plug-in may take a change only at a sample it processes (DPF
            // passes a call of 0 samples by)
            if !self.edits.borrow().is_empty() {
                let (mut left, mut right) = ([0f32; 8], [0f32; 8]);
                let _ = self.process(&[], &mut left, &mut right);
            }
        }

        fn open_editor(&mut self, title: &str) -> Result<Box<dyn crate::live_editor::LiveEditor>, String> {
            let factory = self.factory.as_ref().ok_or("the plug-in's factory is gone")?;
            let context = self._host.to_com_ptr::<IHostApplication>().ok_or("host context")?;
            self.reported.borrow_mut().clear();
            Ok(Box::new(unsafe { crate::live_editor::Vst3Editor::open(factory, &self.component, context.as_ptr() as *mut FUnknown, self.edits.clone(), self.reported.clone(), title)? }))
        }
    }

    impl Drop for Vst3Session {
        fn drop(&mut self) {
            unsafe {
                self.processor.setProcessing(0);
                self.component.setActive(0);
                self.component.terminate();
                self.factory = None;
                if let Some(lib) = self.lib.take() {
                    std::mem::forget(lib);
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod au {
    use super::*;
    use crate::au::sys;

    #[link(name = "AudioToolbox", kind = "framework")]
    extern "C" {
        fn MusicDeviceMIDIEvent(unit: sys::AudioUnit, status: u32, data1: u32, data2: u32, offset: u32) -> sys::OSStatus;
    }

    struct Feed {
        left: *const f32,
        right: *const f32,
        frames: usize,
    }

    unsafe extern "C" fn feed(ctx: *mut c_void, _flags: *mut u32, _stamp: *const sys::AudioTimeStamp, _bus: u32, frames: u32, data: *mut sys::AudioBufferList2) -> sys::OSStatus {
        let feed = &*(ctx as *const Feed);
        for (k, src) in [feed.left, feed.right].into_iter().enumerate().take((*data).number_buffers.min(2) as usize) {
            let dst = (*data).buffers[k].data as *mut f32;
            if dst.is_null() {
                continue;
            }
            for i in 0..frames as usize {
                *dst.add(i) = if i < feed.frames { *src.add(i) } else { 0.0 };
            }
        }
        0
    }

    pub struct AuSession {
        unit: sys::AudioUnit,
        instrument: bool,
        latency: u32,
        feed: Box<Feed>,
        ins: [Vec<f32>; 2],
        outs: [Vec<f32>; 2],
        time: f64,
    }

    impl AuSession {
        pub unsafe fn open(id: &str, rate: u32, instrument: bool) -> Result<AuSession, String> {
            let want = crate::au::parse_id(id)?;
            let c = sys::AudioComponentFindNext(ptr::null_mut(), &want);
            if c.is_null() {
                return Err(format!("no Audio Unit {id} on this Mac"));
            }
            let mut unit: sys::AudioUnit = ptr::null_mut();
            if sys::AudioComponentInstanceNew(c, &mut unit) != 0 || unit.is_null() {
                return Err(format!("{id} would not open"));
            }
            let format = sys::AudioStreamBasicDescription { sample_rate: rate as f64, format_id: sys::LPCM, format_flags: sys::FLOAT_PACKED_NONINTERLEAVED, bytes_per_packet: 4, frames_per_packet: 1, bytes_per_frame: 4, channels_per_frame: 2, bits_per_channel: 32, reserved: 0 };
            let size = std::mem::size_of::<sys::AudioStreamBasicDescription>() as u32;
            let scopes: &[u32] = if instrument { &[sys::OUTPUT] } else { &[sys::INPUT, sys::OUTPUT] };
            for &scope in scopes {
                let status = sys::AudioUnitSetProperty(unit, sys::STREAM_FORMAT, scope, 0, &format as *const _ as *const _, size);
                if status != 0 {
                    sys::AudioComponentInstanceDispose(unit);
                    return Err(format!("{id} refused stereo float at {rate} Hz (status {status})"));
                }
            }
            let max = MAX_BLOCK as u32;
            sys::AudioUnitSetProperty(unit, sys::MAX_FRAMES, sys::GLOBAL, 0, &max as *const _ as *const _, 4);
            let ins = [vec![0f32; MAX_BLOCK], vec![0f32; MAX_BLOCK]];
            let feed = Box::new(Feed { left: ins[0].as_ptr(), right: ins[1].as_ptr(), frames: 0 });
            if !instrument {
                let cb = sys::RenderCallbackStruct { input_proc: feed_proc(), input_proc_ref_con: &*feed as *const Feed as *mut _ };
                sys::AudioUnitSetProperty(unit, sys::SET_RENDER_CALLBACK, sys::INPUT, 0, &cb as *const _ as *const _, std::mem::size_of::<sys::RenderCallbackStruct>() as u32);
            }
            if sys::AudioUnitInitialize(unit) != 0 {
                sys::AudioComponentInstanceDispose(unit);
                return Err(format!("{id} would not initialize"));
            }
            let mut latency_s: f64 = 0.0;
            let mut size = 8u32;
            sys::AudioUnitGetProperty(unit, sys::LATENCY, sys::GLOBAL, 0, &mut latency_s as *mut f64 as *mut _, &mut size);
            Ok(AuSession { unit, instrument, latency: (latency_s.max(0.0) * rate as f64).round() as u32, feed, ins, outs: [vec![0f32; MAX_BLOCK], vec![0f32; MAX_BLOCK]], time: 0.0 })
        }
    }

    fn feed_proc() -> sys::RenderCallback {
        feed
    }

    impl Session for AuSession {
        fn latency(&self) -> u32 {
            self.latency
        }

        fn process(&mut self, events: &[Ev], left: &mut [f32], right: &mut [f32]) -> Result<(), String> {
            let n = left.len().min(right.len());
            unsafe {
                if self.instrument {
                    for e in events {
                        MusicDeviceMIDIEvent(self.unit, e.status as u32, e.d1 as u32, e.d2 as u32, e.at);
                    }
                } else {
                    self.ins[0][..n].copy_from_slice(&left[..n]);
                    self.ins[1][..n].copy_from_slice(&right[..n]);
                    self.feed.frames = n;
                }
                let stamp = sys::AudioTimeStamp { sample_time: self.time, flags: sys::SAMPLE_TIME_VALID, ..Default::default() };
                let mut abl = sys::AudioBufferList2 {
                    number_buffers: 2,
                    buffers: [
                        sys::AudioBuffer { number_channels: 1, data_byte_size: (n * 4) as u32, data: self.outs[0].as_mut_ptr() as *mut _ },
                        sys::AudioBuffer { number_channels: 1, data_byte_size: (n * 4) as u32, data: self.outs[1].as_mut_ptr() as *mut _ },
                    ],
                };
                let mut flags = 0u32;
                let status = sys::AudioUnitRender(self.unit, &mut flags, &stamp, 0, n as u32, &mut abl);
                if status != 0 {
                    return Err(format!("the unit failed to render (status {status})"));
                }
            }
            self.time += n as f64;
            left[..n].copy_from_slice(&self.outs[0][..n]);
            right[..n].copy_from_slice(&self.outs[1][..n]);
            Ok(())
        }

        fn save(&mut self) -> Vec<u8> {
            Vec::new()
        }
    }

    impl Drop for AuSession {
        fn drop(&mut self) {
            unsafe {
                sys::AudioUnitUninitialize(self.unit);
                sys::AudioComponentInstanceDispose(self.unit);
            }
        }
    }
}
