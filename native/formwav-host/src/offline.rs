//! Offline plugin work for formwav's engine: find the plugins installed on this machine, and run a file through one
//! of them block by block, the way formwav applies any effect (a new file; the source is kept). The engine starts one
//! fwhost process per job, so a plugin that crashes ends that job, never formwav.

use std::ffi::{c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::ptr;

use clap_sys::audio_buffer::clap_audio_buffer;
use clap_sys::entry::clap_plugin_entry;
use clap_sys::events::{clap_input_events, clap_output_events};
use clap_sys::factory::plugin_factory::{clap_plugin_factory, CLAP_PLUGIN_FACTORY_ID};
use clap_sys::host::clap_host;
use clap_sys::process::{clap_process, CLAP_PROCESS_ERROR};
use clap_sys::version::CLAP_VERSION;
use vst3::Steinberg::Vst::{
    AudioBusBuffers, AudioBusBuffers__type0, BusDirections_, IAudioProcessor, IAudioProcessorTrait, IComponent, IComponentTrait, IHostApplication, MediaTypes_, ProcessData, ProcessModes_, ProcessSetup,
    SpeakerArr, SymbolicSampleSizes_,
};
use vst3::Steinberg::{kResultOk, FUnknown, IPluginBaseTrait, IPluginFactory, IPluginFactoryTrait, PClassInfo, TUID};
use vst3::{ComPtr, ComWrapper, Interface};

use crate::wav::Audio;

pub const BLOCK: usize = 512;

/// The standard plugin folders of this system, then FORMWAV_PLUGIN_PATH.
pub fn default_dirs() -> Vec<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    let mut dirs = Vec::new();
    for kind in ["CLAP", "VST3", "LADSPA"] {
        if cfg!(target_os = "macos") {
            dirs.push(home.join("Library/Audio/Plug-Ins").join(kind));
            dirs.push(PathBuf::from("/Library/Audio/Plug-Ins").join(kind));
        } else if cfg!(windows) {
            for root in ["COMMONPROGRAMFILES", "LOCALAPPDATA"] {
                if let Some(base) = std::env::var_os(root) {
                    let base = PathBuf::from(base);
                    dirs.push(if root == "LOCALAPPDATA" { base.join("Programs").join("Common").join(kind) } else { base.join(kind) });
                }
            }
        } else {
            let lower = kind.to_lowercase();
            dirs.push(home.join(format!(".{lower}")));
            dirs.push(PathBuf::from("/usr/lib").join(&lower));
            dirs.push(PathBuf::from("/usr/local/lib").join(&lower));
        }
    }
    if let Some(extra) = std::env::var_os("FORMWAV_PLUGIN_PATH") {
        dirs.extend(std::env::split_paths(&extra));
    }
    if let Some(extra) = std::env::var_os("LADSPA_PATH") {
        dirs.extend(std::env::split_paths(&extra));
    }
    dirs
}

fn find(dir: &Path, found: &mut Vec<(&'static str, PathBuf)>, depth: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        match path.extension().and_then(|x| x.to_str()) {
            Some("clap") => found.push(("clap", path)),
            Some("vst3") => found.push(("vst3", path)),
            // LADSPA libraries only where a folder is named ladspa: loading a library runs its initialisers
            Some("so") if path.ancestors().skip(1).any(|a| a.file_name().is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("ladspa"))) => found.push(("ladspa", path)),
            _ if path.is_dir() && depth < 3 => find(&path, found, depth + 1),
            _ => {}
        }
    }
}

fn json(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// A CLAP file, or the binary inside a CLAP bundle: in `Contents/MacOS` on macOS, and on Linux the `.so` the folder
/// holds itself (its own name first, else the first by name).
pub fn clap_binary(path: &Path) -> Result<PathBuf, String> {
    if path.is_file() {
        return Ok(path.to_path_buf());
    }
    let inner = path.join("Contents").join("MacOS");
    if let Some(found) = std::fs::read_dir(&inner).ok().and_then(|mut d| d.find_map(|e| e.ok().map(|e| e.path()))) {
        return Ok(found);
    }
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let named = path.join(format!("{stem}.so"));
    if named.is_file() {
        return Ok(named);
    }
    let mut libraries: Vec<PathBuf> = std::fs::read_dir(path).map(|d| d.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.is_file() && p.extension().is_some_and(|x| x == "so")).collect()).unwrap_or_default();
    libraries.sort();
    libraries.into_iter().next().ok_or_else(|| format!("{} has no binary (no Contents/MacOS, and no .so in the folder)", path.display()))
}

pub(crate) unsafe fn clap_open(path: &Path) -> Result<(libloading::Library, *const clap_plugin_entry), String> {
    let binary = clap_binary(path)?;
    let lib = libloading::Library::new(&binary).map_err(|e| format!("could not load {}: {e}", binary.display()))?;
    let entry = *lib.get::<*const clap_plugin_entry>(b"clap_entry\0").map_err(|e| format!("no clap_entry: {e}"))?;
    let c_path = CString::new(path.to_string_lossy().as_bytes()).unwrap();
    if !((*entry).init.ok_or("entry without init")?)(c_path.as_ptr()) {
        return Err("the plugin's entry refused to initialise".into());
    }
    Ok((lib, entry))
}

/// What keeps a loaded VST3 module alive: the loaded library on Linux and Windows, the CFBundle on macOS.
#[cfg(not(target_os = "macos"))]
pub(crate) type Vst3Module = Vst3Library;

/// A VST3 module's binary as loaded: dlopen'd on Unix, LoadLibrary'd on Windows.
#[cfg(unix)]
pub(crate) type Vst3Library = libloading::os::unix::Library;
#[cfg(windows)]
pub(crate) type Vst3Library = libloading::os::windows::Library;

/// Loads a VST3 module's binary and enters it as the VST3 SDK specifies for the platform: ModuleEntry with the
/// library's handle on Unix, InitDll on Windows (each optional: a module without it is entered by loading).
pub(crate) unsafe fn vst3_enter(binary: &Path) -> Result<Vst3Library, String> {
    #[cfg(unix)]
    {
        let lib = libloading::os::unix::Library::new(binary).map_err(|e| format!("could not load {}: {e}", binary.display()))?;
        let handle = lib.into_raw();
        let lib = libloading::os::unix::Library::from_raw(handle);
        if let Ok(entry) = lib.get::<unsafe extern "C" fn(*mut c_void) -> bool>(b"ModuleEntry\0") {
            if !entry(handle) {
                return Err("the module refused to enter".into());
            }
        }
        Ok(lib)
    }
    #[cfg(windows)]
    {
        let lib = libloading::os::windows::Library::new(binary).map_err(|e| format!("could not load {}: {e}", binary.display()))?;
        if let Ok(init) = lib.get::<unsafe extern "system" fn() -> bool>(b"InitDll\0") {
            if !init() {
                return Err("the module refused to initialise (InitDll)".into());
            }
        }
        Ok(lib)
    }
}

/// Leaves a VST3 module as the SDK specifies: ModuleExit on Unix, ExitDll on Windows.
pub(crate) unsafe fn vst3_leave(lib: &Vst3Library) {
    let name: &[u8] = if cfg!(windows) { b"ExitDll\0" } else { b"ModuleExit\0" };
    if let Ok(exit) = lib.get::<unsafe extern "C" fn() -> bool>(name) {
        exit();
    }
}
#[cfg(target_os = "macos")]
pub(crate) type Vst3Module = crate::mac::Bundle;

/// macOS: the module is a bundle; `bundleEntry` gets the bundle before the factory is taken (the VST3 SDK's way).
#[cfg(target_os = "macos")]
pub(crate) unsafe fn vst3_open(path: &Path) -> Result<(Vst3Module, ComPtr<IPluginFactory>), String> {
    let bundle = crate::mac::Bundle::open(&vst3_target(path).0)?;
    let entry = bundle.symbol("bundleEntry");
    if !entry.is_null() {
        let entry: unsafe extern "C" fn(*mut c_void) -> bool = std::mem::transmute(entry);
        if !entry(bundle.as_ptr()) {
            return Err("the module refused to enter".into());
        }
    }
    let get_factory = bundle.symbol("GetPluginFactory");
    if get_factory.is_null() {
        return Err("no GetPluginFactory".into());
    }
    let get_factory: unsafe extern "C" fn() -> *mut IPluginFactory = std::mem::transmute(get_factory);
    let factory = ComPtr::from_raw(get_factory()).ok_or("GetPluginFactory returned nothing")?;
    Ok((bundle, factory))
}

#[cfg(target_os = "macos")]
pub(crate) unsafe fn vst3_close(bundle: Vst3Module) {
    let exit = bundle.symbol("bundleExit");
    if !exit.is_null() {
        let exit: unsafe extern "C" fn() -> bool = std::mem::transmute(exit);
        exit();
    }
    drop(bundle);
}

#[cfg(not(target_os = "macos"))]
pub(crate) unsafe fn vst3_open(path: &Path) -> Result<(Vst3Module, ComPtr<IPluginFactory>), String> {
    let binary = crate::vst3_binary(&vst3_target(path).0.to_string_lossy())?;
    let lib = vst3_enter(&binary)?;
    let get_factory = lib.get::<unsafe extern "C" fn() -> *mut IPluginFactory>(b"GetPluginFactory\0").map_err(|e| format!("no GetPluginFactory: {e}"))?;
    let factory = ComPtr::from_raw(get_factory()).ok_or("GetPluginFactory returned nothing")?;
    Ok((lib, factory))
}

#[cfg(not(target_os = "macos"))]
pub(crate) unsafe fn vst3_close(lib: Vst3Module) {
    vst3_leave(&lib);
}

pub(crate) unsafe fn vst3_effects(factory: &ComPtr<IPluginFactory>) -> Vec<(TUID, String)> {
    let mut effects = Vec::new();
    for index in 0..factory.countClasses() {
        let mut info: PClassInfo = std::mem::zeroed();
        if factory.getClassInfo(index, &mut info) == kResultOk && CStr::from_ptr(info.category.as_ptr()).to_bytes() == b"Audio Module Class" {
            effects.push((info.cid, CStr::from_ptr(info.name.as_ptr()).to_string_lossy().into_owned()));
        }
    }
    effects
}

/// S17: the classes a VST3 factory calls instruments (IPluginFactory2's subcategories hold "Instrument"); a factory
/// without IPluginFactory2 names none.
pub(crate) unsafe fn vst3_instruments(factory: &ComPtr<IPluginFactory>) -> Vec<TUID> {
    use vst3::Steinberg::{IPluginFactory2, IPluginFactory2Trait, PClassInfo2};
    let Some(two) = factory.cast::<IPluginFactory2>() else { return Vec::new() };
    let mut found = Vec::new();
    for index in 0..factory.countClasses() {
        let mut info: PClassInfo2 = std::mem::zeroed();
        if two.getClassInfo2(index, &mut info) == kResultOk && CStr::from_ptr(info.subCategories.as_ptr()).to_string_lossy().split('|').any(|s| s == "Instrument") {
            found.push(info.cid);
        }
    }
    found
}

/// The maker of each class: IPluginFactory2's own vendor for the class, else the factory's vendor (PFactoryInfo).
pub(crate) unsafe fn vst3_vendors(factory: &ComPtr<IPluginFactory>) -> Vec<(TUID, String)> {
    use vst3::Steinberg::{IPluginFactory2, IPluginFactory2Trait, PClassInfo2, PFactoryInfo};
    let mut info: PFactoryInfo = std::mem::zeroed();
    let maker = if factory.getFactoryInfo(&mut info) == kResultOk { CStr::from_ptr(info.vendor.as_ptr()).to_string_lossy().trim().to_string() } else { String::new() };
    let two = factory.cast::<IPluginFactory2>();
    let mut out = Vec::new();
    for index in 0..factory.countClasses() {
        let mut own = String::new();
        let mut cid: Option<TUID> = None;
        if let Some(two) = &two {
            let mut info2: PClassInfo2 = std::mem::zeroed();
            if two.getClassInfo2(index, &mut info2) == kResultOk {
                own = CStr::from_ptr(info2.vendor.as_ptr()).to_string_lossy().trim().to_string();
                cid = Some(info2.cid);
            }
        }
        if cid.is_none() {
            let mut plain: PClassInfo = std::mem::zeroed();
            if factory.getClassInfo(index, &mut plain) == kResultOk {
                cid = Some(plain.cid);
            }
        }
        if let Some(cid) = cid {
            out.push((cid, if own.is_empty() { maker.clone() } else { own }));
        }
    }
    out
}

/// Issue #48: a VST3 target as the scan lists it: the module, and `#<n>` for the n-th of its audio classes when the
/// module holds several (one module can be a whole suite); a bare path is the module's first.
pub(crate) fn vst3_target(path: &Path) -> (PathBuf, Option<usize>) {
    let text = path.to_string_lossy();
    if let Some((module, n)) = text.rsplit_once('#') {
        if let Ok(n) = n.parse::<usize>() {
            return (PathBuf::from(module), Some(n));
        }
    }
    (path.to_path_buf(), None)
}

/// The class a target names: its `#<n>`; without one, the first instrument class for an instrument, else the first
/// audio class (what every bare path meant before, so saved sessions keep their plug-in).
pub(crate) unsafe fn vst3_class(factory: &ComPtr<IPluginFactory>, path: &Path, instrument: bool) -> Option<TUID> {
    let effects = vst3_effects(factory);
    match vst3_target(path).1 {
        Some(n) => effects.get(n).map(|e| e.0),
        None if instrument => vst3_instruments(factory).first().copied().or_else(|| effects.first().map(|e| e.0)),
        None => effects.first().map(|e| e.0),
    }
}

/// A plug-in file as it is now: its format, size, date (ms) and path. A bundle counts the files in its own folder, in
/// Contents and in Contents' folders but Resources, so a new binary inside it is a new stamp.
fn stamp(format: &str, path: &Path) -> String {
    fn count(dir: &Path, depth: usize, size: &mut u64, newest: &mut u128) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let inside = if depth == 0 { entry.file_name() == "Contents" } else { depth == 1 && entry.file_name() != "Resources" };
                if inside {
                    count(&path, depth + 1, size, newest);
                }
            } else {
                add(&path, size, newest);
            }
        }
    }
    fn add(path: &Path, size: &mut u64, newest: &mut u128) {
        let Ok(meta) = std::fs::metadata(path) else { return };
        *size += meta.len();
        let date = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis());
        *newest = date.max(*newest);
    }
    let (mut size, mut newest) = (0, 0);
    if path.is_dir() {
        count(path, 0, &mut size, &mut newest);
    } else {
        add(path, &mut size, &mut newest);
    }
    format!("{format} {size} {newest} {}", path.to_string_lossy())
}

/// Every plugin found under `dirs`, one JSON object each: format, path, id and name, or the reason it could not be read,
/// given to `tell` as each file is done, so a reader that stops waiting keeps what came before.
/// Each file is read by a process of its own (`fwhost scan-one`), so one plug-in that crashes or hangs while it is
/// read is listed with that reason and every other plug-in is still found; the same file reached twice is read once.
/// With `known`, the stamps of files read before, each file is first told as `{"file": its stamp, "known": whether it is
/// among them}`, and a known one is not read again.
pub fn scan(dirs: &[PathBuf], known: Option<&std::collections::HashSet<String>>, tell: &mut dyn FnMut(&[String])) {
    let mut found = Vec::new();
    for dir in dirs {
        find(dir, &mut found, 0);
    }
    let mut seen = std::collections::HashSet::new();
    found.retain(|(_, path)| seen.insert(std::fs::canonicalize(path).unwrap_or_else(|_| path.clone())));
    let me = std::env::current_exe().ok();
    for (format, path) in found {
        if let Some(known) = known {
            let stamp = stamp(format, &path);
            let read = known.contains(&stamp);
            tell(&[format!("{{\"file\": \"{}\", \"known\": {read}}}", json(&stamp))]);
            if read {
                continue;
            }
        }
        match &me {
            Some(exe) if std::env::var_os("FWHOST_SCAN_INLINE").is_none() => {
                let got = scan_isolated(exe, format, &path, false);
                if cfg!(target_os = "linux") && got.iter().any(|e| e.contains(EXECSTACK_REFUSED)) {
                    tell(&execstack_retry(exe, format, &path));
                } else {
                    tell(&got);
                }
            }
            _ => tell(&scan_one(format, &path)),
        }
    }
    let units: Vec<String> = crate::au::list().into_iter().map(|(id, name)| format!("{{\"format\": \"au\", \"path\": \"{}\", \"id\": \"{}\", \"name\": \"{}\"}}", json(&id), json(&id), json(&name))).collect();
    tell(&units);
}

/// How the system's dynamic loader words its refusal of a library that asks for an executable stack (glibc 2.41 and
/// later refuse it once a program runs), and the tunable that lets a process started with it give one.
pub const EXECSTACK_REFUSED: &str = "cannot enable executable stack";
pub const EXECSTACK_TUNABLE: &str = "glibc.rtld.execstack=2";

/// GLIBC_TUNABLES for a helper that allows an executable stack: the environment's own tunables, then this one.
pub fn execstack_tunables() -> String {
    match std::env::var("GLIBC_TUNABLES") {
        Ok(own) if !own.is_empty() => format!("{own}:{EXECSTACK_TUNABLE}"),
        _ => EXECSTACK_TUNABLE.to_string(),
    }
}

/// A plug-in the system refused for its executable stack, read again by a reader started with one allowed, unless the
/// helper is turned off (FORMWAV_EXECSTACK_HELPER=0). Its entries are marked `"execstack": true`, so the engine starts
/// every later helper for it the same way; formwav's own processes keep the protection. When the helper is off, or it
/// fails too, the entry says why in plain words.
fn execstack_retry(exe: &Path, format: &str, path: &Path) -> Vec<String> {
    let p = json(&path.to_string_lossy());
    let said = |why: &str, detail: &str| vec![format!("{{\"format\": \"{format}\", \"path\": \"{p}\", \"execstack\": true, \"error\": \"{}{detail}\"}}", json(why))];
    let needs = "it needs an executable stack, which this system's C library (glibc 2.41 or later) no longer gives a plug-in once a program runs";
    if std::env::var("FORMWAV_EXECSTACK_HELPER").is_ok_and(|v| v == "0") {
        return said(&format!("{needs}; turn on Preferences, Plugins and Extensions, Load plug-ins that need an executable stack in a helper, to load it in a separate helper process"), "");
    }
    let again = scan_isolated(exe, format, path, true);
    if let Some(failed) = again.iter().find_map(|e| escaped_field(e, "error")) {
        return said(&format!("{needs}, and the helper process started to allow one could not load it either: "), &failed);
    }
    again.into_iter().map(|e| e.replacen('{', "{\"execstack\": true, ", 1)).collect()
}

/// A string field of one of the scan's JSON entries, as it is written there (still escaped, so it can be placed in
/// another JSON string as it is): read up to its closing quote, a quote after a backslash being part of the text.
fn escaped_field(entry: &str, name: &str) -> Option<String> {
    let key = format!("\"{name}\": \"");
    let start = entry.find(&key)? + key.len();
    let mut escaped = false;
    for (at, c) in entry[start..].char_indices() {
        match c {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            '"' => return Some(entry[start..start + at].to_string()),
            _ => {}
        }
    }
    None
}

/// One file read by a child `fwhost scan-one`, at most SCAN_ONE_SECONDS; a crash or a hang becomes the file's reason.
/// `execstack`: the child is started with an executable stack allowed (execstack_retry).
fn scan_isolated(exe: &Path, format: &str, path: &Path, execstack: bool) -> Vec<String> {
    const SCAN_ONE_SECONDS: u64 = 30;
    let p = json(&path.to_string_lossy());
    let failed = |why: &str| vec![format!("{{\"format\": \"{format}\", \"path\": \"{p}\", \"error\": \"{}\"}}", json(why))];
    let mut command = std::process::Command::new(exe);
    if execstack {
        command.env("GLIBC_TUNABLES", execstack_tunables());
    }
    let child = command.args(["scan-one", format]).arg(path).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn();
    let Ok(mut child) = child else { return failed("the plugin host could not start a reader") };
    let mut stdout = child.stdout.take();
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(out) = stdout.as_mut() {
            use std::io::Read;
            let _ = out.read_to_string(&mut text);
        }
        text
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(SCAN_ONE_SECONDS);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let text = reader.join().unwrap_or_default();
    match status {
        None => failed("the plugin did not answer within 30 seconds while it was read"),
        Some(s) if !s.success() && text.trim().is_empty() => failed("the plugin crashed while it was read; formwav is unaffected"),
        _ => text.lines().map(|l| l.trim().trim_start_matches('[').trim_end_matches(']').trim_end_matches(',')).filter(|l| l.starts_with('{')).map(str::to_string).collect(),
    }
}

/// One plugin file's entries (a CLAP bundle's plug-ins each, a VST3 module's classes, a LADSPA library's plug-ins).
pub fn scan_one(format: &str, path: &Path) -> Vec<String> {
    let mut out = Vec::new();
    {
        let path = path.to_path_buf();
        let p = json(&path.to_string_lossy());
        if format == "ladspa" {
            // AU-41: a library holds many plugins, each listed and addressed as <library>#<index>
            match crate::ladspa::describe(&path) {
                Ok(list) => out.extend(list.into_iter().map(|(i, label, name)| format!("{{\"format\": \"ladspa\", \"path\": \"{p}#{i}\", \"id\": \"{}\", \"name\": \"{}\"}}", json(&label), json(&name)))),
                Err(e) => out.push(format!("{{\"format\": \"ladspa\", \"path\": \"{p}\", \"error\": \"{}\"}}", json(&e))),
            }
            return out;
        }
        let described: Result<Vec<(String, String, bool, u32, String)>, String> = unsafe {
            match format {
                "clap" => clap_open(&path).and_then(|(lib, entry)| {
                    let factory = ((*entry).get_factory.ok_or("no get_factory")?)(CLAP_PLUGIN_FACTORY_ID.as_ptr()) as *const clap_plugin_factory;
                    let mut list = Vec::new();
                    if !factory.is_null() {
                        for i in 0..((*factory).get_plugin_count.ok_or("no count")?)(factory) {
                            let d = ((*factory).get_plugin_descriptor.ok_or("no descriptors")?)(factory, i);
                            if !d.is_null() {
                                // PT-15: an instrument says so among its features (a null-terminated list)
                                let mut instrument = false;
                                let mut f = (*d).features;
                                while !f.is_null() && !(*f).is_null() {
                                    instrument |= CStr::from_ptr(*f).to_bytes() == b"instrument";
                                    f = f.add(1);
                                }
                                let vendor = if (*d).vendor.is_null() { String::new() } else { CStr::from_ptr((*d).vendor).to_string_lossy().trim().to_string() };
                                list.push((CStr::from_ptr((*d).id).to_string_lossy().into_owned(), CStr::from_ptr((*d).name).to_string_lossy().into_owned(), instrument, i, vendor));
                            }
                        }
                    }
                    ((*entry).deinit.ok_or("no deinit")?)();
                    drop(lib);
                    Ok(list)
                }),
                _ => vst3_open(&path).map(|(lib, factory)| {
                    let instruments = vst3_instruments(&factory);
                    let vendors = vst3_vendors(&factory);
                    let list = vst3_effects(&factory).into_iter().enumerate().map(|(i, (cid, name))| {
                        let vendor = vendors.iter().find(|(c, _)| *c == cid).map(|(_, v)| v.clone()).unwrap_or_default();
                        (cid.iter().map(|b| format!("{:02X}", *b as u8)).collect(), name, instruments.contains(&cid), i as u32, vendor)
                    }).collect();
                    drop(factory);
                    vst3_close(lib);
                    list
                }),
            }
        };
        match described {
            Ok(list) => out.extend(list.into_iter().map(|(id, name, instrument, i, vendor)| format!("{{\"format\": \"{format}\", \"path\": \"{p}{}\", \"id\": \"{}\", \"name\": \"{}\", \"vendor\": \"{}\"{}}}", if i == 0 { String::new() } else { format!("#{i}") }, json(&id), json(&name), json(&vendor), if instrument { ", \"instrument\": true" } else { "" }))),
            Err(e) => out.push(format!("{{\"format\": \"{format}\", \"path\": \"{p}\", \"error\": \"{}\"}}", json(&e))),
        }
    }
    out
}

/// Runs `input` (mono becomes both sides; beyond two channels, the first two) through the plugin's first audio effect,
/// in blocks of BLOCK frames with its clock advancing, followed by `tail_s` seconds of silence so reverbs and delays
/// can ring out; returns stereo.
/// S17: with automation (frame, id, value events, CLAP only), a saved state loaded into the plugin before it
/// starts, and its state saved after it stops into `state_out` (CLAP only; other formats refuse either).
#[allow(clippy::too_many_arguments)]
pub fn process_with(format: &str, plugin: &Path, input: &Audio, tail_s: f64, values: &[(u32, f64)], automation: &[(u64, u32, f64)], state_in: Option<&[u8]>, state_out: Option<&mut Vec<u8>>) -> Result<Audio, String> {
    if format != "clap" && format != "vst3" && (!automation.is_empty() || state_in.is_some() || state_out.is_some()) {
        return Err(format!("automation and saved state are hosted for CLAP and VST3 plugins only, not {format}"));
    }
    if format == "ladspa" {
        return crate::ladspa::process(plugin, input, tail_s, values);
    }
    let rate = input.rate;
    let frames = input.channels.first().map_or(0, |c| c.len());
    let total = frames + (tail_s.max(0.0) * rate as f64) as usize;
    let side = |c: usize| {
        let mut v = input.channels[c.min(input.channels.len() - 1)].clone();
        v.resize(total, 0.0);
        v
    };
    let (left, right) = (side(0), side(1));
    let mut out = vec![vec![0f32; total], vec![0f32; total]];
    unsafe {
        match format {
            "clap" => clap_process(plugin, rate, &left, &right, &mut out, values, automation, state_in, state_out)?,
            "vst3" => vst3_process(plugin, rate, &left, &right, &mut out, values, automation, state_in, state_out)?,
            "au" => crate::au::process(&plugin.to_string_lossy(), rate, &left, &right, &mut out, values)?,
            other => return Err(format!("unknown plugin format {other}")),
        }
    }
    Ok(Audio { rate, channels: out })
}

#[allow(clippy::too_many_arguments)]
unsafe fn clap_process(path: &Path, rate: u32, left: &[f32], right: &[f32], out: &mut [Vec<f32>], values: &[(u32, f64)], automation: &[(u64, u32, f64)], state_in: Option<&[u8]>, state_out: Option<&mut Vec<u8>>) -> Result<(), String> {
    let param_events = crate::params::ClapEvents::new(values).with_automation(automation);
    // a bundle's other plugins by index, `file.clap#1`, as LADSPA libraries are named (RX-67: formwav's bundle holds two)
    let text = path.to_string_lossy();
    let (path, index) = match text.rsplit_once('#') {
        Some((file, n)) if n.parse::<u32>().is_ok() => (Path::new(file).to_path_buf(), n.parse::<u32>().unwrap_or(0)),
        _ => (path.to_path_buf(), 0),
    };
    let (lib, entry) = clap_open(&path)?;
    let factory = ((*entry).get_factory.ok_or("no get_factory")?)(CLAP_PLUGIN_FACTORY_ID.as_ptr()) as *const clap_plugin_factory;
    if factory.is_null() {
        return Err("no plugin factory".into());
    }
    let desc = ((*factory).get_plugin_descriptor.ok_or("no descriptors")?)(factory, index);
    if desc.is_null() {
        return Err("the file holds no plugin".into());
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
        request_callback: Some(crate::host_request),
    });
    let plugin = ((*factory).create_plugin.ok_or("no create")?)(factory, &*host, (*desc).id);
    if plugin.is_null() || !((*plugin).init.ok_or("no init")?)(plugin) {
        return Err("the plugin would not initialise".into());
    }
    let state_ext = ((*plugin).get_extension.ok_or("no get_extension")?)(plugin, clap_sys::ext::state::CLAP_EXT_STATE.as_ptr()) as *const clap_sys::ext::state::clap_plugin_state;
    if state_in.is_some() && state_ext.is_null() {
        return Err("the plugin keeps no state".into());
    }
    if let Some(bytes) = state_in {
        let mut reader = crate::params::StateReader { bytes, at: 0 };
        let stream = clap_sys::stream::clap_istream { ctx: &mut reader as *mut crate::params::StateReader as *mut c_void, read: Some(crate::params::state_read) };
        if !((*state_ext).load.ok_or("no state load")?)(plugin, &stream) {
            return Err("the plugin refused the saved state".into());
        }
    }
    if !((*plugin).activate.ok_or("no activate")?)(plugin, rate as f64, 1, BLOCK as u32) || !((*plugin).start_processing.ok_or("no start_processing")?)(plugin) {
        return Err("the plugin would not start".into());
    }
    let in_events = clap_input_events { ctx: &param_events as *const crate::params::ClapEvents as *mut c_void, size: Some(crate::params::clap_events_size), get: Some(crate::params::clap_events_get) };
    let out_events = clap_output_events { ctx: ptr::null_mut(), try_push: Some(crate::no_events_push) };
    // Latency compensation: a plugin that reports latency outputs that much later, so it runs that many frames of
    // silence past the end and the output is taken from that point, lining up sample for sample with the input.
    let latency_ext = ((*plugin).get_extension.ok_or("no get_extension")?)(plugin, clap_sys::ext::latency::CLAP_EXT_LATENCY.as_ptr()) as *const clap_sys::ext::latency::clap_plugin_latency;
    let latency = latency_ext.as_ref().and_then(|e| e.get).map_or(0, |get| get(plugin) as usize);
    let (mut padded_l, mut padded_r) = (left.to_vec(), right.to_vec());
    padded_l.resize(left.len() + latency, 0.0);
    padded_r.resize(right.len() + latency, 0.0);
    let (left, right) = (&padded_l[..], &padded_r[..]);
    let mut wet = vec![vec![0f32; left.len()]; 2];
    let (o0, o1) = (wet[0].as_mut_ptr(), wet[1].as_mut_ptr());
    let mut pos = 0;
    while pos < left.len() {
        let n = BLOCK.min(left.len() - pos);
        param_events.block(pos as u64, n as u64);
        let mut in_ptrs = [left.as_ptr().add(pos) as *mut f32, right.as_ptr().add(pos) as *mut f32];
        let mut out_ptrs = [o0.add(pos), o1.add(pos)];
        let in_buf = clap_audio_buffer { data32: in_ptrs.as_mut_ptr(), data64: ptr::null_mut(), channel_count: 2, latency: 0, constant_mask: 0 };
        let mut out_buf = clap_audio_buffer { data32: out_ptrs.as_mut_ptr(), data64: ptr::null_mut(), channel_count: 2, latency: 0, constant_mask: 0 };
        let process = clap_process {
            steady_time: pos as i64,
            frames_count: n as u32,
            transport: ptr::null(),
            audio_inputs: &in_buf,
            audio_outputs: &mut out_buf,
            audio_inputs_count: 1,
            audio_outputs_count: 1,
            in_events: &in_events,
            out_events: &out_events,
        };
        if ((*plugin).process.ok_or("no process")?)(plugin, &process) == CLAP_PROCESS_ERROR {
            return Err(format!("the plugin failed at frame {pos}"));
        }
        param_events.live.set(false);
        pos += n;
    }
    for (channel, dst) in out.iter_mut().enumerate() {
        let len = dst.len();
        dst.copy_from_slice(&wet[channel][latency..latency + len]);
    }
    ((*plugin).stop_processing.ok_or("no stop_processing")?)(plugin);
    ((*plugin).deactivate.ok_or("no deactivate")?)(plugin);
    if let Some(saved) = state_out.filter(|_| !state_ext.is_null()) {
        saved.clear();
        let stream = clap_sys::stream::clap_ostream { ctx: saved as *mut Vec<u8> as *mut c_void, write: Some(crate::params::state_write) };
        if !((*state_ext).save.ok_or("no state save")?)(plugin, &stream) {
            return Err("the plugin would not save its state".into());
        }
    }
    ((*plugin).destroy.ok_or("no destroy")?)(plugin);
    ((*entry).deinit.ok_or("no deinit")?)();
    drop(lib);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
unsafe fn vst3_process(path: &Path, rate: u32, left: &[f32], right: &[f32], out: &mut [Vec<f32>], values: &[(u32, f64)], automation: &[(u64, u32, f64)], state_in: Option<&[u8]>, state_out: Option<&mut Vec<u8>>) -> Result<(), String> {
    let changes = ComWrapper::new(crate::params::Vst3Changes::new(values).with_automation(automation));
    let changes_ptr = changes.to_com_ptr::<vst3::Steinberg::Vst::IParameterChanges>().ok_or("parameter changes")?;
    let (lib, factory) = vst3_open(path)?;
    let cid = vst3_class(&factory, path, false).ok_or("the module holds no audio effect")?;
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
    if let Some(bytes) = state_in {
        let stream = ComWrapper::new(crate::params::MemStream::new(bytes.to_vec()));
        let stream_ptr = stream.to_com_ptr::<vst3::Steinberg::IBStream>().ok_or("state stream")?;
        if component.setState(stream_ptr.as_ptr()) != kResultOk {
            return Err("the plugin refused the saved state".into());
        }
    }
    let processor = component.cast::<IAudioProcessor>().ok_or("the component is not an audio processor")?;
    let (mut ins, mut outs) = ([SpeakerArr::kStereo], [SpeakerArr::kStereo]);
    processor.setBusArrangements(ins.as_mut_ptr(), 1, outs.as_mut_ptr(), 1);
    component.activateBus(MediaTypes_::kAudio as i32, BusDirections_::kInput as i32, 0, 1);
    component.activateBus(MediaTypes_::kAudio as i32, BusDirections_::kOutput as i32, 0, 1);
    let mut setup = ProcessSetup { processMode: ProcessModes_::kOffline as i32, symbolicSampleSize: SymbolicSampleSizes_::kSample32 as i32, maxSamplesPerBlock: BLOCK as i32, sampleRate: rate as f64 };
    if processor.setupProcessing(&mut setup) != kResultOk || component.setActive(1) != kResultOk {
        return Err("the processor would not set up or activate".into());
    }
    processor.setProcessing(1);
    // Latency compensation, as for CLAP: run the reported latency past the end and take the output from there.
    let latency = processor.getLatencySamples() as usize;
    let (mut padded_l, mut padded_r) = (left.to_vec(), right.to_vec());
    padded_l.resize(left.len() + latency, 0.0);
    padded_r.resize(right.len() + latency, 0.0);
    let (left, right) = (&padded_l[..], &padded_r[..]);
    let mut wet = vec![vec![0f32; left.len()]; 2];
    let (o0, o1) = (wet[0].as_mut_ptr(), wet[1].as_mut_ptr());
    let mut pos = 0;
    let mut failed = None;
    while pos < left.len() {
        let n = BLOCK.min(left.len() - pos);
        changes.block(pos as u64, n as u64);
        let mut in_ptrs = [left.as_ptr().add(pos) as *mut f32, right.as_ptr().add(pos) as *mut f32];
        let mut out_ptrs = [o0.add(pos), o1.add(pos)];
        let mut in_bus = AudioBusBuffers { numChannels: 2, silenceFlags: 0, __field0: AudioBusBuffers__type0 { channelBuffers32: in_ptrs.as_mut_ptr() } };
        let mut out_bus = AudioBusBuffers { numChannels: 2, silenceFlags: 0, __field0: AudioBusBuffers__type0 { channelBuffers32: out_ptrs.as_mut_ptr() } };
        let mut data = ProcessData {
            processMode: ProcessModes_::kOffline as i32,
            symbolicSampleSize: SymbolicSampleSizes_::kSample32 as i32,
            numSamples: n as i32,
            numInputs: 1,
            numOutputs: 1,
            inputs: &mut in_bus,
            outputs: &mut out_bus,
            inputParameterChanges: if changes.any() { changes_ptr.as_ptr() } else { ptr::null_mut() },
            outputParameterChanges: ptr::null_mut(),
            inputEvents: ptr::null_mut(),
            outputEvents: ptr::null_mut(),
            processContext: ptr::null_mut(),
        };
        if processor.process(&mut data) != kResultOk {
            failed = Some(pos);
            break;
        }
        changes.live.set(false);
        pos += n;
    }
    for (channel, dst) in out.iter_mut().enumerate() {
        let len = dst.len();
        dst.copy_from_slice(&wet[channel][latency..latency + len]);
    }
    processor.setProcessing(0);
    component.setActive(0);
    if let Some(saved) = state_out {
        let stream = ComWrapper::new(crate::params::MemStream::new(Vec::new()));
        let stream_ptr = stream.to_com_ptr::<vst3::Steinberg::IBStream>().ok_or("state stream")?;
        if component.getState(stream_ptr.as_ptr()) != kResultOk {
            return Err("the plugin would not save its state".into());
        }
        *saved = stream.bytes.borrow().clone();
    }
    component.terminate();
    drop(processor);
    drop(component);
    drop(factory);
    vst3_close(lib);
    match failed {
        Some(at) => Err(format!("the plugin failed at frame {at}")),
        None => Ok(()),
    }
}
