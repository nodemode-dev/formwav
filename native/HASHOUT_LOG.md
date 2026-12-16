# HASHOUT_LOG · native · formwav

Living log of all comment content, explainers, rationale, TODOs and removed code for the Rust side. Source files stay comment-free per dev-rules `sub-skills/hashout-log/SUB-SKILL.md`; everything they would have said lives here. Read this first, then edit code surgically.

Current build version: v2.47.0
Last updated: 2026-12-16 · v2.47.0, issue #59. formwav-host/src/vst3_msg.rs, main.rs: IHostApplication::createInstance makes the IMessage and IAttributeList a VST3 plug-in's controller and processor send each other, which fwhost answered with kNotImplemented; DISTRHO's VST3 editors asserted (`res == V3_TRUE`, `message != nullptr` in DistrhoUIVST3.cpp) and could not reach their processor (#vst3-messages)
Last updated: 2026-12-15 · v2.46.0, plug-in loading on Linux from a Discord report (screenshots of Surge, the envelope follower and B.Shapr with CV, ZLFO, Vex, Vital, Gridline Suite and Mini, Cardinal and ProM). formwav-lv2/fwlv2.c: lv2:CVPort is a kind of its own (CV_IN, CV_OUT); an input gets a block holding its value in every frame (cv_block) and is listed among the controls with "cv": true, so the Inspector sets it like a control and port=value reaches it; an output gets a block nothing reads. Before, port 0 of blop's ADSR and 13 more of the 45 LV2 plug-ins installed here were "of a kind formwav does not host"; now none of the 45 is refused (blop, zam-plugins, bshapr, dpf-plugins on Ubuntu 24.04; the reporter's own plug-ins were not available). buf-size: fixedBlockLength and powerOf2BlockLength are provided and offered only to a plug-in that names either (wants_fixed, fixed_features), with nominalBlockLength and sequenceSize among the options (blocks_for sets min = max = nominal for such a plug-in). run and instrument then run every block whole, the input after the file's end padded with silence and only the file's frames written; run's --block is raised to a power of two. live queues what arrives and runs blocks of LIVE_FIXED (512) frames, MIDI events moved to their place in the queue, and answers one block later, which the latency word at the start includes, so the engine lines it up. Checked with blop's amp in a scratch bundle that requires fixedBlockLength: origin/main refuses it ("needs the host feature ...fixedBlockLength"); a 48 333-frame file through --block 1000 renders at block 1024 and equals the plain plug-in's render byte for byte; live with chunks of 300, 700, 1024, 77, 2000 and 899 frames answers latency 512 and the input delayed by 512 frames to within 3e-8. formwav-dsp/src/plugin.rs binary() and formwav-host/src/offline.rs clap_binary(): a CLAP bundle folder without Contents/MacOS gives the .so named after it, else the first .so in it by name (Linux CLAP folders hold the library directly); checked with fwhost scan-one on a scratch Cardinal.clap folder holding a .so (found, then refused for having no clap_entry) and an empty one ("has no binary (no Contents/MacOS, and no .so in the folder)"). formwav-host/src/offline.rs scan(): on Linux an entry refused with "cannot enable executable stack" (glibc 2.41 and later refuse a library that asks for one once a program runs) is read again by a scan-one started with GLIBC_TUNABLES=glibc.rtld.execstack=2 added to the environment's own tunables (execstack_retry, execstack_tunables); found that way, its entries carry "execstack": true and the engine starts every later fwhost for it the same way. FORMWAV_EXECSTACK_HELPER=0 (the setting off) skips the retry and says how to turn it on; a retry that fails too says both. Not reproducible here: this machine's glibc is 2.39, which does not refuse.
Last updated: 2026-12-14 · v2.45.4, issue #56: on a Linux system with PipeWire (pipewire-alsa installed), native output failed with "ALSA function 'snd_pcm_open' failed with error 'No such device or address (6)'", and choosing another device did not help. Native output opened only cpal's ALSA host, through the libasound the engine carries; when that library's configuration does not reach the system's sound server (a bundled libasound looks for its plug-ins and configuration where the build machine kept them), its "default" names a card that is absent or held, and every hw device is held by the server. formwav-dsp/Cargo.toml: the native feature turns on cpal's pulseaudio feature, a client of the sound server's own protocol written in Rust (the pulseaudio crate, MIT; it brings byteorder, enum-primitive-derive, futures and mio, all MIT or Apache-2.0 or Unlicense), which PipeWire's pipewire-pulse also serves, so the stream reaches the server over its socket without libasound; nothing new is linked, and macOS and Windows build nothing more (the feature names Linux-only dependencies). formwav-dsp/src/native.rs: hosts() lists the default host (the sound server's when it answers, cpal::default_host) and, on Linux when that is not ALSA, ALSA's devices behind "ALSA: ". default_candidates() is the system default tried in order: each host's default output, then the ALSA PCMs "pipewire", "pulse" and "sysdefault" when ALSA lists them; NativeOutput::open tries each until one opens, and the error names every attempt ("no output device would open (...); the browser output still plays"). A named device that is gone says to choose Native, system default. named_device() is the old lookup by name, moved out unchanged. start_stream() is the old stream set-up, moved out, with two changes: stream_format() writes 32-bit float whenever the device takes it at the rate and channel count (a sound server's default can be 24-bit), and I24, U16, U8 and F64 devices are written too; and a device on the sound server gets a fixed period of rate/50 frames (20 ms, 256 to 4096): given no size, the server kept seconds queued and the stream stalled after its first fill (measured: 65536 frames, then no movement for 1.4 s). Checked here, Linux x86_64 with PulseAudio 16 on a null sink and an ALSA default pointed at a card that does not exist: with no sound server, the open fails naming both attempts; with the server reachable, the default opens "Null Output", the device list starts with the server's sinks and lists ALSA's behind "ALSA: ", a named open works, and a 3 s 24-bit 48 kHz stereo WAV plays (position 113280 frames after 3 s, peak 0.5, the tone's level; the first audio comes about 1.4 s after play, as with the system's own client on this null sink). The pure-Rust client finds the server through PULSE_SERVER, PULSE_RUNTIME_PATH or XDG_RUNTIME_DIR, which a desktop session sets. Not run: a real PipeWire desktop, CachyOS, the AppImage. cargo test (10 suites) and clippy with the native feature report nothing in native.rs.
Last updated: 2026-12-13 · v2.45.3, the plug-in library names each plug-in's maker (#plugin-maker). formwav-host/src/offline.rs: scan_one adds "vendor" to every CLAP and VST3 entry: a CLAP descriptor's vendor; for VST3, vst3_vendors(factory) takes each class's own vendor (IPluginFactory2's PClassInfo2) and falls back to the factory's (PFactoryInfo), so a module whose classes name no vendor still shows its maker. formwav-lv2/fwlv2.c: list adds "vendor", lilv_plugin_get_author_name (the plug-in's doap:maker). The Gridline Suite scans as 248 entries (124 CLAP, 124 VST3), each "Gridline", and all 325 LV2 plug-ins here report one; the scan of the suite's 400 MB file took under 0.02 s each, so its 30-second limit was not what hid it from a reporter on Discord. AU entries still carry no maker.
Last updated: 2026-12-12 · v2.45.2, gather_macos_libs also resolves @rpath libraries in MacPorts' /opt/local/lib (#pkgconfig-macos)
Last updated: 2026-12-12 · v2.45.1, fwnyq and fwvamp find libsndfile and portaudio through pkg-config, so the Intel Mac build uses MacPorts' copies (#pkgconfig-macos)
Last updated: 2026-12-11 · v2.45.0, issue #48 with the reporter's own plug-ins (Zebralette 3, Surge XT, Odin2, Vitalium, Helm, Noize Mak3r, OB-Xd, Plasma, and the Gridline Suite: 124 plug-ins in one CLAP file and one VST3 module). formwav-host/src/offline.rs: vst3_target(path) reads `<module>#<n>`, the n-th audio class of a module that holds several, and vst3_class(factory, path, instrument) picks the class (its #n; else, as every bare path meant before, the first instrument class for an instrument and the first audio class otherwise); vst3_open opens the module without the suffix; scan_one lists a module's classes as path, path#1, path#2 as CLAP bundles already were. Before, all 124 Gridline VST3 entries had one path, so the app could only ever load Tercet (or Parametric EQ as an effect). vst3_process, params.rs vst3_list, instrument.rs render_vst3, live.rs Vst3Session and editors.rs edit_vst3 choose through vst3_class; main.rs's instrument command recognises a VST3 module with its #n. editors.rs: the VST3 editor's window is titled "<plug-in> (formwav)", as CLAP and LV2 ones are (it was "formwav plug-in editor (VST3)"); after a person's resize, the size checkSizeConstraint settled on is given back to the window (Surge XT and Vitalium keep their proportions and left a strip of up to 16 px empty). editor.rs (Linux CLAP) and editors.rs run() (VST3), through window.rs drawn_in(): while the editor is open, the size of the largest window it shows inside ours is read every 250 ms, and one it keeps for two reads in a row is given to our window; no read for 750 ms after the editor asks for a size or a person resizes (its own window follows a moment later: DCO Synth asks for 548 x 481 and its window is still 548 x 260 for a few hundred ms, which an earlier version took and shrank back to). Zebralette 3 answers get_size 1200 x 600 before set_parent and draws 1550 x 930 after it with no request_resize, so its editor was cut off (the issue's report); Gridline's Membrane Pad (VST3) answers 556 x 181 and draws 556 x 260, and its Pocket Synth and Membrane Pad (CLAP) answer adjust_size with a height under the 260 they keep. Asking get_size again after show was tried first and dropped: Gridline's CLAP editors answer it at twice their drawn size once shown (816 x 520 for a 408 x 260 view). Checked under Xvfb and openbox with every editor opened, measured, resized and closed (state returned) and every instrument and effect rendered through the engine; the Gridline CLAP and VST3 renders agree class for class. The version: formwav-dsp's Cargo.toml and the three lockfiles that name it.
Last updated: 2026-12-11 · v2.44.0, issue #48. formwav-lv2/fwlv2.c: list marks an editor for an X11 UI or an external one (KX_EXTERNAL_UI_WIDGET, the kxstudio external-ui Widget, and LV2_EXTERNAL_UI_WIDGET, ui:external); edit prefers the X11 UI and falls back to an external one. The editor's features: urid map and unmap, options (the block lengths, param:sampleRate and ui:updateRate at 60), instance-access, data-access (the plugin descriptor's extension_data), the ui:idleInterface marker (data NULL, as hosts pass it), ui:portMap (port_of by symbol), ui:portSubscribe and ui:touch (accepted, nothing more), log:log (to stderr), and either ui:parent plus ui:resize (Frame: the display, the frame window, its size and whether the editor asked) or, for an external editor, the external-ui host (ExternalHost: ui_closed sets external_closed; the plugin's title as its human id) under both URIs. Geonkick's editor calls ui:resize without checking for it and segfaulted the helper before (signal 11 under Xvfb). The frame is created, sized and mapped after instantiate: to the size the editor asked through ui:resize, else to its child window's (child_of: the widget if it is a child, else the only child), with WM size hints fixed (min = max) when the UI declares ui:noUserResize as optional or required, else a 64 px minimum. In the loop a ConfigureNotify of the frame at a new size resizes the child and calls the UI's own LV2UI_Resize extension with the UI's handle (the spec's handle for extension data); an external widget is run each turn and hidden on the way out unless it closed itself. formwav-host: main.rs GUI_RESIZE (CLAP request_resize, VST3 resizeView; 0 refused) and MAIN_CALLBACK (request_callback, now host_callback) with take_gui_resize and take_main_callback; host_get_extension also answers clap.log (to stderr, "plugin: "), clap.params (rescan and clear accepted, request_flush a no-op), clap.state (mark_dirty a no-op) and clap.latency (changed a no-op), for plug-ins that call them without a null check. editor.rs (Linux CLAP): can_resize read once; fit() sets the window's size and WM_NORMAL_HINTS (fixed when the editor cannot resize); the size asked before mapping wins over get_size, which LSP answers 0 x 0 until shown (the window was 1 x 1); mapped after set_parent, show and fit; each turn runs on_main_thread when asked and applies a size the editor asked for; a ConfigureNotify at a new size goes through adjust_size and set_size and the window is set to the adjusted size. window.rs (Linux): Window keeps its size, a size the person gave it (moved) and whether it is resizable (free); resize() sets size and hints; pump() records ConfigureNotify. editors.rs: run() hands each turn the size the person gave (Linux) and applies a size the editor asked for; the VST3 view is checked with canResize, the window set to its size and hints, and a given size goes through checkSizeConstraint and onSize; the Cocoa and Win32 CLAP editor runs on_main_thread too (not built here). offline.rs: scan() drops a file reached twice (canonical path) and reads each file through scan_isolated (the binary itself as fwhost scan-one, 30 s, its stdout read on a thread; a crash with no output or a timeout becomes that file's error), FWHOST_SCAN_INLINE keeping the in-process read; scan_one is the old loop body for one file (a LADSPA library returns early) and the AU list moved to scan(). Measured under Xvfb on Ubuntu 24.04 with the distribution's DPF, LSP, x42, AVL, Geonkick, Dragonfly and Yoshimi packages: see the commit bodies. The DPF VST3 editors assert that the host application's createInstance gives no IMessage; they still open. Not done: an IMessage and IAttributeList for VST3 hosts' messages, VST2.
Last updated: 2026-11-10 · v2.26.2 fwhost's JSON escapes control characters (formwav-host/src/offline.rs, params.rs); fwnyq prints a non-finite double as null (formwav-nyquist/fwnyq.c); each plug-in of a CLAP bundle has its own path in the scan and its own controls (formwav-host/src/offline.rs, params.rs); fwhost reads every WAV encoding the core reads (formwav-host/src/wav.rs; #host-fixes-2-26-2). Before: 2026-11-10 · v2.26.1 no native change (the version only). Before: 2026-11-08 · v2.26.0 no native change to the core (the version only). Before: 2026-11-08 · v2.25.0 no native change to the core (the version only; the shell's menu command is in src-tauri/HASHOUT_LOG.md); 2026-11-07 · v2.24.1 no native change (the version only); 2026-11-07 · v2.24.0 no native change (the version only); 2026-11-07 · v2.23.3 no native change (the version only); 2026-11-07 · v2.23.2 no native change (the version only); 2026-11-07 · v2.23.1 no native change (the version only); 2026-11-07 · v2.23.0 no native change (the version only; the demo in demo/ carries a TypeScript equivalent of the operations it shows, not this core); 2026-11-06 · v2.22.4 no native change (the version only); 2026-11-05 · v2.22.3 Nyquist builds on Windows again with MSYS2's GCC: xlisp calls xl_setjmp/xl_longjmp so the UCRT setjmp.h is used as is, and build_fwnyq compiles the C sources as gnu17 (see the entry below); v2.22.2 no native change (the version only, so the Windows build fix in #7 can be released); 2026-11-04 · v2.22.1 no core change (the version only); README in the Form family template (Mackin's #6), merged with main. Before: 2026-11-03 · v2.22.0 no core change (the version only). Before: 2026-10-31 · v2.21.9: no core change (the version only). Before: 2026-10-23 · v2.20.4, the bundle audit: libsndfile (LGPL-2.1) is no longer linked statically on Windows by build_fwnyq, build_fwvamp or build_fwlv2; each links it as a DLL and copies what its .exe loads (ldd, the MSYS2 prefix's DLLs) into its dlls/, which build_windows_app.ps1 gathers into src-tauri/binaries/dlls and tauri.windows.conf.json places beside the helpers with one glob (`binaries/dlls/*.dll` to `./`, which tauri-utils 2.10's resource code maps to the resource root by file name). portaudio (MIT) stays static in fwnyq; -static-libgcc and -static-libstdc++ keep the GCC runtime out. Not built here (no MSYS2). formwav-nyquist/runtime: aud-do-support.lsp (GPL-2.0, the host scripting helpers formwav has no use for) is removed and init.lsp no longer loads it, the second marked change to the 2.4.2 runtime; v2.18.6, PLAN_v13 S17 phase C, formwav-host. instrument.rs render_vst3: a .vst3 module's notes through an IEventList (Vst3Notes, the block's note-on and note-off events at their sample offsets), no audio input, the event bus activated; fwhost instrument picks it by the path's .vst3. offline.rs vst3_instruments reads IPluginFactory2's subcategories (Instrument), and the scan marks those classes instrument, so the engine's instruments() and note tracks offer them. editor.rs edit_clap (fwhost edit clap <plugin> <state-in|-> <state-out> [seconds], unix): the plug-in made, its state loaded, its editor in an X11 toplevel titled with its name (WM_DELETE_WINDOW in WM_PROTOCOLS), driven through the host's TIMERS and FDS as the clap-gui spike drove them, plus standard input, until the window closes (ClientMessage delete or DestroyNotify), a line close or the end of input, or the time; then clap.params flush with no events and clap.state save. Standard input matters: the engine keeps a pipe open and writes close for Done; a caller that leaves input closed ends the run at once ("input closed"). Fixtures: vst3-sine (no input, an event bus, a sine per note from its offset, 2 ms release, IPluginFactory2 giving Instrument|Synth) and clap-knob (a gain kept as eight bytes of state and set by a press or drag at x in its own 240 x 80 X11 window, whose connection it registers with the host's posix-fd-support). Measured: three VST3 notes at frames 24000, 60001 and 100123 sound from the next sample (0.021 ms); under Xvfb the editor's window and the plug-in's child show in xwininfo, an xdotool drag takes the state from 0.9 to 0.25, a render with it plays at exactly 0.25, closing the window ends the run as "window closed". Not done: VST3 editors (a VST3 view's edits come through IComponentHandler and need applying to the component before its state is read), Cocoa and Win32 windows. · v2.18.5, PLAN_v13 S17 phase B and PLAN_v12 C7, formwav-dsp. render.rs, delay compensation everywhere: chain_latency sums a chain's stages; bus_ahead walks a bus's way to the master adding each chain's latency and the master's, so a bus reads its clips that far ahead (a bus into a bus included); the stereo and surround renders read their direct clips ahead by the master chain's latency; mix_one reads a delaying clip chain's clip ahead by its latency (silence past the clip's end) and primes it where the clip starts or, with `prime`, in the first block after a discontinuity. The per-bus priming (bus_primed) gave way to one `primed` flag and Player::prime: before the first block after a seek, a loop's wrap or a changed chain, the whole mix over the span the longest read-ahead covers is played into the pre-roll scratch and dropped (mix_signed plays silence for the part before 0), so every chain has heard what it reads past; with no read-ahead the clips prime themselves instead. Sessions with no delaying stage render unchanged. Buses now run in route order (bus_run, rebuilt by set_bus_out and add_bus: the longest way to the master first, the order added among equals) instead of the order added, and set_bus_out refuses only a loop, so a track's own bus added after the user bus it plays into works (C7). fx.rs: HOSTED (21), the Insert trait (process_block, latency, reset, key) and Hosted, a stage holding one; a copy holds none and passes the signal (the master chain's surround copies); Stage::process runs it as a one-frame block. render.rs add_bus_insert and take_inserts. plugin.rs (feature native, never wasm): ClapInsert hosts a CLAP effect live: the library is loaded once per path and its entry initialised once (LOADED, counted, deinitialised after its last instance); open makes the plug-in, loads the saved state (clap.state), activates it for blocks up to MAX_BLOCK (4096) and reads its latency; process_block starts processing at the first block (the audio thread), copies through preallocated buffers in pieces of up to MAX_BLOCK, sends the values with the first block and passes the signal through if the plug-in will not start or fails; reset calls the plug-in's reset; Drop stops, deactivates, destroys and releases; key() is path, then a hash of the state and values, by which native.rs set_mix takes an instance back after an edit. native.rs: the mix's plugins list (path, state bytes, values), bus stages [21, k, ...]; set_mix makes only the inserts an edit adds, before locking (the installed keys kept beside the player), takes the rest back from the chains, drops the unused after unlocking and returns what could not be made; bus routes (out) are applied now (they had been ignored). python.rs render takes plugins and hosts kind-21 bus stages the same way (an insert that cannot be made fails the render); NativeOutput.set_mix returns the failures and releases the GIL while it works. Measured with a scratch harness: the CLAP gain fixture declaring 1000 samples of latency on a bus lands its clicks on the dry render's samples exactly, and through a second bus with a de-reverb within 9e-8; a seek mid-way matches the straight render exactly; formwav's De-noise live in 256-frame blocks is bit-identical to fwhost process; 150 warm blocks through an insert allocate nothing. The fixture's delay line is a static shared by every instance, so two latent fixture instances in one process garble each other (a fixture limit, not the host's). tests/processors.rs expects the master chain read ahead; tests/buses.rs expects a route to hold whichever bus was added first. · v2.18.4, PLAN_v13 S17 phase A, formwav-host. VST3 gets what CLAP got at v2.18.3: params.rs MemStream is an in-memory IBStream (read, write, seek, tell); vst3_process calls the component's setState after initialize when a state is given and getState after setActive(0) when one is asked for; Vst3Timed is one parameter's automation as an IParamValueQueue whose points are those inside the current block, each at its offset from the block's start, and Vst3Changes lists the first-block values (as before) then the parameters with points in this block (block(), any()); inputParameterChanges is null in a block with nothing to offer. process_with accepts automation and state for CLAP and VST3 and refuses them for the rest. fixtures/vst3-gain (new workspace member) is the vst3 crate's own gain example (0.3.0, examples/gain.rs, MIT OR Apache-2.0, credited in its header) changed twice so the host can be measured: the processor keeps its gain as eight bytes of state, and each gain point takes effect at its own sample offset. Measured (Linux bundle vst3-gain.vst3/Contents/x86_64-linux): with Gain 0.3 saved, a fresh instance given the state renders bit-identical (state 000000403333d33f); a step from 1 to 0.25 at frame 100000 leaves frames 0 to 99999 exactly the dry input and frame 100000 on exactly a quarter of it, so the host's in-block offsets are right to the sample (the CLAP path sets them the same way; no CLAP plug-in here honours them). Before, v2.18.3, PLAN_v13 S17 begun, formwav-host. params.rs: ClapEvents keeps its first-block values and gains timed events (with_automation, block): each block offers the events whose frame falls in it, header.time set to the offset within the block, after the values (CLAP wants a list in time order); parse_automation reads `frame id value` breakpoints and samples each parameter's line every AUTOMATION_STEP (32) frames between them, held after the last; StateReader, state_read and state_write are the clap_istream and clap_ostream over bytes. offline.rs: process_with (process folded into it and removed, its only caller now passing the new arguments) refuses automation or state for any format but CLAP; clap_process loads a given state after init and before activate, calls block() before each process call, and saves the state after deactivate. main.rs: `fwhost process` takes three more optional arguments, an automation file, a state to load and a file to save the state into ("-" for none), and reports automation_events and state_bytes. Measured with formwav's own CLAP bundle (native/formwav-clap, De-noise): a fresh instance given the 23-byte state saved after a Reduction 30 render renders bit-identical to it, the state the same bytes on its way back out; a step from 0 to 40 at frame 100000 is identical to the fixed-0 render up to 99840, the start of the 256-frame block, as this plug-in applies events at its block start (an honouring plug-in would get them at frame 160 of that block; none here does, so the offset is set but not measured at the sample), and the last second equals the fixed-40 render's level, -61.52 dB; a 0 to 40 ramp falls -16.2, -26.1, -38.7 and -52.9 dB second by second. The VST3 path and the ARA and instrument paths are unchanged (ara.rs still builds an empty ClapEvents). v2.18.2: no core change (the release is the renderer panel and two interface fixes; the core's render of the page's own clips message, run in Node through the wasm build, is how the meter defect was told apart from the audio). v2.18.1, PLAN_v13 S16 (surround), the core's part. src/layout.rs is the one table of speaker layouts (ids 0 5.1 and 1 first-order ambisonics as before, 2 to 12 stereo, LCR, quad, 5.0, 6.1, 7.1, 5.1.2, 5.1.4, 7.1.2, 7.1.4, 9.1.6): each channel's name, azimuth, elevation and WAVE mask bit in file order (the bit order of dwChannelMask), positions from ITU-R BS.775 and BS.2051 where a named system exists, and the stereo fold-down per channel built by rule (fronts 1 to their side, centre and sides 0.7071, rear pairs 0.7071 or 0.5 beside a side pair, a back centre and every height channel 0.5, LFE 0); 5.1's fold equals the old Lo = L + 0.7071 C + 0.7071 Ls term for term, so 5.1 folds are bit-identical. src/pan.rs is the panner, now the only copy of the law (the engine's and the page's copies are gone): pairwise constant power on the ear-height ring, a gap wider than 180 degrees (stereo, LCR) clamped to the nearer end, a direction exactly on a speaker given to it alone; spread s = 1 - (1 - divergence) r between the point and an even share, which at divergence 0 is the old r * point + (1 - r) * even; the centre percent moving (1 - t) of C's power equally to the speakers either side; height raising the source onto the top ring by cos and sin of h pi/2; the LFE send as before; ambisonics as foa_gains was. render.rs: the bus is N channels (MAX_CH 16), the master chain copied per channel pair (an odd last channel runs as the left of its pair), set_places takes places and set_place_gains takes gains (the core's tests use the latter), and set_bus_places places a placed track's own bus: in render_surround its output, after its chain, gain and pan, is summed to mono and spread by its gains (its LFE through its own low-pass pair) instead of going to L and R. That closes the defect found at S1, where a placed track with a compressor, echo, gate, reverb or processor played on L and R. Bindings: wasm fw_set_bus_places, fw_set_surround_layout, fw_take_peaks_surround (fw_set_surround_format and fw_take_peaks_51 kept); python render's bus_places argument (last), surround_layouts, surround_channels and place_gains; native mixes' busPlaces. Measured: cargo test passes unchanged in substance (three test calls moved to set_place_gains); 5.1 renders of a tone at C, at Rs and a mix of three places equal the v2.18.0 core within 6e-8; a 7.1.4 fold-down equals its 12 channels times the fold table to -130.9 dB. Before, v2.18.0: no core change (the release is the form family look, the MCP server's open-session tools and the agents' configurations). Before, v2.17.2: no core change (the release is the new app icon). Before, v2.17.1: no core change (the release is the Claude Code dock and an everyday-user pass in the interface and engine). Before, v2.17.0: no core change (comments only: no competing product named; the Nyquist runner's provenance now names the upstream sources and release). Before, v2.16.9: no core change (PLAN_v13 S15's picture is decoded by the page, its proxies made by ffmpeg). v2.16.8: PLAN_v13 S14, written here from the behaviour the study describes. formwav-dsp/src/instruments.rs: a subtractive synth (two polyBLEP oscillators with pitch, detune and mix; a per-voice state-variable low-pass, its cutoff moved up to six octaves either way by its own ADSR; glide from the last note in semitones over a time; velocity sensitivity; sixteen voices, the oldest released one giving way) and a drum synth on the General MIDI map (kick 35 and 36, clap 37 and 39, snare 38 and 40, closed 42 and pedal 44 hats choking the open 46 within 5 ms, six toms, crash 49 and 57, ride 51 and 59; tune, decay and snappy values; noise from a per-hit xorshift seeded by the note and the hit count, so a render repeats; twenty-four voices). One Instrument takes note-on and note-off and adds its voices to a buffer; render() feeds it a clip's notes on their frames, so the live instrument and a rendering are equal sample for sample through uneven blocks (tests/instruments.rs, six tests, 74 in all). render.rs: the live instrument is instruments::Live (the built-in synth or one of these), set_live_instrument keeps a sounding kind's voices; wasm.rs fw_live_instrument; python.rs render_instrument, instrument_params and process_chain (a chain run with its latency read first, then in the render's 128-frame blocks, as a bus's chain runs in an export). v2.16.7: no core change. v2.16.6: no core change (PLAN_v13 S13 is the interface's and the engine's). v2.16.5: no core change (PLAN_v13 S12's demo renders its Keys through render_notes as it is). v2.16.4: no core change (PLAN_v13 S11 is the interface's tempo map; the core plays samples). v2.16.3: buses into buses (formwav-dsp/src/render.rs set_bus_out, bus_outs, bus_in; wasm.rs fw_set_bus_out; python.rs render's bus_outs pairs, default empty). Buses run in the order they were added, so a destination is kept only when it comes after its source; otherwise, or for 0 or an unknown id, the bus plays into the master, which is what makes a loop impossible in the core whatever the document says. A bus's input is its clips plus whatever earlier buses sent into bus_in, summed before its chain; clear_buses clears the outs. tests/buses.rs. Before, v2.16.2: the master volume envelope (formwav-dsp/src/render.rs set_master_envelope, master_ramp; wasm.rs fw_set_master_envelope; python.rs render's master_env, default 0). It is an envelope id from add_envelope, so it is cleared with the others on every load; applied per block after the master chain, in render and in render_surround on all six channels, read at the block's own position so a loop wrapping mid-block is followed; with id 0 nothing runs, so a session without a master lane renders bit for bit as before (tests/master.rs holds both). v2.16.1, v2.16.0, v2.15.5, v2.15.4, v2.15.3, v2.15.2, v2.15.1, v2.15.0, v2.14.7, v2.14.6 and v2.14.5: no change to the core (the version only). v2.14.4: the logarithmic fade and a shape for each fade (src/render.rs `fade_curve`, `fade_shapes`; tests/fades.rs). v2.14.3: no change to the core (the version only). v2.14.2: the true peak, 4x oversampled (src/loudness.rs `true_peak`, `quarter_points`, its entry in src/python.rs; tests/bounce.rs). v2.14.1: a filter's automation on a bus (src/render.rs `add_bus_fx_auto`, `run_bus_chain`), the -3, -4.5 and -6 dB pan laws for a mono source (`law_gains`, `set_pan_law`, `clip_pan`), each processor's gain reduction (`take_reductions`), their entries in src/wasm.rs, src/python.rs and src/native.rs; tests/mixer.rs. v2.14.0: formwav's own studio processors (the formwav-studio crate) run as a processor stage (src/fx.rs `Processor`, kind 20), entries in src/render.rs, src/wasm.rs, src/python.rs and src/native.rs; bus and master chains run stage by stage over a block; tests/processors.rs. v2.13.1: no change to the core (the version only). v2.13.0: the synth's low-pass, in render() and the live instrument alike (src/synth.rs), and its two new parameters through src/python.rs and src/wasm.rs; most stages added since v1.11.0 have no entry in this log
Last updated: 2026-11-11 · v2.26.3 fwhost saves a CLAP plug-in's state only when it keeps one, so stateless CLAP plug-ins render (formwav-host/src/offline.rs; #host-stateless-2-26-3). Before: 2026-11-10 · v2.26.2 fwhost's JSON escapes control characters (formwav-host/src/offline.rs, params.rs); fwnyq prints a non-finite double as null (formwav-nyquist/fwnyq.c); each plug-in of a CLAP bundle has its own path in the scan and its own controls (formwav-host/src/offline.rs, params.rs); fwhost reads every WAV encoding the core reads (formwav-host/src/wav.rs; #host-fixes-2-26-2). Before: 2026-11-10 · v2.26.1 no native change (the version only). Before: 2026-11-08 · v2.26.0 no native change to the core (the version only). Before: 2026-11-08 · v2.25.0 no native change to the core (the version only; the shell's menu command is in src-tauri/HASHOUT_LOG.md); 2026-11-07 · v2.24.1 no native change (the version only); 2026-11-07 · v2.24.0 no native change (the version only); 2026-11-07 · v2.23.3 no native change (the version only); 2026-11-07 · v2.23.2 no native change (the version only); 2026-11-07 · v2.23.1 no native change (the version only); 2026-11-07 · v2.23.0 no native change (the version only; the demo in demo/ carries a TypeScript equivalent of the operations it shows, not this core); 2026-11-06 · v2.22.4 no native change (the version only); 2026-11-05 · v2.22.3 Nyquist builds on Windows again with MSYS2's GCC: xlisp calls xl_setjmp/xl_longjmp so the UCRT setjmp.h is used as is, and build_fwnyq compiles the C sources as gnu17 (see the entry below); v2.22.2 no native change (the version only, so the Windows build fix in #7 can be released); 2026-11-04 · v2.22.1 no core change (the version only); README in the Form family template (Mackin's #6), merged with main. Before: 2026-11-03 · v2.22.0 no core change (the version only). Before: 2026-10-31 · v2.21.9: no core change (the version only). Before: 2026-10-23 · v2.20.4, the bundle audit: libsndfile (LGPL-2.1) is no longer linked statically on Windows by build_fwnyq, build_fwvamp or build_fwlv2; each links it as a DLL and copies what its .exe loads (ldd, the MSYS2 prefix's DLLs) into its dlls/, which build_windows_app.ps1 gathers into src-tauri/binaries/dlls and tauri.windows.conf.json places beside the helpers with one glob (`binaries/dlls/*.dll` to `./`, which tauri-utils 2.10's resource code maps to the resource root by file name). portaudio (MIT) stays static in fwnyq; -static-libgcc and -static-libstdc++ keep the GCC runtime out. Not built here (no MSYS2). formwav-nyquist/runtime: aud-do-support.lsp (GPL-2.0, the host scripting helpers formwav has no use for) is removed and init.lsp no longer loads it, the second marked change to the 2.4.2 runtime; v2.18.6, PLAN_v13 S17 phase C, formwav-host. instrument.rs render_vst3: a .vst3 module's notes through an IEventList (Vst3Notes, the block's note-on and note-off events at their sample offsets), no audio input, the event bus activated; fwhost instrument picks it by the path's .vst3. offline.rs vst3_instruments reads IPluginFactory2's subcategories (Instrument), and the scan marks those classes instrument, so the engine's instruments() and note tracks offer them. editor.rs edit_clap (fwhost edit clap <plugin> <state-in|-> <state-out> [seconds], unix): the plug-in made, its state loaded, its editor in an X11 toplevel titled with its name (WM_DELETE_WINDOW in WM_PROTOCOLS), driven through the host's TIMERS and FDS as the clap-gui spike drove them, plus standard input, until the window closes (ClientMessage delete or DestroyNotify), a line close or the end of input, or the time; then clap.params flush with no events and clap.state save. Standard input matters: the engine keeps a pipe open and writes close for Done; a caller that leaves input closed ends the run at once ("input closed"). Fixtures: vst3-sine (no input, an event bus, a sine per note from its offset, 2 ms release, IPluginFactory2 giving Instrument|Synth) and clap-knob (a gain kept as eight bytes of state and set by a press or drag at x in its own 240 x 80 X11 window, whose connection it registers with the host's posix-fd-support). Measured: three VST3 notes at frames 24000, 60001 and 100123 sound from the next sample (0.021 ms); under Xvfb the editor's window and the plug-in's child show in xwininfo, an xdotool drag takes the state from 0.9 to 0.25, a render with it plays at exactly 0.25, closing the window ends the run as "window closed". Not done: VST3 editors (a VST3 view's edits come through IComponentHandler and need applying to the component before its state is read), Cocoa and Win32 windows. · v2.18.5, PLAN_v13 S17 phase B and PLAN_v12 C7, formwav-dsp. render.rs, delay compensation everywhere: chain_latency sums a chain's stages; bus_ahead walks a bus's way to the master adding each chain's latency and the master's, so a bus reads its clips that far ahead (a bus into a bus included); the stereo and surround renders read their direct clips ahead by the master chain's latency; mix_one reads a delaying clip chain's clip ahead by its latency (silence past the clip's end) and primes it where the clip starts or, with `prime`, in the first block after a discontinuity. The per-bus priming (bus_primed) gave way to one `primed` flag and Player::prime: before the first block after a seek, a loop's wrap or a changed chain, the whole mix over the span the longest read-ahead covers is played into the pre-roll scratch and dropped (mix_signed plays silence for the part before 0), so every chain has heard what it reads past; with no read-ahead the clips prime themselves instead. Sessions with no delaying stage render unchanged. Buses now run in route order (bus_run, rebuilt by set_bus_out and add_bus: the longest way to the master first, the order added among equals) instead of the order added, and set_bus_out refuses only a loop, so a track's own bus added after the user bus it plays into works (C7). fx.rs: HOSTED (21), the Insert trait (process_block, latency, reset, key) and Hosted, a stage holding one; a copy holds none and passes the signal (the master chain's surround copies); Stage::process runs it as a one-frame block. render.rs add_bus_insert and take_inserts. plugin.rs (feature native, never wasm): ClapInsert hosts a CLAP effect live: the library is loaded once per path and its entry initialised once (LOADED, counted, deinitialised after its last instance); open makes the plug-in, loads the saved state (clap.state), activates it for blocks up to MAX_BLOCK (4096) and reads its latency; process_block starts processing at the first block (the audio thread), copies through preallocated buffers in pieces of up to MAX_BLOCK, sends the values with the first block and passes the signal through if the plug-in will not start or fails; reset calls the plug-in's reset; Drop stops, deactivates, destroys and releases; key() is path, then a hash of the state and values, by which native.rs set_mix takes an instance back after an edit. native.rs: the mix's plugins list (path, state bytes, values), bus stages [21, k, ...]; set_mix makes only the inserts an edit adds, before locking (the installed keys kept beside the player), takes the rest back from the chains, drops the unused after unlocking and returns what could not be made; bus routes (out) are applied now (they had been ignored). python.rs render takes plugins and hosts kind-21 bus stages the same way (an insert that cannot be made fails the render); NativeOutput.set_mix returns the failures and releases the GIL while it works. Measured with a scratch harness: the CLAP gain fixture declaring 1000 samples of latency on a bus lands its clicks on the dry render's samples exactly, and through a second bus with a de-reverb within 9e-8; a seek mid-way matches the straight render exactly; formwav's De-noise live in 256-frame blocks is bit-identical to fwhost process; 150 warm blocks through an insert allocate nothing. The fixture's delay line is a static shared by every instance, so two latent fixture instances in one process garble each other (a fixture limit, not the host's). tests/processors.rs expects the master chain read ahead; tests/buses.rs expects a route to hold whichever bus was added first. · v2.18.4, PLAN_v13 S17 phase A, formwav-host. VST3 gets what CLAP got at v2.18.3: params.rs MemStream is an in-memory IBStream (read, write, seek, tell); vst3_process calls the component's setState after initialize when a state is given and getState after setActive(0) when one is asked for; Vst3Timed is one parameter's automation as an IParamValueQueue whose points are those inside the current block, each at its offset from the block's start, and Vst3Changes lists the first-block values (as before) then the parameters with points in this block (block(), any()); inputParameterChanges is null in a block with nothing to offer. process_with accepts automation and state for CLAP and VST3 and refuses them for the rest. fixtures/vst3-gain (new workspace member) is the vst3 crate's own gain example (0.3.0, examples/gain.rs, MIT OR Apache-2.0, credited in its header) changed twice so the host can be measured: the processor keeps its gain as eight bytes of state, and each gain point takes effect at its own sample offset. Measured (Linux bundle vst3-gain.vst3/Contents/x86_64-linux): with Gain 0.3 saved, a fresh instance given the state renders bit-identical (state 000000403333d33f); a step from 1 to 0.25 at frame 100000 leaves frames 0 to 99999 exactly the dry input and frame 100000 on exactly a quarter of it, so the host's in-block offsets are right to the sample (the CLAP path sets them the same way; no CLAP plug-in here honours them). Before, v2.18.3, PLAN_v13 S17 begun, formwav-host. params.rs: ClapEvents keeps its first-block values and gains timed events (with_automation, block): each block offers the events whose frame falls in it, header.time set to the offset within the block, after the values (CLAP wants a list in time order); parse_automation reads `frame id value` breakpoints and samples each parameter's line every AUTOMATION_STEP (32) frames between them, held after the last; StateReader, state_read and state_write are the clap_istream and clap_ostream over bytes. offline.rs: process_with (process folded into it and removed, its only caller now passing the new arguments) refuses automation or state for any format but CLAP; clap_process loads a given state after init and before activate, calls block() before each process call, and saves the state after deactivate. main.rs: `fwhost process` takes three more optional arguments, an automation file, a state to load and a file to save the state into ("-" for none), and reports automation_events and state_bytes. Measured with formwav's own CLAP bundle (native/formwav-clap, De-noise): a fresh instance given the 23-byte state saved after a Reduction 30 render renders bit-identical to it, the state the same bytes on its way back out; a step from 0 to 40 at frame 100000 is identical to the fixed-0 render up to 99840, the start of the 256-frame block, as this plug-in applies events at its block start (an honouring plug-in would get them at frame 160 of that block; none here does, so the offset is set but not measured at the sample), and the last second equals the fixed-40 render's level, -61.52 dB; a 0 to 40 ramp falls -16.2, -26.1, -38.7 and -52.9 dB second by second. The VST3 path and the ARA and instrument paths are unchanged (ara.rs still builds an empty ClapEvents). v2.18.2: no core change (the release is the renderer panel and two interface fixes; the core's render of the page's own clips message, run in Node through the wasm build, is how the meter defect was told apart from the audio). v2.18.1, PLAN_v13 S16 (surround), the core's part. src/layout.rs is the one table of speaker layouts (ids 0 5.1 and 1 first-order ambisonics as before, 2 to 12 stereo, LCR, quad, 5.0, 6.1, 7.1, 5.1.2, 5.1.4, 7.1.2, 7.1.4, 9.1.6): each channel's name, azimuth, elevation and WAVE mask bit in file order (the bit order of dwChannelMask), positions from ITU-R BS.775 and BS.2051 where a named system exists, and the stereo fold-down per channel built by rule (fronts 1 to their side, centre and sides 0.7071, rear pairs 0.7071 or 0.5 beside a side pair, a back centre and every height channel 0.5, LFE 0); 5.1's fold equals the old Lo = L + 0.7071 C + 0.7071 Ls term for term, so 5.1 folds are bit-identical. src/pan.rs is the panner, now the only copy of the law (the engine's and the page's copies are gone): pairwise constant power on the ear-height ring, a gap wider than 180 degrees (stereo, LCR) clamped to the nearer end, a direction exactly on a speaker given to it alone; spread s = 1 - (1 - divergence) r between the point and an even share, which at divergence 0 is the old r * point + (1 - r) * even; the centre percent moving (1 - t) of C's power equally to the speakers either side; height raising the source onto the top ring by cos and sin of h pi/2; the LFE send as before; ambisonics as foa_gains was. render.rs: the bus is N channels (MAX_CH 16), the master chain copied per channel pair (an odd last channel runs as the left of its pair), set_places takes places and set_place_gains takes gains (the core's tests use the latter), and set_bus_places places a placed track's own bus: in render_surround its output, after its chain, gain and pan, is summed to mono and spread by its gains (its LFE through its own low-pass pair) instead of going to L and R. That closes the defect found at S1, where a placed track with a compressor, echo, gate, reverb or processor played on L and R. Bindings: wasm fw_set_bus_places, fw_set_surround_layout, fw_take_peaks_surround (fw_set_surround_format and fw_take_peaks_51 kept); python render's bus_places argument (last), surround_layouts, surround_channels and place_gains; native mixes' busPlaces. Measured: cargo test passes unchanged in substance (three test calls moved to set_place_gains); 5.1 renders of a tone at C, at Rs and a mix of three places equal the v2.18.0 core within 6e-8; a 7.1.4 fold-down equals its 12 channels times the fold table to -130.9 dB. Before, v2.18.0: no core change (the release is the form family look, the MCP server's open-session tools and the agents' configurations). Before, v2.17.2: no core change (the release is the new app icon). Before, v2.17.1: no core change (the release is the Claude Code dock and an everyday-user pass in the interface and engine). Before, v2.17.0: no core change (comments only: no competing product named; the Nyquist runner's provenance now names the upstream sources and release). Before, v2.16.9: no core change (PLAN_v13 S15's picture is decoded by the page, its proxies made by ffmpeg). v2.16.8: PLAN_v13 S14, written here from the behaviour the study describes. formwav-dsp/src/instruments.rs: a subtractive synth (two polyBLEP oscillators with pitch, detune and mix; a per-voice state-variable low-pass, its cutoff moved up to six octaves either way by its own ADSR; glide from the last note in semitones over a time; velocity sensitivity; sixteen voices, the oldest released one giving way) and a drum synth on the General MIDI map (kick 35 and 36, clap 37 and 39, snare 38 and 40, closed 42 and pedal 44 hats choking the open 46 within 5 ms, six toms, crash 49 and 57, ride 51 and 59; tune, decay and snappy values; noise from a per-hit xorshift seeded by the note and the hit count, so a render repeats; twenty-four voices). One Instrument takes note-on and note-off and adds its voices to a buffer; render() feeds it a clip's notes on their frames, so the live instrument and a rendering are equal sample for sample through uneven blocks (tests/instruments.rs, six tests, 74 in all). render.rs: the live instrument is instruments::Live (the built-in synth or one of these), set_live_instrument keeps a sounding kind's voices; wasm.rs fw_live_instrument; python.rs render_instrument, instrument_params and process_chain (a chain run with its latency read first, then in the render's 128-frame blocks, as a bus's chain runs in an export). v2.16.7: no core change. v2.16.6: no core change (PLAN_v13 S13 is the interface's and the engine's). v2.16.5: no core change (PLAN_v13 S12's demo renders its Keys through render_notes as it is). v2.16.4: no core change (PLAN_v13 S11 is the interface's tempo map; the core plays samples). v2.16.3: buses into buses (formwav-dsp/src/render.rs set_bus_out, bus_outs, bus_in; wasm.rs fw_set_bus_out; python.rs render's bus_outs pairs, default empty). Buses run in the order they were added, so a destination is kept only when it comes after its source; otherwise, or for 0 or an unknown id, the bus plays into the master, which is what makes a loop impossible in the core whatever the document says. A bus's input is its clips plus whatever earlier buses sent into bus_in, summed before its chain; clear_buses clears the outs. tests/buses.rs. Before, v2.16.2: the master volume envelope (formwav-dsp/src/render.rs set_master_envelope, master_ramp; wasm.rs fw_set_master_envelope; python.rs render's master_env, default 0). It is an envelope id from add_envelope, so it is cleared with the others on every load; applied per block after the master chain, in render and in render_surround on all six channels, read at the block's own position so a loop wrapping mid-block is followed; with id 0 nothing runs, so a session without a master lane renders bit for bit as before (tests/master.rs holds both). v2.16.1, v2.16.0, v2.15.5, v2.15.4, v2.15.3, v2.15.2, v2.15.1, v2.15.0, v2.14.7, v2.14.6 and v2.14.5: no change to the core (the version only). v2.14.4: the logarithmic fade and a shape for each fade (src/render.rs `fade_curve`, `fade_shapes`; tests/fades.rs). v2.14.3: no change to the core (the version only). v2.14.2: the true peak, 4x oversampled (src/loudness.rs `true_peak`, `quarter_points`, its entry in src/python.rs; tests/bounce.rs). v2.14.1: a filter's automation on a bus (src/render.rs `add_bus_fx_auto`, `run_bus_chain`), the -3, -4.5 and -6 dB pan laws for a mono source (`law_gains`, `set_pan_law`, `clip_pan`), each processor's gain reduction (`take_reductions`), their entries in src/wasm.rs, src/python.rs and src/native.rs; tests/mixer.rs. v2.14.0: formwav's own studio processors (the formwav-studio crate) run as a processor stage (src/fx.rs `Processor`, kind 20), entries in src/render.rs, src/wasm.rs, src/python.rs and src/native.rs; bus and master chains run stage by stage over a block; tests/processors.rs. v2.13.1: no change to the core (the version only). v2.13.0: the synth's low-pass, in render() and the live instrument alike (src/synth.rs), and its two new parameters through src/python.rs and src/wasm.rs; most stages added since v1.11.0 have no entry in this log

---

## Org-navi-map

```
native/
├── formwav-studio/              the studio processors: 24 stereo block processors with named parameters, no dependencies
│   ├── src/lib.rs               the catalogue (Spec, Param, Unit, Taper, Category), build(), the Processor trait
│   ├── src/filters.rs           biquads (RBJ cookbook, f64), the Linkwitz-Riley crossover, Butterworth cascades
│   ├── src/rng.rs, delay.rs     seeded noise (SplitMix64), delay lines read between samples, the modulation sine
│   ├── src/eq.rs, strip.rs      Band EQ, 7-Band EQ, Channel Strip
│   ├── src/dynamics.rs          Compressor, Gate/Expander, De-Esser, Maximizer
│   ├── src/space.rs             Room (a feedback delay network) and Plate (Dattorro's tank)
│   ├── src/modulation.rs        Modulated Delay, Chorus, Flanger, Phaser
│   ├── src/color.rs, pitch.rs   Drive, Bit Crusher, Rectifier; Pitch Shift
│   ├── src/utility.rs           Time Offset, Gain, Trim, Polarity, DC Block, Test Tone, Dither
│   └── tests/studio.rs          what each family should do, measured (cargo test)
└── formwav-dsp/
    ├── Cargo.toml               crate manifest, version site; rlib and cdylib; optional pyo3 behind the python feature
    ├── Cargo.lock               lockfile, version site
    ├── pyproject.toml           maturin build of the Python module formwav_dsp, python feature on
    ├── src/
    │   ├── lib.rs               public surface and CRATE_VERSION
    │   ├── graph.rs             node and port model, connection rules, processing order
    │   ├── wav.rs               RIFF WAVE probe and decode to planar f32
    │   ├── peaks.rs             min and max peak pyramid for waveform drawing
    │   ├── python.rs            pyo3 module: probe() and peaks() (python feature only)
    │   ├── render.rs            Player: sources, clips, position, render to a stereo pair
    │   ├── wasm.rs              C-ABI exports for the wasm32 build (fw_alloc, fw_load_wav, fw_render, ...)
    │   ├── loudness.rs          BS.1770-4 integrated loudness: K-weighting for any rate, 400 ms blocks, two gates
    │   ├── fx.rs                the nineteen live stages (filters to de-reverb) and the processor stage: design, process, reset, latency
    │   ├── onsets.rs            transient detection
    │   ├── synth.rs             the built-in instrument: note tracks rendered, the live instrument, a resonant low-pass on both
    │   ├── midi.rs              MIDI input read by the engine (feature "native"), for the desktop app
    │   └── native.rs            native output and capture through cpal (feature "native")
    └── tests/
        ├── stages.rs            the 19 live effect kinds held to the interface's catalogue (cargo test)
        └── processors.rs        the processor stage against the processor run on its own, its spec, its table
```

---

## Table of contents

- [Plug-in instruments as note sources on the native output (v2.42.0)](#note-plugins)
- [Racks: parallel chains of effects with a mix, inside any chain (v2.42.0)](#racks)
- [Note sources: a note clip played by a live instrument inside the mix (v2.41.0)](#note-sources)
- [Plug-in editors on macOS and Windows, VST3 editors, and LV2 editors with their state (v2.39.0)](#editors-all)
- [Plug-ins live in helper processes: VST3, AU and LV2 inserts, and plug-in instruments from a keyboard (v2.39.0)](#live-helper)
- [The sampler played live, with each zone's envelope, low-pass, layers and chokes (v2.39.0)](#sampler-live)
- [FM and wavetable synths, and a sampler of many zones (v2.38.0)](#synths-zones)
- [Plug-in instruments: LV2 synths played, and a CLAP instrument's saved sound (v2.37.0)](#instrument-hosts)
- [Sidechains: a compressor or gate listening to another bus (v2.37.0)](#sidechain)
- [MIDI output with a sending thread, and the clock let in (v2.36.0)](#midi-out)
- [Pitch bend and mod wheel in the core, live and rendered (v2.35.0)](#expression)
- [A CLAP plug-in without state renders (v2.26.3)](#host-stateless-2-26-3)
- [formwav-dsp/Cargo.toml](#cargo-toml)
- [formwav-dsp/pyproject.toml](#pyproject)
- [formwav-dsp/src/lib.rs](#src-lib)
- [formwav-dsp/src/graph.rs](#src-graph)
- [formwav-dsp/src/wav.rs](#src-wav)
- [formwav-dsp/src/peaks.rs](#src-peaks)
- [formwav-dsp/src/python.rs](#src-python)
- [formwav-dsp/src/render.rs](#src-render)
- [formwav-dsp/src/wasm.rs](#src-wasm)
- [formwav-dsp/src/loudness.rs](#src-loudness)
- [formwav-dsp/src/fx.rs](#src-fx)
- [formwav-dsp/src/native.rs](#src-native)
- [formwav-dsp/src/synth.rs](#src-synth)
- [formwav-dsp/tests/stages.rs](#tests-stages)
- [formwav-studio and the processor stage](#formwav-studio)
- [The mixer basics in the core (PLAN_v13 S2)](#mixer-s2)
- [The true peak, 4x oversampled (PLAN_v13 S3)](#true-peak-s3)
- [The logarithmic fade and a shape for each fade (PLAN_v13 S5)](#fades-s5)
- [The macOS helpers' header room (v2.21.8)](#macos-headerpad)
- [Nyquist on Windows with GCC 15 and later (v2.22.3)](#nyquist-mingw-ucrt)
- [Plug-in host and helper fixes (v2.26.2)](#host-fixes-2-26-2)

---

## formwav-host/src/vst3_msg.rs, main.rs · VST3 messages between a plug-in's controller and processor (v2.47.0) {#vst3-messages}

- refers-to: vst3_msg.rs :: `Attributes` (IAttributeList: set and get of ints, floats, UTF-16 strings and bytes by id), `Message` (IMessage: an id and its attributes), `create`; main.rs :: `HostApplication::createInstance`
- kind: fix
- logged: v2.47.0 · 2026-12-16 · issue #59 item 3
- A VST3 plug-in whose controller and processor are separate objects talks between them with messages it asks the host to make (IHostApplication::createInstance with IMessage's id), then sends through the IConnectionPoint the host connected. fwhost answered every createInstance with kNotImplemented, so such a plug-in's editor could not reach its processor. Reproduced here with DISTRHO's VST3 builds (Debian's dpf-plugins-vst3, Linux, under Xvfb): `fwhost edit vst3 3BandEQ.vst3` and `PingPongPan.vst3` printed DPF's assertions `res == V3_TRUE` (DistrhoUIVST3.cpp line 760, the createInstance answer 3, kNotImplemented) and `message != nullptr` (line 545). With messages made here neither assertion is printed, for 3BandEQ, PingPongPan and MVerb, and the editors open and close from the app as before. The CLAP builds of the same plug-ins opened before and still do.
- One HostApplication serves every VST3 path (the editor, the live helper, offline processing and the instrument), so the fix reaches all of them.
- The attribute list keeps a copy of what it is given; getBinary hands back a pointer into its own copy, valid while the message lives, as VST3 hosts do. Strings are kept to the terminating zero (at most 2^20 characters) and given back cut to the caller's buffer with a zero.
- x42's LV2 editors (x42-eq, the Phase/Frequency Wheel) and DISTRHO's LV2 editors opened here through fwlv2 before this change, so the reporter's failures with them were not reproduced; the window now shows the engine's reason as the notice's tooltip so the next report can say what it was (frontend log, #plugin-knobs).
- Not done here, and the cause of issue #59 items 1 and 2: a plug-in's editor runs its own instance in `fwhost edit` or `fwlv2 edit`, beside the instance that plays (`fwhost live`, `fwlv2 live`, or a CLAP insert in the engine), so the editor's meters see no input and what is turned there reaches the sound only when the window closes. The fix is the editor opened by the live instance itself: the live helper running the plug-in's UI between its audio blocks (fwlv2 edit already runs a plugin beside its UI), a control block in the helper protocol to open and close it, and the in-process CLAP insert moved to a helper while its editor is open. Until then the Devices panel's knobs change a plug-in's values on the playing track (frontend log, #plugin-knobs).

---

## formwav-nyquist/build_fwnyq, formwav-vamp/build_fwvamp · libsndfile and portaudio where pkg-config finds them (v2.45.1) {#pkgconfig-macos}

The Intel Mac release build (formcompiler's `macos-x64`) now installs libsndfile, portaudio and lilv from MacPorts into `/opt/local`. Homebrew no longer builds Intel bottles, and its source builds ran the job out of time. Homebrew is still installed on that runner, so both scripts took `brew --prefix` (`/usr/local`) and fwnyq stopped at `cmupvdbg.c`: "'sndfile.h' file not found". Both scripts now ask pkg-config first (`--cflags-only-I` and `--libs-only-L`). It answers with whichever install is on the path: MacPorts on Intel, Homebrew on Apple silicon, the system on Linux. `brew --prefix` stays as the fallback when pkg-config does not know the libraries. fwlv2 already used pkg-config. `src-tauri/gather_macos_libs` follows absolute install names, so it copies the `/opt/local/lib` libraries into the app as it did Homebrew's. For an `@rpath` reference that the loader's own rpaths do not resolve, it tries `$(brew --prefix)/lib` and now also `/opt/local/lib`. On the Intel runner Homebrew's prefix is `/usr/local`, so MacPorts' folder was never searched. Checked: both scripts build fwnyq and fwvamp on Linux through the pkg-config branch. The Intel Mac build is the real check.

## formwav-dsp/src/render.rs, helper.rs, native.rs, python.rs · Plug-in instruments as note sources on the native output (v2.42.0) {#note-plugins}

- refers-to: render.rs :: `NoteInstrument::Plugin`, `NoteInstrument::channels`, `NoteSource::restart`, `NoteSource::advance`, `Player::set_note_source` (returns the replaced source), `set_note_source_plugin`, `take_note_plugin`, `remove_note_source` (returns it); helper.rs :: `HelperInstrument::key`; native.rs :: `note_source_plugin`, `note_source`, `note_source_off`; python.rs :: `NativeOutput.note_source_plugin`, `note_source_off` (now outside the GIL)
- kind: feature
- logged: v2.42.0 · 2026-12-09 · issue #44, the deferred plug-in instruments item
- A plug-in instrument's note source holds two channels (the helper's stereo, interleaved into the window by `write_source`); the others still hold one. `advance` renders a stereo source through `Live::render_stereo` between note events, as before.
- The helper is started in `note_source_plugin` outside the audio thread's lock and handed to the source. Changing the notes keeps it when its key (the plug-in id and its saved state) is unchanged: `take_note_plugin` takes it out, the new source gets it, and the `restart` flag (set when the notes are re-sorted, replacing the old `live = None`) starts afresh with All Notes Off instead of a remade instrument.
- A replaced or removed source is handed back to the caller and dropped outside the lock, so a helper ends off the audio thread. `NoteInstrument::Plugin::make` is a silent synth: it is only reached when a helper is missing, never as a stand-in sound.
- Checked: a throwaway program on the Player with fwhost hosting the clap-sine fixture: the note from 4800 to 28800 sounds from 4801 (the sine's first sample is 0) to 28799, peak 0.1969 (velocity 100 of 127 at 0.25), L and R equal, 440 Hz; new notes kept the same helper and played 880 Hz from 9601 to 33599; a seek into a held note began it there; a different key was not kept. Through `NativeOutput` on the null device: peak 0.1969 during the note, 0 after it, 0.25 at velocity 127 after new notes with the same helper. `cargo test --release` passes in every suite; the wasm build is unchanged in behaviour (no plug-ins there).

## formwav-dsp/src/fx.rs, render.rs, python.rs · Racks: parallel chains of effects with a mix, inside any chain (v2.42.0) {#racks}

- refers-to: fx.rs :: `RACK`, `RACK_CHAIN`, `RACK_END`, `Delay2`, `RackChain`, `Rack` (`new`, `add_chain`, `push`, `finish`, `latency`, `process_block`, `reset`, `hosted_mut`), `Stage::Rack`; render.rs :: Player `rack`, `add_bus_stage` (codes 22 to 24), `add_bus_processor`, `add_bus_insert`, `take_inserts`, `clear_buses`; python.rs :: `process_chain`
- kind: feature
- logged: v2.42.0 · 2026-12-09 · issue #44, racks
- A chain's stage stream carries a rack as `[22, mix]`, then for each chain `[23, gain dB, pan, mute]` and its stages, then `[24]`. While a rack is open every stage, processor and hosted insert goes into its current chain; `[24]` closes it and pushes `Stage::Rack` onto the chain it sits in. Racks do not nest (the document refuses it).
- `finish` pads each chain with a `Delay2` up to the longest chain's latency and delays the dry signal by the same, so chains of different latency sum in time and the rack reports that latency to the bus's delay compensation. Output is `dry * (1 - mix) + sum of chains * mix`; a chain's gain and pan use `render::pan_gains`.
- Checked: sum of two chains against each chain run alone, error 1.2e-7; mix 0 and 1 and a muted chain exact; pan exact; a declick chain beside a dry chain aligned with error 0. `cargo test --release` passes.

## formwav-dsp/src/render.rs, wasm.rs, native.rs, python.rs · Note sources: a note clip played by a live instrument inside the mix (v2.41.0) {#note-sources}

- refers-to: render.rs :: `NoteInstrument`, `NoteSource`, `NoteSource::advance`, `NOTE_WINDOW`, `NOTE_AHEAD`, `Player::set_note_source`, `add_note`, `remove_note_source`, `fill_notes`; wasm.rs :: `fw_note_source`, `fw_note_add`, `fw_note_source_remove`; native.rs :: `note_source`, `note_source_off`; python.rs :: `NativeOutput.note_source`, `note_source_off`
- kind: feature
- logged: v2.41.0 · 2026-12-08 · issue #44 item 3
- A note source is a windowed mono source (NOTE_WINDOW 65536 frames) that the player fills each block, 8192 frames ahead of the read (`fill_notes(from, span + lm)` in `render` and `render_surround`), so the mix reads it as any windowed source and every insert, bus and meter applies.
- `NoteInstrument::from_code`: kind 0 is the synth patch (wave, attack, decay, sustain, release, level, cutoff, resonance), kinds 1 to 4 the built-in instruments with their values. A `Live` instrument renders sample-accurately between note events from the sorted notes.
- A fresh start (a seek, a loop wrap past the window, the first fill) remakes the instrument and starts the notes already sounding at that frame; `run_from` keeps the window's valid range from reaching back before it (`lo = max(rendered_to - window, run_from)`), which was the fix for stale audio after a jump.
- A clip shorter than the window gets a whole buffer with a SourceWindow entry. `NoteSource` has a manual Debug impl since `Live` has none and the Player derives Debug.
- Checked: `cargo test --release` passes in every suite; `cargo build --features native` builds; the wasm built into the frontend and heard in Chromium (frontend log, #notes-midi). Not checked: the native output at run time.

## Plug-in editors on macOS and Windows, VST3 editors, and LV2 editors with their state (v2.39.0) {#editors-all}

- refers-to: formwav-host/src/window.rs :: `StdinWatch`, `Window` (X11 on Linux and the BSDs, Cocoa on macOS, Win32 on Windows: `open`, `handle`, `pump`); formwav-host/src/editors.rs :: `Edited`, `run`, `edit_clap` (macOS and Windows), `Handler`, `edit_vst3`; formwav-host/src/main.rs :: `run_edit` (one function for every system now), the `editor` module (Linux and the BSDs only); formwav-host/src/editor.rs :: `Edited` (no window id); formwav-lv2/fwlv2.c :: `PortCtx`, `port_of`, `set_port`, `get_port`, `restore_state`, `save_state`, `live` (`@state`, the state on a block of 0 frames), `UiCtx`, `ui_write`, `now_s`, `edit`, `list` (`editor`); formwav-lv2/build_fwlv2 (x11 and dl on Linux)
- kind: feature
- logged: v2.39.0 · 2026-12-06 · issue #34

- `fwhost edit <clap|vst3> <plugin> <state-in|-> <state-out> [seconds] [effect|instrument]`. A CLAP editor keeps editor.rs's X11 window on Linux; on macOS it sits in an NSWindow's content view (CLAP's cocoa API) and on Windows in a Win32 window (win32). A VST3 editor attaches to the same window on each (X11EmbedWindowID, NSView, HWND).
- window.rs makes the windows with each system's own calls, declared in the file rather than through a crate: Xlib's protocol through x11rb as before; the Objective-C runtime (objc_msgSend cast to each call's shape) for NSApplication, NSWindow and NSDate, and CoreFoundation's run loop for a plug-in's timers; user32 and kernel32 for a window class, its window procedure (WM_CLOSE marks the window closed) and the message pump.
- `StdinWatch` reads the app's `close` (or the end of input) on a thread, so the same loop serves every system; editor.rs's own polling of standard input is unchanged on Linux.
- VST3: the controller is the component when it implements IEditController, else made from the controller class and connected to it. A saved state goes to the component (setState) and the controller (setComponentState). The view's edits come through `Handler` (IComponentHandler, the last value of each parameter); after the window closes they go to the processor in one process call of eight silent frames (a plug-in may apply a change only at a sample it processes), then the component's state is read. On Linux the view's descriptors and timers run through the frame's IRunLoop (EditorFrame in main.rs).
- LV2: `fwlv2 edit <uri> <state-in|-> <state-out> [seconds]` hosts the plugin's X11 UI itself (as suil passes through a UI of the host's own kind; suil is not needed), parented to an Xlib window, with instance access. The plugin runs beside it on 512 silent frames about every 10 ms: a control value from the UI is set on its port, an atom from the UI is queued on its atom input, control outputs that changed and every output atom go back to the UI. The UI's idle interface ends the editing when it reports its window gone.
- LV2 state: lilv's state, as text (Turtle), with the control inputs and whatever the plugin's state interface keeps. `fwlv2 live` restores one given as `@file` and returns the state on a block of 0 frames. `fwlv2 list` says whether a plugin has an X11 editor (`editor`).
- Measured here, under Xvfb:
  - a test VST3 built outside the repository from fixtures/vst3-gain with a view that sets its gain to 0.25 on its third timer call: the run loop's timer fired, the saved state read 0.25 (it read 1.0 before the edits were processed), and played through `fwhost live` with that state it halved a 0.5 signal to 0.125;
  - knob-synth (CLAP) still opens in its X11 window and closes from the app;
  - setBfree's editor (an X11 OpenGL UI) opened in its window, closed from the app, and its 7793-byte state, with one drawbar changed by hand, played through `fwlv2 live` with the drawbar kept and the sound changed.
- Not run here: the Cocoa and Win32 windows and the VST3 editor on macOS and Windows; fwhost type-checks for x86_64-apple-darwin and x86_64-pc-windows-msvc. fwlv2's editor is Linux and the BSDs only (on macOS and Windows it says so); a Qt or GTK LV2 UI that is not an X11 UI does not open.

## Plug-ins live in helper processes: VST3, AU and LV2 inserts, and plug-in instruments from a keyboard (v2.39.0) {#live-helper}

- refers-to: formwav-host/src/live.rs :: `MAX_BLOCK`, `Ev`, `Session`, `serve`, `run`, `clap::ClapSession`, `vst3s::Vst3Session`, `au::AuSession` (macOS); formwav-host/src/main.rs :: the `live` command; formwav-host/src/au.rs :: `sys`, `parse_id` (now pub(crate)); formwav-lv2/fwlv2.c :: `read_all`, `live`, `main`; formwav-dsp/src/helper.rs :: `Helper`, `HelperInsert`, `HelperInstrument`, `open_insert`, `helper_argv`; src/instruments.rs :: `Live::Plugin`, `render_stereo`, `always_runs`; src/render.rs :: `set_live_plugin`, `take_live`, `live_is_plugin`, `live_wants_idle`, the two live mixing sites; src/native.rs :: the stream callback's idle branch, `live_note`, `live_bend`, `live_modulation`, `live_all_off`, `live_instrument`, `live_plugin`, `live_plugin_off`, `set_mix`; src/python.rs :: the `NativeOutput` live methods, `render`'s hosted stage
- kind: feature
- logged: v2.39.0 · 2026-12-06 · issue #34

- Why helpers: a CLAP effect already plays in the engine's own process (plugin.rs). VST3 and AU need their SDK's COM and CoreAudio plumbing, which fwhost has, and LV2 needs lilv, which fwlv2 links; hosting them in those programs reuses that code and keeps a plug-in's crash out of the engine.
- The protocol, over the helper's standard input and output, little-endian:
  - the helper starts with `fwhost live <clap|vst3|au> <effect|instrument> <plugin> <rate> <state-file|-> [{"<id>": value}]` or `fwlv2 live <effect|instrument> <uri> <rate> [port=value ...]`, then writes its latency as an i32 (on failure it exits, its reason on standard error);
  - each block the engine writes u32 frames (at most 4096), u32 events (at most 1024), each event 8 bytes (u32 frame in the block, status, data 1, data 2, a pad byte), then the frames of the left channel and of the right as f32; the helper answers the processed frames, left then right;
  - a block of 0 frames asks for the state: the helper answers a u32 length and the bytes (none for LV2 and AU here), then exits.
- Events are MIDI: note on and off, pitch bend (0xE0), the mod wheel (CC 1), all notes off (CC 123). CLAP: notes as note events; bend and CC as MIDI where the first note port takes MIDI, else the bend as a tuning expression (two semitones at full bend); CC 123 always sends a note-off for every key. VST3: notes as events; bend and the mod wheel as the parameters the plug-in's IMidiMapping names (a plug-in without one hears neither). LV2 and AU: the bytes as they are (atoms; MusicDeviceMIDIEvent).
- Values set in formwav reach CLAP and VST3 helpers at the first block, as `fwhost process` takes them (measured: a VST3 gain at 0.25 plays a quarter); LV2 takes them as port values on its command line.
- LV2 latency: run 64 silent frames, then read the latency port; 0 when the plug-in reports none.
- Engine: `helper::open_insert` makes a `helper:`-path entry a `HelperInsert` (the bus stage kind 21, like a CLAP insert), else a CLAP insert; native output and exports both go through it, so an export plays what is heard. A failed helper leaves the signal passing.
- `Live::Plugin` is a `HelperInstrument`: stereo, added into both channels through `render_stereo` (the built-in kinds are mono into both, as before). Its bend goes out over MIDI's default range of two semitones.
- Native output now renders while the transport is stopped when the live instrument wants it (`live_wants_idle`: keys sounding, or a plug-in, whose tails the player cannot see). A helper replaced or turned off is ended outside the audio thread's lock where it can be.
- Measured here (Linux, the test plug-ins built from fixtures/ and two LV2 synths installed):
  - fwhost live: the VST3 gain passes its input exactly; the VST3 and CLAP test synths sound from the sample after their note-on and are silent after note-off and after CC 123;
  - fwlv2 live: x42 Whirl's left and right differ (the rotary speaker turning); synthv1 plays, its spectral peak moves from 66 to 72 Hz under full bend; setBfree plays;
  - an export through a VST3 gain at 0.25 peaks at -18.06 dBFS against -6.02 dry; through x42 Whirl at -6.69;
  - native output into an ALSA file sink: a VST3 synth played live with the transport stopped is silent before the note, 0.236 during, silent after.
- Not run here: the AU session (macOS) and both helpers on Windows; fwhost type-checks for x86_64-apple-darwin and x86_64-pc-windows-msvc.

## The sampler played live, with each zone's envelope, low-pass, layers and chokes (v2.39.0) {#sampler-live}

- refers-to: formwav-dsp/src/multisample.rs :: `Zone` (`offset`, `envelope`, `cutoff`, `resonance`, `vel_cutoff`, `vel_track`, `key_track`, `rand`, `seq`, `group`, `off_by`), `Envelope`, `FIELDS`, `Zone::from_values`, `Zone::plays`, `render`, `VOICES`, `Voice`, `Sampler`, `envelope_level`; src/instruments.rs :: `Live::Sampler`; src/render.rs :: `Player::live_zones`, `stage_live_zone`, `stage_live_zone_from_source`, `set_live_sampler`; src/wasm.rs :: `fw_live_sampler_source`, `fw_live_sampler`; src/python.rs :: `render_multisampled`
- kind: feature
- logged: v2.39.0 · 2026-12-06 · issue #34

- The sampler is now a voiced instrument (`Sampler`: note_on, note_off, render into a buffer) and `render` drives it through a clip's notes the way `instruments::render_with` drives the synths. The live player and a rendering therefore sound the same sample for sample, through uneven blocks (the test `the_live_sampler_plays_what_a_rendering_plays_with_round_robin_and_a_choke`).
- A zone may carry its own volume envelope (attack, hold, decay, a sustain level, release; release below 0 takes the sampler's), a start offset, a two-pole low-pass (TPT state-variable, Q 0.7071 times the resonance in dB) whose cutoff falls `vel_cutoff` cents at velocity 0, how far its level follows velocity, cents per key, a random range, a round robin and a choke group. Without an envelope a zone keeps v2.38.0's linear attack and release.
- A note draws one random number for all its zones, and counts once for the round robin, so the layers of one note agree.
- A zone of a non-zero `group` ends, in 5 ms, the held voices whose `off_by` is that group (an open hi-hat choked by the closed one).
- 64 voices; the oldest released voice, then the oldest held one, gives way.
- `Zone::from_values` reads a zone from its values in `FIELDS` order, the one layout the engine (`Zone.values`), the page (`zoneValues`) and this crate share; `render_multisampled` now takes (bytes, rate, values) per zone.
- The live sampler: the worklet sends one zone per loaded source (`fw_live_sampler_source`, the source mixed to mono; a source held as a window is skipped), then `fw_live_sampler` makes the live instrument from them.

## FM and wavetable synths, and a sampler of many zones (v2.38.0) {#synths-zones}

- refers-to: formwav-dsp/src/wavetable.rs :: `SIZE`, `FRAMES`, `LEVELS`, `MAX_HARMONICS`, `NAMES`, `spectrum`, `build`, `table`, `Table::level_for`, `Table::sample`; src/multisample.rs :: `Zone`, `render`; src/instruments.rs :: `Kind::Fm`, `Kind::Wavetable`, `FM`, `WAVETABLE`, `fm_sample`, `table_sample`, `prepare`, `voices`, `clean`; src/python.rs :: `render_multisampled`; src/lib.rs
- kind: feature
- logged: v2.38.0 · 2026-12-06 · issue #34

- Two more built-in synths, codes 3 (fm) and 4 (wavetable), beside subtractive (1) and drums (2). Each is a parameter table like the others, so the page, the engine and the live instrument all read the same list. Release sits at index 11 in both tables.
- FM is two operators: a modulator at `ratio` times the note's frequency, with its own ADSR and feedback, phase-modulating a carrier at `carrierRatio`. `index` is the modulation depth in radians; `velocityIndex` lets a harder note make it brighter. Measured: index 0.5, 2 and 6 move the spectral centroid of a C4 from 262 to 699 to 2217 Hz; a ratio of 1.41 gives the expected inharmonic partials.
- The wavetable synth reads one of four tables (Basic, Pulse, Bright, Vocal), each 16 frames of 2048 samples built from up to 128 harmonics. `position` moves through the frames, with its own envelope (`posEnv`, `posDecay`) and an LFO; the low-pass and ADSR are the subtractive synth's. Each table is built once, lazily, in 8 band-limited levels, one octave apart; a note reads the fullest level whose top harmonic stays under 0.45 of the rate, so nothing folds back. Measured: over 99% of the energy is harmonic even at notes 96 and 105.
- Frames are normalised to the peak of their fullest level, so moving the position or changing octave does not change the loudness.
- `prepare()` builds the chosen table when an instrument is made or its values change, never on the audio thread.
- The sampler of many zones (`multisample::render`): every zone whose key range and velocity range hold a note plays it, so layers stack. Each zone has its own root, tune in cents, gain, and loop. A loop of mode 1 runs for the whole note; mode 3 runs while the key is down, then plays on to the sample's end. Linear attack and release; the note's bend is followed.
- `render_multisampled(notes, rate, zones, attack, release, bend, modulation)` is the Python entry; each zone is (bytes of mono f32, sample rate, root, tune, lo, hi, vel_lo, vel_hi, loop_start, loop_end, loop_mode, gain).

## Plug-in instruments: LV2 synths played, and a CLAP instrument's saved sound (v2.37.0) {#instrument-hosts}

- refers-to: formwav-lv2/fwlv2.c :: `Worker`, `respond`, `schedule_work`, `worker_for`, `worker_after_run`, `features`, `provided`, `Event`, `event_order`, `instrument`, `run` (the worker around each run), `main`; formwav-host/src/instrument.rs :: `render` (`state`); main.rs :: the `instrument` command (its seventh argument)
- kind: feature, fix
- logged: v2.37.0 · 2026-12-06 · issue #34

- `fwlv2 instrument <uri> <notes.txt> <out.wav> [rate] [seconds] [port=value ...]` plays notes on an LV2 instrument. The notes are `start length key velocity` lines in frames, the same file fwhost reads. Each note becomes a note-on and a note-off MIDI event (offs first at a shared frame), put into the plugin's first atom input in each 1024-frame block at its offset in the block. The first two audio outputs are written as a stereo float WAV (a mono synth goes to both channels). An audio input the synth has is fed silence. It runs for at least `seconds`, and at least to the last note-off.
- The LV2 worker (`worker:schedule`) is now provided, and many synths need it (synthv1, setBfree). Offline there is no audio thread to keep free, so the work a plugin schedules is done at once inside its run. The responses wait in a 64 KiB queue and are handed back after that run, followed by `end_run`. `run` uses it too, so effects that need a worker can now be hosted.
- Before: an LV2 instrument was listed for note tracks but went to fwhost, which cannot load LV2, so choosing one failed.
- `fwhost instrument` takes an optional seventh argument, the file of a CLAP instrument's saved state ("-" for none). It is loaded after init and before activate, as `process` loads an effect's state. A plugin that keeps no state, or refuses the one given, fails with that reason.
- Measured here: setBfree and synthv1 (synthv1 under Qt's offscreen platform, because its DSP library loads Qt) sound for the notes and are silent after them. A one-voice test instrument, built outside the repository from fixtures/clap-knob, plays 12 dB quieter with its state set to a gain of 0.25 than without a state (-21.0 against -9.0 dB).

## Sidechains: a compressor or gate listening to another bus (v2.37.0) {#sidechain}

- refers-to: formwav-dsp/src/fx.rs :: `Compressor::process_keyed`, `Gate::process_keyed`, `Stage::process_block_keyed`; render.rs :: `run_stages`, `run_order`, `Player` (`stage_keys`, `bus_keys`, `key_sig`, `keys_dirty`), `set_stage_key`, `order_buses`, `add_bus`, `clear_buses`, `prime`, `run_bus_chain`, `mix_buses`; wasm.rs :: `fw_set_stage_key`; native.rs :: `MixBus.keys`, `NativeOutput::set_mix`; python.rs :: `render` (`keys`)
- kind: feature
- logged: v2.37.0 · 2026-12-06 · issue #34

- `set_stage_key(bus id, stage, key bus id)` makes one stage of a bus's chain listen to another bus. Only the compressor and the gate use the key: their detector reads the key's level, and the gain they work out is applied to their own signal (`process_keyed`; `process` is now `process_keyed` with the signal as its own key, the same samples as before). Any other stage named as keyed runs as it did.
- The key is the key bus after its chain and before its gain and pan, kept per block in `key_sig` for the buses that are keys.
- Run order: `order_buses` now orders the buses with `run_order`, a topological order over the routes (each bus before the one it plays into) and the keys (each key bus before the bus listening to it). Among the buses ready to run, the deepest goes first, then the first added. Without keys this is the same order as before. A key that would close a loop (a bus listening, by some way, to itself) is dropped and the stage hears silence.
- Keys may be set before either bus is added. They are resolved by bus id when the next block starts (`prime` calls `order_buses` while `keys_dirty`). A key of 0, or an id no bus has, is silence, so a key on a muted bus takes no gain off.
- Known limit: the key is not delayed to line up when the two buses' chains delay by different amounts (the dialogue isolate, a hosted plug-in). The key is then early or late by the difference.

## MIDI output with a sending thread, and the clock let in (v2.36.0) {#midi-out}

- refers-to: formwav-dsp/src/midi.rs :: `outputs`, `Out`, `Due`, `MidiSender` (`open`, `send`, `clear`, `drop`), `MidiListener::open` (the ignore setting), tests > `due_messages_leave_in_time_order_and_a_clear_drops_them`; python.rs :: `PyMidiOutput` (`new`, `send`, `clear`, `close`, `outputs`), the module's registration
- kind: feature
- logged: v2.36.0 · 2026-12-07 · issue #34

- `MidiSender` opens a MIDI output on a thread of its own, as the listener does, because midir's connections are not Send on every platform. `send` passes a message and the instant it is due. The thread keeps them in `Due`, a min-heap ordered by instant, then by a sequence number so messages due at the same instant keep the order they were sent in. It sleeps until the next one is due, or until a new message or a clear arrives (`recv_timeout`). `clear` drops what is waiting (a stop or a seek). Dropping the sender ends the thread, which closes the connection.
- Python: `MidiOutput(name)`, `send([(delay ms, bytes)])` with delays held to 0 to 10 s, `clear()`, `close()`, and `MidiOutput.outputs()`. It is registered only with the `native` feature, as `MidiInput` is.
- The input now ignores only system exclusive and active sensing (`Ignore::SysexAndActiveSense`, was `Ignore::All`), so the clock (F8), start, continue, stop and song position reach the page, which follows them. The page drops them unless that input is the one chosen to follow.
- Not reached here: this machine has no ALSA sequencer, so `MidiOutput.outputs()` raises "MIDI support could not be initialized"; the sender's timing is held by the `Due` test, and the engine's route by its test output (backend #midi-out-route).

## Pitch bend and mod wheel in the core, live and rendered (v2.35.0) {#expression}

- refers-to: formwav-dsp/src/synth.rs :: `VIBRATO_HZ`, `VIBRATO_SEMITONES`, `vibrato`, `Expression`, `render_with`, `render_sampled_with`, `Synth` (`bend`, `modulation`, `lfo`, `set_bend`, `set_modulation`, `render`); instruments.rs :: `Instrument` (`bend`, `modulation`, `expression`, `clock`, `shift`, `set_bend`, `set_modulation`), `render` > `shift`, `sub_sample`, `render_with`, `Live::set_bend`, `Live::set_modulation`; render.rs :: `Player` (`live_bend`, `live_modulation`, `reapply_live_expression`, `live_note`, `set_live_patch`, `set_live_instrument`); wasm.rs :: `fw_live_bend`, `fw_live_modulation`; python.rs :: `render_notes`, `render_sampled`, `render_instrument` (`bend`, `modulation`)
- kind: feature
- logged: v2.35.0 · 2026-12-07 · issue #34

- `Expression` holds a performance's bend (semitones) and modulation (0 to 1) as (frame, value) changes, each held until the next. Before the first change each is 0. Non-finite values are dropped and the lists sorted. The pitch offset at a frame is the bend plus `vibrato`: a sine at 5.5 Hz, half a semitone either way at full modulation (formwav's own choice).
- `render` and `render_sampled` are now `render_with` and `render_sampled_with` given an empty expression. With none, each frame's ratio is exactly 1.0. The sampler then reads its position as `t * step`, as before, rather than a running sum, so existing renders are unchanged. The test `no_expression_renders_as_before_and_a_bend_moves_the_pitch` holds this (equal sample for sample) and a 12-semitone bend (880 Hz within 4).
- The built-in synth's oscillator takes `dt` times the ratio each frame, its polyBLEP included. A frame whose bent `dt` reaches 0.5 (Nyquist) adds nothing. A note above Nyquist is still skipped outright when there is no expression.
- The subtractive synth adds the offset (`shift`, worked out once a frame in `render`) to each voice's pitch, after its glide. The drum synth ignores bend and modulation, as drum machines do. Offline, `render_with` puts the expression on the instrument, and its `clock` counts frames from the rendering's start.
- Live: `Player` keeps the last bend and modulation and puts them on any live instrument it makes later (a new patch or instrument kind), so a held bend survives a change of track.
- Python: `render_notes`, `render_sampled` and `render_instrument` take `bend` and `modulation` as lists of (frame, value), empty by default, so older callers are unchanged.
- Measured through the module: a sine A4 bent +2 reads 492 Hz, -12 reads 216 Hz (zero crossings over a quarter second, about 4 Hz resolution); full modulation swings 424.8 to 452.8 Hz (expected 427.4 to 452.9); the subtractive synth and the sampler bent +2 read 492 Hz. `cargo test --features native` passes.

## A CLAP plug-in without state renders (v2.26.3) {#host-stateless-2-26-3}

### formwav-host/src/offline.rs clap_process · the state is saved only by a plug-in that keeps one
- refers-to: offline.rs :: clap_process (the state extension check and the save after deactivate)
- kind: fix
- logged: v2.26.3 · 2026-11-11

The engine (backend services/plugins.py apply) always passes a file for the state after a CLAP or VST3 render, so the
interface can keep a plug-in's state on the media it made. clap_process refused any plug-in without the state extension
when either a state to load or a file to save into was given, so every stateless CLAP plug-in failed with "the plugin
keeps no state". It now refuses only a state to load (a saved state cannot be given to a plug-in that keeps none) and
skips the save for a plug-in without the extension; fwhost then writes an empty state file and reports state_bytes 0,
and the engine keeps no state for that media. Run: `fwhost process clap` with the clap-gain fixture (no state) and a
state file asked for exits 0 with state_bytes 0; clap-knob (eight bytes of state) still reports state_bytes 8; the gain
fixture given a state to load still refuses it.

---

## Plug-in host and helper fixes (v2.26.2) {#host-fixes-2-26-2}

### formwav-host/src/wav.rs read · every WAV encoding the core reads
- refers-to: wav.rs :: read (the encoding match); the module's first doc line
- kind: fix
- logged: v2.26.2 · 2026-11-10

The engine stores a WAV already at the session's rate byte for byte, and the core (formwav-dsp/src/wav.rs layout)
accepts 8, 16, 24 and 32-bit PCM and 32 and 64-bit float, but fwhost's reader took only 16-bit PCM and 32-bit float. A
24-bit recording (the usual recorder format) failed every CLAP, VST3, LADSPA and AU render and every ARA analyze or render
with "unsupported WAV encoding (format 1, 24 bits)". read now decodes the same six encodings with the core's own scaling
(8-bit offset by 128 over 128, 24-bit sign-extended over 2^23, 32-bit over 2^31, 64-bit float narrowed). Run: a 480-frame
stereo sine written in all six encodings through `fwhost process clap` with the clap-gain fixture; each exits 0 and comes
back at half level (peak 0.25), the 16, 24 and 32-bit PCM and both float outputs equal to four places, 8-bit within its
step.

### formwav-host/src/offline.rs scan, src/params.rs clap_list · each plug-in of a CLAP bundle has its own path
- refers-to: offline.rs :: scan (the CLAP descriptor list and the JSON line); params.rs :: clap_list
- kind: fix
- logged: v2.26.2 · 2026-11-10

clap_process, instrument::render, editor.rs and the core's plugin.rs all open `file.clap#index` for a bundle's other
plug-ins, but scan wrote the bare file path for every descriptor, so formwav's own bundle (De-noise and De-hum) showed two
entries with one id: De-hum rendered De-noise, showed De-noise's controls, and the engine's lookup by path always found
the first. scan now writes `file.clap#<index>` for every descriptor after the first and keeps the bare path for index 0,
so sessions saved before still resolve; clap_list splits `#index` as clap_process does and lists that descriptor's
controls. VST3 modules with several classes are unchanged (left for later: vst3_process, vst3_list and render_vst3 all
take the module's first class, and main.rs picks the VST3 path by its `.vst3` ending, so a class index needs all of them
and a multi-class fixture to check it). Run: formwav-clap built and copied as formwav.clap; `fwhost scan` lists
formwav.clap (De-noise) and formwav.clap#1 (De-hum); `fwhost params clap formwav.clap#1` lists Frequency, Harmonics,
Reduction and Q; `fwhost process clap formwav.clap#1` renders.

### formwav-nyquist/fwnyq.c main · a non-finite double result prints as JSON null
- refers-to: fwnyq.c :: the `#include <math.h>` line; main, case nyx_double
- kind: fix
- logged: v2.26.2 · 2026-11-10

A script whose last value is a non-finite number (`(linear-to-db 0)` on a silent clip, or an overflow) made fwnyq print
`{"type": "double", "value": -inf}` through `%.17g`, which is not JSON; backend nyquist.py's json.loads of that line
raised ValueError and the request answered 500. The case now prints the number only when isfinite and `null` otherwise,
so the engine returns the result with a null value. Run: fwnyq.c syntax-checked with gcc (gnu17, the build's dialect)
against a stand-in sndfile.h (libsndfile's headers are not installed here, so fwnyq was not built or run); the new
branch compiled alone prints lines Python's json.loads reads for -inf, nan and 1.5.

### formwav-host/src/offline.rs json, src/params.rs json · control characters are escaped
- refers-to: offline.rs :: json; params.rs :: json
- kind: fix
- logged: v2.26.2 · 2026-11-10

Both helpers escaped only `\` and `"`. JSON forbids raw characters below 0x20 in a string, so one installed plug-in whose
name, VST3 class name or path held a tab, a newline or another control byte made `fwhost scan` print invalid JSON; backend
plugins.scan caught the ValueError and set the scan to `[]`, and every CLAP, VST3, LADSPA and AU plug-in vanished from
the catalogue (for `fwhost params`, that plug-in showed no controls). Both now also write `\n`, `\r`, `\t` and `\u00XX`
for any other control character. Run: cargo build --locked -p fwhost; the clap-gain fixture copied to a file named with a
tab, a newline, a 0x01 byte, a quote and a backslash; `fwhost scan` of its folder and `fwhost params clap` on it both
parse with Python's json module, the path read back exactly.

---

## Nyquist on Windows with GCC 15 and later (v2.22.3) {#nyquist-mingw-ucrt}

### formwav-nyquist/libnyquist/nyquist/xlisp/xlisp.h, the xlisp sources and nyx.c · xl_setjmp, xl_longjmp
- refers-to: xlisp.h after the `WIN32` block; every former `_setjmp(`/`_longjmp(` call in nyx.c, xlcont.c, xldbug.c, xldmem.c, xleval.c, xlisp.c, xljump.c, xlobj.c, xlread.c
- kind: rationale
- logged: v2.22.3 · 2026-11-05

Upstream xlisp calls `_setjmp` and `_longjmp` (the BSD forms that skip saving the signal mask) and, for `WIN32`, an MSVC-era block in xlisp.h defined `_setjmp` as `setjmp` and `_longjmp` as `longjmp`. MSYS2 UCRT64's setjmp.h uses the name `_setjmp` itself: it defines `_setjmp` as `__intrinsic_setjmpex` and `setjmp(BUF)` as `_setjmp((BUF), __builtin_frame_address(0))`. xlisp's define replaced the CRT's, so `setjmp` led back to `_setjmp`, which the preprocessor does not expand twice, and ended on a call to an undeclared function; GCC 14 and later reject that (formcompiler runs 42116809407 and 42119395850, 2.22.2). #9 made the defines function-like under `__MINGW32__`; that ends on `_setjmp(buf, frame)`, still undeclared under UCRT, because the CRT's own `_setjmp` mapping was overwritten (checked with Fedora's UCRT cross GCC 15.2, mingw-w64 13). No define of `_setjmp` can work there, since the CRT needs that name for its own expansion. So the calls now use `xl_setjmp`/`xl_longjmp`: `setjmp`/`longjmp` for `WIN32` (MSVC as before; MinGW through its setjmp.h untouched), `_setjmp`/`_longjmp` elsewhere, the same tokens macOS and Linux compiled before. No other file in the bundle defines setjmp or longjmp.

### formwav-nyquist/build_fwnyq · -std=gnu17 for the C sources
- refers-to: the `*.c)` case in the compile loop
- kind: rationale
- logged: v2.22.3 · 2026-11-05

GCC 15 changed the default C dialect to C23, where an empty parameter list `f()` means no arguments. The cmt, nyqsrc and xlisp sources declare functions K&R style (`FILE *osaopen();`, `fferror()`), so under C23 36 of the 209 sources fail with "too many arguments" and pointer type errors. MSYS2's GCC is past 15, so Windows would have stopped there once setjmp compiled. gnu17 is the dialect the code was written for and is already the default of Apple clang and of GCC before 15, so macOS and Linux builds are unchanged. Errors stay errors; nothing is silenced.

Verified: with gnu17 the 2.22.2 tree reproduces the CI error exactly, the fixed tree compiles all 209 sources and fwnyq.c with x86_64-w64-mingw32ucrt-gcc 15.2.1 (Fedora 43, ucrt64-crt 13.0.0), and the objects reference `__intrinsic_setjmpex` and `longjmp`, both in libucrt. Not linked or run on Windows here (no UCRT libsndfile in the cross toolchain). The macOS build (Apple clang 21) builds fwnyq, which renders a script and recovers from a script error through `xl_longjmp`.

---

## The macOS helpers' header room (v2.21.8) {#macos-headerpad}

### formwav-nyquist/build_fwnyq, formwav-vamp/build_fwvamp, formwav-lv2/build_fwlv2 · -headerpad_max_install_names on macOS
- refers-to: each script's `Darwin)` LINK; ../src-tauri/gather_macos_libs; ../build_macos_app
- kind: rationale
- logged: v2.21.8 · 2026-10-30

On macOS the three helpers linked Homebrew's libsndfile, portaudio and lilv by their /opt/homebrew paths, so the app ran only where Homebrew had them, and a signed app with the hardened runtime may not load them from there at all. The desktop build now copies those libraries into formwav.app/Contents/Frameworks and rewrites each reference to `@executable_path/../Frameworks/<name>` with install_name_tool (src-tauri/gather_macos_libs). A new name can be longer than the old one (`@executable_path/../Frameworks/libportaudio.2.dylib` against `/opt/homebrew/opt/portaudio/lib/libportaudio.2.dylib`), and ld leaves little room in a Mach-O header by default, so the helpers are linked with `-Wl,-headerpad_max_install_names` on Darwin (Homebrew's own libraries already are). Linux and Windows links are unchanged. Not run here: no macOS machine.

---

## The logarithmic fade and a shape for each fade (PLAN_v13 S5) {#fades-s5}

### src/render.rs · fade_curve, fade_shapes
- refers-to: render.rs :: `FADE_LOGARITHMIC`, `fade_curve`, `fade_shapes`, the clip loop's in_shape and out_shape; tests/fades.rs
- kind: rationale
- logged: v2.14.4 · 2026-10-08

The logarithmic curve is log10(1 + 9x), code 4: 0 at the silent end and 1 at full level like every shape, rising fast and levelling off (half gain, -6 dB, about a quarter of the way in, at x = 0.24), the mirror in feel of the exponential's slow start, which stays the square it has always been, so older sessions sound as they did. A clip keeps one fade code across every binding (wasm, Python, native), so the two edges share it: the low four bits are the fade-in's shape, the high four the fade-out's plus one, zero meaning the fade-in's; every code below 16, which is every code made before, is one shape for both edges, and an older core given a newer code plays it linear, which the interface's chip already asks to rebuild. tests/fades.rs holds every shape to 0 and 1 at its ends, the logarithmic one to log10(3.25), log10(5.5) and log10(7.75) at a quarter, a half and three quarters (0.511883, 0.740363, 0.889302), the code's two halves, and a clip of constant level rendered with a linear fade-in and a logarithmic fade-out sample by sample.

## The true peak, 4x oversampled (PLAN_v13 S3) {#true-peak-s3}

### src/loudness.rs · true_peak, quarter_points
- refers-to: loudness.rs :: `PEAK_HALF`, `quarter_points`, `true_peak`; python.rs :: `true_peak`; tests/bounce.rs
- kind: rationale
- logged: v2.14.2 · 2026-10-08

The export's report gains the true peak (ITU-R BS.1770's 4x oversampled peak, which catches the overs between samples that an encoder or a converter turns into clipping). Each channel is read at four times its rate: its own samples, and the three points a quarter, a half and three quarters of the way to the next, each interpolated from the 12 samples either side (PEAK_HALF) by a sinc under a Kaiser window (beta 8, the Bessel function summed until its terms fall below 1e-12 of the total), each set of 24 weights scaled to sum to one so a constant reads as itself. The weights are worked out once per call, in f64, and the sums run in f64. The points are worked out only near loud samples, where a sample within two either side reaches a quarter (-12 dB) of the channel's sample peak, so a long quiet stretch costs one comparison a sample. true_peak returns the highest reading in dBTP, sample peaks included, or None for digital silence; formwav's own integrated loudness stays the report's, unchanged. tests/bounce.rs: a sine at a quarter of the rate, phased 45 degrees, has every sample at 0.707 of its height (-3.01 dB) and a true peak of 0 dB; the reading is +0.107 dBTP, the overshoot of a sine switched on and off at full height, while the same weights away from the ends read +0.0004 dB; a slow sine's true peak is its sample peak; silence has none.

## The mixer basics in the core (PLAN_v13 S2) {#mixer-s2}

### src/render.rs · a filter's automation on a bus, the pan law, each processor's gain reduction
- refers-to: render.rs :: `bus_fx_spec`, `bus_fx_auto`, `add_bus_stage`, `add_bus_processor`, `add_bus_fx_auto`, `run_bus_chain`, `mix_buses`, `pan_law`, `set_pan_law`, `clip_pan`, `mix_one`, `take_reductions`, `clear_buses`, `add_bus`; wasm.rs :: `fw_add_bus_fx_auto`, `fw_set_pan_law`, `fw_take_reductions`; python.rs :: `render(bus_auto=..., pan_law=...)`; native.rs :: `MixBus.fx_auto`, `Mix.pan_law`; tests/mixer.rs
- kind: rationale
- logged: v2.14.1 · 2026-10-07

Every kind but the five filters now runs on a track's sum (a bus of its own), so a track with an echo or a gate takes its filters onto that bus too; their automation went only to clip chains, so it would have been lost there, as it already was on a track with a compressor. A bus stage's automation is added as a clip's is (the stage, parameter 0 to 2 for frequency, gain and Q, an envelope), for the five filters only, refused otherwise; add_bus_stage now keeps each stage's kind and settings (bus_fx_spec, a processor's as kind 20) so an automated filter can be redesigned. run_bus_chain runs a chain stage by stage over the block as before when nothing on the bus is automated; otherwise it splits the block on the same absolute 32-sample grid the clip chains retune on, redesigns each automated filter from its envelopes at the piece's start, then runs the stages over the piece, so a sweep on a track's bus equals the same sweep on its clip sample for sample (measured in backend/tests/test_mixer.py). The read-ahead is kept: the primed samples are retuned at `from`, the block at `from + ahead`, its own session time.

The pan law (law_gains) is a session setting coded 1 to 3, the three a console offers; 0, and any other code, is the balance every session had, so no old session changes. With p the pan from 0 (left) to 1 (right): 1 is constant power, the cosine and sine of p times a quarter turn, whose squares always sum to one (-3.01 dB each side at the centre); 3 is linear, 1 - p and p, whose gains always sum to one (-6.02 dB); 2 is the geometric mean of the two (-4.52 dB), halfway between them in decibels everywhere. It applies to a mono source only, the clip's pan and its pan automation alike: a stereo source's pan stays the balance it was, its image kept whole at the centre. The centre is measured in the export (tests/mixer.rs, within 0.02 dB of -3.0103, -4.5154 and -6.0206).

take_reductions writes each processor's gain_reduction_db in the order the bus chains and then the master hold them, and returns the count whatever the room, so a caller with too little room knows it was cut. The browser's plan names whose each processor is in the same order.

## formwav-studio and the processor stage {#formwav-studio}

### formwav-studio · the studio processors, and why a crate of their own
- refers-to: native/formwav-studio (Cargo.toml, src/lib.rs, each family's file, tests/studio.rs); formwav-dsp/Cargo.toml (the path dependency)
- kind: rationale
- logged: v2.14.0 · 2026-10-07

PLAN_v13 asks for studio processors beside the core's nineteen live stages: equalisers, dynamics, two reverbs, delay and modulation, colour, pitch and the utilities a mix needs. A core stage is five numbers, made for clip chains and their automation; a processor has named parameters (the channel strip 22, the 7-band EQ 23) and a description an interface draws its controls from. So they are a crate of their own: no dependencies, unsafe code forbidden, no threads, files or clocks, edition 2021 as the core is, so it builds unchanged for wasm32, the Python module and the native output, and its own tests run on it alone (`cargo test` in native/formwav-studio).

The shape: one static catalogue of Specs (id, name, short name, category, and each parameter's id, name, range, default, unit, taper and choices), build() making a processor at a rate with every parameter at its default and every buffer clear, and the Processor trait (set by index in the spec's order, reset, run a stereo block in place, latency, tail, reduction_db). Values are held to their ranges before they reach a processor (Param::clamp: NaN and infinities to the default, switches and choices to whole numbers), so no processor checks its own; nothing allocates while running, every delay line sized at build for the longest setting at that rate; a parameter takes effect at once, since the core makes a stage anew whenever its settings change. The shared parts: the audio EQ cookbook's biquads (Bristow-Johnson) in transposed direct form II run in f64, first-order sections for the odd slopes and Butterworth cascades for the rest, a fourth-order Linkwitz-Riley split whose two bands sum to an all-pass, a one-pole smoother (filters.rs); delay lines read between samples by cubic Hermite interpolation, and a sine for modulation (delay.rs); SplitMix64 noise with a fixed seed for each processor, so a render repeats exactly (rng.rs).

The families: the Band EQ is one cookbook section of seven types; the 7-Band EQ is a low and a high cut of 6 to 24 dB an octave, two shelves and three bells; the Channel Strip is a four-band EQ behind a low cut, a gate and a compressor, the EQ before or after the dynamics. The compressor reads the louder channel (linked), bends into its ratio over a quadratic knee, moves its reduction by attack and release ballistics, can high-pass its sidechain and look ahead (its latency), with makeup and a dry mix; the gate is a downward expander with a hold and a floor; the de-esser splits at its frequency and turns the upper band down 4 to 1 above the threshold, at most its depth, Listen playing that band alone; the maximizer raises the input by the threshold and holds the ceiling with a gain held at its lowest across a look-ahead window and averaged over it, so the gain has come down by the time a peak leaves the delay, then recovers by the release. The Room is a feedback delay network: four all-passes a side, then eight lines fed back through a Householder matrix, each damped and scaled for the decay time; the Plate is the figure-of-eight tank of Dattorro's "Effect Design, Part 1" (J. Audio Eng. Soc., 1997), its lengths scaled from his 29761 Hz to the session's rate and by the size. The modulated delay sways its time with a sine and darkens its repeats; the chorus is a voice a side, the right one's sweep offset by the spread; the flanger sweeps a short delay with feedback of either sign; the phaser sweeps up to twelve first-order all-passes two octaves either side of its centre, the last fed back to the first. Drive bends the raised input by a hyperbolic tangent (Soft), the same off centre with its offset removed for even harmonics (Warm) or a cubic that meets full scale flat (Hard), then a low pass for the tone; the bit crusher cuts the words to its bits and holds each sample until the next tick of its downsampling clock, with hiss; the rectifier folds the negative half up or removes it. Pitch Shift reads a delay line faster or slower than it is written and, when the read head has drifted across the window, hands over to a new head placed where the last few milliseconds best match those under the old one (a search outward from half a window back, a farther candidate taken only when it matches clearly better), crossfading the two, so a steady tone keeps its new pitch without a beat. The utilities: a time offset in milliseconds plus samples, a gain, a trim with a polarity switch, a polarity flip, a DC block (a first-order high pass), a test tone (four waveforms, pink noise as rows of noise each held twice as long as the last, white noise) and dither (triangular at the target word's step, rounded to it; with shaping, each sample's rounding error taken from the next, which moves the noise toward the top of the band; exact silence stays silent).

tests/studio.rs holds each family to what it is for, measured on tones and noise rather than read back from the code: every processor in the catalogue builds at rates from 22.05 to 192 kHz, its defaults in range and one choice a step; silence stays silent, and noise stays finite with every parameter drawn at random across its range; a bell gives its gain at its frequency and a notch takes its frequency out; a cut falls by its slope an octave past its corner; a compressor settles on its curve and reports its look-ahead as latency; a gate closes to its floor; a de-esser turns down the band above its frequency and leaves the rest; a maximizer never passes its ceiling; each reverb decays 60 dB in about its decay time; an octave up puts 440 Hz at 880 Hz and an octave down at 220 Hz; full-wave rectifying doubles a tone; the utilities do exactly what they say; the test tone plays each wave at its level; dither lands on the word's steps, keeps silence and keeps a tone below a step; the delays and modulators delay, sweep and colour. The browser core grew from 635 kB to 758 kB.

### src/fx.rs · Processor, the stage that runs one of the studio processors
- refers-to: src/fx.rs :: `PROCESSOR` (20), `Processor` (design, made, latency, tail, gain_reduction_db, reset, process, process_block, Clone, PartialEq, Debug), `processors_json`, `Stage::processor`, `Stage::process_block`; tests/processors.rs
- kind: rationale
- logged: v2.14.0 · 2026-10-07

A stage's five numbers cannot carry a processor's parameters (the channel strip has 22, the 7-band EQ 23), so a processor is made from a spec: its id, then param=value pairs by the catalogue's parameter ids, each value held to its parameter's range (Param::clamp, NaN to the default), unknown names and malformed pairs skipped, an unknown id refused. Processor builds it at the session's rate, sets every value, then resets, so a stage starts from silence at its settings, in the browser and the export alike. Clone remakes the processor from its id and values (the master chain is cloned for the 5.1 pairs); a processor that cannot be remade passes audio through. process_block runs a block in place, whatever its length; process runs one frame for the chains that still run frame by frame (clip chains, the 5.1 path). Bus and master chains now run stage by stage over each block (Stage::process_block) instead of frame by frame through the whole chain: each stage sees the same input samples in the same order, so the existing stages give the same output (tests/processors.rs checks five kinds sample for sample), and a processor gets a whole block per call. The processor's latency joins Stage::latency, so a bus reads ahead by it as it does for the core's delaying stages; the master is not read ahead (PLAN_v13 S17). processors_json writes the catalogue for the engine and the interface; the interface's copy (frontend/src/engine/processors.ts) is held equal to it by backend/tests/test_processors.py.

### src/render.rs, src/wasm.rs, src/python.rs, src/native.rs · the entries
- refers-to: render.rs :: `add_master_processor`, `add_bus_processor`, the master loop in `render`, `mix_buses`; wasm.rs :: `fw_add_master_processor`, `fw_add_bus_processor`; python.rs :: `render(processors=...)`, `processors()`; native.rs :: `Mix.processors`
- kind: rationale
- logged: v2.14.0 · 2026-10-07

A chain stays a list of six numbers per stage everywhere it travels; a processor's stage is [20, k, 0, 0, 0, 0], k naming its spec in a list carried beside the chains (the worklet's message, the engine's render call, the native output's mix), so the planners, the plan parity test and the worklet keep their shape. The browser passes the spec as bytes through fw_alloc (the audio worklet has no TextEncoder in every browser, and a spec is ASCII).

---

## formwav-dsp/src/synth.rs {#src-synth}

### src/synth.rs · Cutoff and Resonance, the same filter live and rendered
- refers-to: src/synth.rs :: `Patch` (cutoff, resonance), `Lowpass` (design, retune, process), `render`, `Synth` (filter, set_patch, render); tests the_cutoff_takes_the_top_off_and_leaves_the_low_end, the_live_instrument_plays_exactly_what_render_makes
- kind: explainer
- logged: v2.13.0 · 2026-10-07

The Synth tab's two filter knobs. The patch gains cutoff (0 is open, and so is anything at or above 0.45 of the rate) and resonance (the low-pass's Q, 0.707 flat). Lowpass is the RBJ cookbook low-pass in transposed direct form II, in f64, applied to the sum of the voices, once in render() over the whole note buffer and per sample in the live Synth; set_patch retunes the coefficients and keeps the filter's state, so a knob turned while a note holds does not click. Because both paths filter the same sum the same way, the live instrument still renders exactly what render() makes, which its test holds; the cutoff test checks that a 440 Hz saw under a 220 Hz cutoff keeps under half its level, that a 55 Hz sine under 8 kHz changes by under 1 percent, and that a cutoff past 0.45 of the rate leaves the output identical to an open one. cargo test --release --lib: 30 passed.

---

## formwav-dsp/Cargo.toml {#cargo-toml}

### Cargo.toml · crate type and targets
- refers-to: Cargo.toml :: `[lib]`
- kind: todo
- logged: v0.1.0 · 2026-09-28

`rlib` only in v0.1.0. Phase 2 adds the three builds from `DEV_PLAN.md`: a `cdylib` with a pyo3 feature for the engine's offline render, the native build linked into the Tauri shell for realtime I/O, and a wasm32 build for the AudioWorklet. Every dependency added then is cleared against the licensing policy first; none is used now.

---

## formwav-dsp/src/lib.rs {#src-lib}

### src/lib.rs · CRATE_VERSION
- refers-to: src/lib.rs :: `CRATE_VERSION`
- kind: explainer
- logged: v0.1.0 · 2026-09-28

Read from Cargo at compile time, so the crate version is stated once in Cargo.toml and bumped with the other version sites.

---

## formwav-dsp/src/graph.rs {#src-graph}

### src/graph.rs · PortKind
- refers-to: src/graph.rs :: `PortKind`
- kind: rationale
- logged: v0.1.0 · 2026-09-28

Two kinds from the first build, per the v0.0.1 plan decision: `Audio { channels }` with any channel count from 1 to 65,535 (mono, stereo, 5.1, 7.1.4, ambisonic orders all fit), and `Event` for note and control data. MIDI tracks, instruments, surround buses and ambisonic buses then arrive as new nodes, not as a reshaped graph. A zero-channel audio port is refused when the node is added.

### src/graph.rs · connect rules
- refers-to: src/graph.rs :: `Graph::connect`
- kind: rationale
- logged: v0.1.0 · 2026-09-28

A connection is accepted only when both ports exist, the kinds are identical (a stereo output never feeds a 5.1 input directly; up-mix and down-mix are explicit nodes so the conversion is visible and automatable), the edge is new, and it would not close a cycle. Fan-in and fan-out are allowed: several sources into one audio input are summed, several event sources are merged, by the processing code that lands in Phase 2. The cycle check walks forward from the target to see whether it reaches the source.

### src/graph.rs · order
- refers-to: src/graph.rs :: `Graph::order`
- kind: explainer
- logged: v0.1.0 · 2026-09-28

Kahn's algorithm over node indegrees gives the processing order, sources first. Feedback paths (a delay feeding back) will need an explicit one-block delay node rather than a cycle in this graph.

### src/graph.rs · verification v0.1.0
- refers-to: src/graph.rs :: whole module
- kind: explainer
- logged: v0.1.0 · 2026-09-28

`cargo check` passes on Rust 1.98.1. A scratch crate outside the repo exercised the rules once: event to instrument, instrument to bus and bus to master accepted; stereo into 5.1, event into audio, a duplicate edge, a cycle, a zero-channel port and a missing port refused with the matching error; `order()` returned a valid topological order. Clippy was not run: the minimal toolchain lacks the component.

### Cargo.toml · v0.2.0 crate types and the python feature
- refers-to: Cargo.toml :: `[lib]`, `[features]`, `[dependencies]`
- kind: rationale
- logged: v0.2.0 · 2026-09-28

The crate now builds as `rlib` and `cdylib`. The `python` feature pulls in pyo3 0.29.2 (abi3 for Python 3.10 and newer, so one wheel serves every later Python) and compiles `src/python.rs`; without the feature the crate has no dependencies. Every crate the feature resolves was checked with `cargo metadata` before adding: MIT or Apache-2.0 throughout, plus target-lexicon (Apache-2.0 with LLVM exception) and unicode-ident (adds Unicode-3.0), both build-time. The wasm32 build and the native Tauri build still arrive later in Phase 2.

---

## formwav-dsp/pyproject.toml {#pyproject}

### pyproject.toml · maturin build
- refers-to: pyproject.toml :: `[tool.maturin]`
- kind: explainer
- logged: v0.2.0 · 2026-09-28

`backend/oc_install` runs `maturin develop --release -m ../native/formwav-dsp/Cargo.toml` inside the engine's venv; this file turns the `python` feature on and names the module `formwav_dsp`. The version is dynamic, read from Cargo.toml, so it is not a separate version site.

---

## formwav-dsp/src/wav.rs {#src-wav}

### src/wav.rs · what it reads
- refers-to: src/wav.rs :: `layout`, `decode_wav`, `to_f32`
- kind: explainer
- logged: v0.2.0 · 2026-09-28

RIFF WAVE with a `fmt ` and a `data` chunk: PCM 8 (unsigned), 16, 24 and 32 bit, IEEE float 32 and 64 bit, and the extensible header (format tag read from the sub-format GUID). Output is planar f32, one vector per channel, PCM scaled by 2 to the power of (bits minus 1). Chunks are walked with even-byte padding; unknown chunks are skipped.

### src/wav.rs · streaming writers
- refers-to: src/wav.rs :: `layout`, the `data` branch
- kind: warning-context
- logged: v0.2.0 · 2026-09-28

Recorders that stream to disk often leave the data size at 0 or at 0xFFFFFFFF. A size of 0, or one larger than the bytes present, is read as "to the end of the file", then rounded down to whole frames. Verified v0.2.0 with a size-0 file: all 4,800 frames recovered.

### src/wav.rs · not yet
- refers-to: src/wav.rs :: module
- kind: todo
- logged: v0.2.0 · 2026-09-28

RF64 and BW64 (WAV files over 4 GB), and every other container, arrive with the LGPL ffmpeg sidecar import in Phase 7. Rejected encodings name their format tag and bit depth in the error so the engine can say why.

---

## formwav-dsp/src/peaks.rs {#src-peaks}

### src/peaks.rs · layout of a level
- refers-to: src/peaks.rs :: `PeakLevel`, `peak_pyramid`
- kind: explainer
- logged: v0.2.0 · 2026-09-28

Level 0 takes the min and max of every `base` samples (256 by default); each next level folds `factor` blocks of the previous one (4 by default) until a level has `min_blocks` or fewer (64 by default). A level's `data` is per block, then per channel, a min then a max. Higher levels are built from the level below, never from the samples, so a whole pyramid costs little more than level 0.

---

## formwav-dsp/src/python.rs {#src-python}

### src/python.rs · render_notes takes the filter
- refers-to: src/python.rs :: `render_notes` (cutoff = 0.0, resonance = 0.707)
- kind: explainer
- logged: v2.13.0 · 2026-10-07

Two keyword arguments with defaults that leave older callers' sound unchanged; the engine's /api/midi/render passes the patch's values (backend/HASHOUT_LOG.md, app/routers/midi.py).

### src/python.rs · module surface
- refers-to: src/python.rs :: `probe`, `peaks`, `formwav_dsp`
- kind: explainer
- logged: v0.2.0 · 2026-09-28

`probe(bytes)` returns `(sample_rate, channels, frames, format_name)`; `peaks(bytes, base=256, factor=4, min_blocks=64)` returns one `(samples_per_peak, channels, blocks, payload)` tuple per level, where `payload` is little-endian f32 in the level layout above. Decode errors raise `ValueError` with the decoder's message. `__version__` is the crate version. The engine does not yet release the GIL around decoding; that comes with the jobs surface.

---

## formwav-dsp/src/render.rs {#src-render}

### src/render.rs · Player
- refers-to: src/render.rs :: `Player::render`
- kind: explainer
- logged: v0.4.0 · 2026-09-28

Holds decoded sources by small integer id and a flat list of clips (source, start, source_in, length, linear gain). `render` zeroes a stereo pair, adds every clip overlapping the block from its source (mono sources to both sides, channels past two ignored for now), and advances the position. Positions are samples at the session rate; a source at another rate would play at the wrong speed, so the interface leaves such clips out until resampling lands. The graph in graph.rs does not drive playback yet: this flat mixer is the first renderer and becomes graph nodes when buses and effects arrive.

---

## formwav-dsp/src/wasm.rs {#src-wasm}

### src/wasm.rs · fw_live_patch takes the filter
- refers-to: src/wasm.rs :: `fw_live_patch` (cutoff, resonance after gain)
- kind: explainer
- logged: v2.13.0 · 2026-10-07

The worklet's live-patch message passes the session's cutoff and resonance, so the Synth keys, Pads and a MIDI keyboard sound through the same filter the note clips render with. frontend/public/core/formwav_dsp.wasm is built at install (it is not tracked), so a checkout picks the new export up with its next install.

### src/wasm.rs · export surface
- refers-to: src/wasm.rs :: all `fw_*` functions
- kind: rationale
- logged: v0.4.0 · 2026-09-28

A plain C ABI, compiled only for `wasm32`, so the module has no imports and needs no generated JavaScript (33,115 bytes in v0.4.0). JavaScript owns memory through `fw_alloc` and `fw_free`; the player is a boxed pointer from `fw_player_new`. Sample positions cross as f64 because JavaScript numbers cannot carry u64 without BigInt. The same `decode_wav` the engine uses decodes files inside the browser.

### src/wasm.rs · verification v0.4.0
- refers-to: src/wasm.rs :: module
- kind: explainer
- logged: v0.4.0 · 2026-09-28

Built with `cargo build --release --locked --target wasm32-unknown-unknown --lib`; Node listed exactly the ten `fw_*` exports plus `memory` and no imports. In Chromium, an offline render of a 3 s stereo 16-bit WAV through the AudioWorklet and this module matched the source samples exactly (maximum difference 0.0 on both channels) and, at -6 dB track gain, within 3.7e-8.

---

## v0.7.0 · pan, master peaks, native render

### src/render.rs · pan law
- refers-to: src/render.rs :: `pan_gains`, `PlayClip::pan`
- kind: rationale
- logged: v0.7.0 · 2026-09-28

A balance law with constant-power attenuation of the far side: at pan 0 both gains are exactly 1.0, so every unpanned render stays bit-identical to v0.4.0's; panning right by p leaves the right side at 1.0 and scales the left by cos(p times pi/2), and the mirror for left. Hard left and hard right are pinned to exactly 0.0 on the far side: the first version computed cos(pi/2) in f32, which is -4.4e-8 because pi/2 is not exact, and leaked 2.2e-8 (about -153 dBFS) of a mono source into the silent side; it also relied on two different `cos` implementations (native libm and the wasm port) agreeing at that point. Gains are computed once per clip per block, not per sample. Pan is per track; mono sources feed both sides.

### src/render.rs · master peaks
- refers-to: src/render.rs :: `Player::render`, `Player::take_peaks`
- kind: explainer
- logged: v0.7.0 · 2026-09-28

After mixing a block, the absolute peak of each side of the master sum is kept until `take_peaks` reads and resets it. The engine's render reports them; the interface's output meter is not built yet. Loudness (BS.1770) is not measured yet.

### src/python.rs · render()
- refers-to: src/python.rs :: `render`, `RENDER_BLOCK`
- kind: explainer
- logged: v0.7.0 · 2026-09-28

`render(sources, clips, frames)` takes `(id, wav bytes)` pairs and `(source, start, source_in, length, gain, pan)` tuples, decodes with the same `decode_wav`, runs the same `Player` in 128-frame blocks like the worklet, and returns interleaved little-endian f32 bytes with the master peaks. It is the engine's offline renderer and the reference for Phase 2's exit check.

### Phase 2 exit check · native render against the browser's render
- refers-to: src/render.rs, src/python.rs, src/wasm.rs
- kind: explainer
- logged: v0.7.0 · 2026-09-28

The same session (a stereo WAV at -6 dB panned -0.5 and a mono WAV at -3 dB panned +0.75, 480,000 frames) rendered by the interface's playback path (the AudioWorklet and the wasm32 core, run in an OfflineAudioContext) and by the engine's pyo3 core matched exactly: maximum difference 0.0 on both channels. The stated null threshold is 0.0 for sessions like this one; pan values away from 0 and the endpoints use f32 `cos`, which native and wasm computed identically here but are not guaranteed to, so the general threshold is 1e-7 (about -140 dBFS). The comparison is against the realtime renderer's code run offline, not a capture of audible output, which headless Chromium cannot provide.

---

## v0.8.0 · fades and crossfades

### src/render.rs · fade gains
- refers-to: src/render.rs :: `fade_curve`, `PlayClip::fade_in`, `fade_out`, `fade_shape`, `Player::render`
- kind: rationale
- logged: v0.8.0 · 2026-09-28

Fade lengths are in session samples from the clip's start and end; the fade-out is limited to what the fade-in leaves. At clip sample k the fade-in gain is curve(k / F), so the first sample is 0, and the fade-out gain is curve((length - k) / F), so the last sample is 1 / F. Shapes: 0 linear (x), 1 equal power (sin(x times pi/2)). Outside the fade zones the gain is exactly 1.0 and the multiplication order is unchanged, so unfaded renders stay bit-identical to v0.7.0 (verified). A crossfade is a fade-out on the left clip and a fade-in on the right clip over their overlap: linear sums to 1 at every sample (right for correlated material), equal power keeps the sum of squares at 1 (right for uncorrelated material, and 3 dB loud mid-overlap on identical material).

### src/render.rs · verification v0.8.0
- refers-to: src/render.rs :: fades
- kind: explainer
- logged: v0.8.0 · 2026-09-28

On a 440 Hz sine with two aligned clips overlapping by one second: a linear crossfade reproduced the source within 3.0e-8 and the browser and engine renders were identical (0.0); an equal-power crossfade peaked at 1.414 times the source mid-overlap (sqrt 2 is 1.4142) and was exact outside the overlap; a linear 0.5 s fade-in started at 0 and followed k / F within 2.7e-8. Equal-power fades differ between the native and wasm builds by up to 6.0e-8 (about -144 dBFS), because `sin` in native libm and in the wasm libm port round one ulp apart; that is inside the general threshold of 1e-7 stated in v0.7.0. Linear fades use no transcendental function and stay identical.

---

## v0.9.0 · looping

### src/render.rs · sample-accurate loop
- refers-to: src/render.rs :: `Player::render`, `Player::set_loop`, `Player::mix`
- kind: rationale
- logged: v0.9.0 · 2026-09-28

`render` walks the block in spans: while a loop is set and the position is before its end, a span stops exactly at the end, the position wraps to the loop start, and the next span continues in the same block, so a loop point never waits for a block boundary and a loop shorter than a block wraps as often as it needs. Playback that starts past the loop end is not pulled back. `set_loop(start, end)` with end at or before start clears the loop. The clip mixing moved unchanged into `mix`, which adds a span's clips into a slice; peaks are taken over the whole block afterwards. Offline renders (`python.rs`) do not loop: a mixdown is linear.

### src/wasm.rs · fw_set_loop and verification v0.9.0
- refers-to: src/wasm.rs :: `fw_set_loop`; src/render.rs :: `render`
- kind: explainer
- logged: v0.9.0 · 2026-09-28

Checked in Node against the wasm module, sample by sample against the source: a loop of 1000 to 1300 started at 900 produced 900..1299, then 1000..1299 twice, then 1000..1023 over 1,024 frames with no mismatch and ended at 1024; starting at 2000 with the same loop ran linearly to 3024; a cleared loop ran linearly; a 50-sample loop wrapped twice inside one 128-frame block and ended at 528. Unlooped render and playback regressions were unchanged (0.0).

---

## formwav-dsp/src/loudness.rs {#src-loudness}

### src/loudness.rs · BS.1770-4 integrated loudness
- refers-to: src/loudness.rs :: `k_weighting`, `integrated_loudness`
- kind: rationale
- logged: v0.10.0 · 2026-09-28

Both K-weighting stages (the high shelf and the RLB high-pass) are designed for the actual sample rate from the standard's analog prototypes, the approach libebur128 takes, so 44.1 kHz is measured as correctly as 48 kHz; at 48 kHz they reduce to the coefficient table in BS.1770. Filtering runs in f64. Mean-square power per channel comes from prefix sums over 400 ms blocks every 100 ms; channel weights are 1.0 (stereo; surround weights and LFE exclusion arrive with multichannel buses). Blocks at or below -70 LUFS are dropped (absolute gate), then blocks more than 10 LU below the mean of the rest (relative gate). Returns `None` for silence or anything shorter than one block. `python.rs` exposes it as `loudness(interleaved_f32_bytes, channels, rate)`.

### src/loudness.rs · verification v0.10.0
- refers-to: src/loudness.rs :: `integrated_loudness`
- kind: explainer
- logged: v0.10.0 · 2026-09-28

Against the standards' own references: a 997 Hz sine at 0 dBFS in the left channel read -3.010 LUFS (BS.1770 gives -3.01); EBU Tech 3341 cases read -22.993 (1 kHz at -23 dBFS, 48 kHz), -22.991 (the same at 44.1 kHz), -32.993 (-33 dBFS) and -23.014 (the -36, -23, -36 dBFS gating sequence), all inside the stated ±0.1 LU; silence and a 300 ms tone gave no reading. Against pyloudnorm (installed only for the check): formwav read 0.041 to 0.045 LU higher on every signal, white noise included. A constant offset points to a difference in filter design, not in gating or blocking, and the -3.01 reference is met exactly here and missed by 0.042 there, so the evidence favours these filters; the agreement is recorded as within 0.045 LU, not identical.

---

## v0.11.0 · buses

### src/render.rs · bus stage
- refers-to: src/render.rs :: `Bus`, `PlayClip::bus`, `Player::mix_buses`, `Player::mix`
- kind: rationale
- logged: v0.11.0 · 2026-09-28

A clip carries the bus it feeds, 0 meaning master. Each span mixes master clips straight into the output exactly as before, then `mix_buses` sums each bus's clips into a scratch pair and adds it to the output scaled by the bus gain and the bus pan law (the same balance law as tracks). With no buses `mix_buses` returns at once, so master-only sessions are bit-identical to v0.10.0 (verified). The scratch pair lives on the player and only grows, so the audio thread does not allocate per block once warm. A clip naming a bus the player does not have is silent; both planners only emit known buses. Buses are the node that effects attach to in Phase 4; today they only gain and pan. `fw_clear_buses` and `fw_add_bus` in wasm.rs and a `buses` argument to `render` in python.rs carry them.

### src/render.rs · verification v0.11.0
- refers-to: src/render.rs :: buses
- kind: explainer
- logged: v0.11.0 · 2026-09-28

With one track on a bus at -6 dB panned 0.5 and one on master: browser and engine renders identical (0.0); the bus track soloed matched source times bus gain times cos(pi/4) within 4.3e-8; two tracks on one bus matched the sum of their solo renders within 3.7e-8 (the bus sums before its gain, a different rounding order); a muted bus equalled a muted track exactly; removing the bus returned its track to master bit-identical to a session that never had one.

### src/wasm.rs · fw_take_peaks
- refers-to: src/wasm.rs :: `fw_take_peaks`; src/render.rs :: `Player::take_peaks`
- kind: explainer
- logged: v0.17.0 · 2026-09-28

Writes the master-bus peaks since the last call into a two-float buffer the caller owns, then resets them, so each worklet report carries the loudest sample of its own interval. Verified in Node: after one 128-frame block at 0 and at 72,000 the peaks equalled the source block's absolute maxima exactly (0.000336 and 0.399963, then 0.400238 and 0.399963), and a second call without rendering returned 0 and 0.

### src/render.rs · four fade shapes
- refers-to: src/render.rs :: `fade_curve`, `FADE_S_CURVE`, `FADE_EXPONENTIAL`
- kind: explainer
- logged: v0.21.0 · 2026-09-28

`fade_curve` now matches on four codes: 0 linear, 1 equal-power (sine), 2 S-curve (raised cosine, 0.5 - 0.5 cos(pi x)), 3 exponential (x squared); unknown codes stay linear, so older sessions and callers are unchanged. The shape still travels as a `u8` through both bindings, so `wasm.rs` and `python.rs` needed no change. Verified in Node on the wasm32 build: a 24,000-sample fade-in rendered within float32 precision of the source times each formula (linear 2.7e-8, equal-power 5.2e-8, S-curve 8.3e-8, exponential 5.7e-8).

### src/render.rs, src/wasm.rs, src/python.rs · per-track peak metering
- refers-to: src/render.rs :: `PlayClip.track`, `Player::mix`, `Player::meter_tracks`, `Player::take_track_peaks`; src/wasm.rs :: `fw_add_clip`, `fw_take_track_peaks`; src/python.rs :: `render`
- kind: rationale
- logged: v0.22.0 · 2026-09-28

A track's level is the peak of the sum of its clips, which can exceed any single clip's peak where clips overlap, so each track's clips are summed into a meter scratch and measured there (after track gain and pan, before any bus). The pass runs after each rendered segment and never writes to the output; `mix` now takes a clip filter instead of a bus id, doing the same arithmetic in the same order, so the audio is unchanged. The cost is mixing each metered clip twice; tracks become real summing nodes in the Phase 8 graph work, which will remove it. Clips carry a 1-based track number (0 is not metered; engine renders pass 0). Verified in Node on the wasm32 build over 1,125 blocks: output rendered with and without track numbers was bit-identical (0); each track's peaks equalled the peaks of that track rendered alone (0), including an equal-power crossfade overlap on one track; peaks reset after each read.

### src/loudness.rs, src/render.rs, src/wasm.rs · live loudness
- refers-to: src/loudness.rs :: `gated_loudness`, `LiveLoudness`; src/render.rs :: `Player::reset_loudness`, `Player::loudness`, `render`; src/wasm.rs :: `fw_loudness_reset`, `fw_loudness`
- kind: rationale
- logged: v0.27.0 · 2026-09-28

`LiveLoudness` streams the master output through the same K-weighting as `integrated_loudness`, sums energy per 100 ms step, and forms 400 ms blocks on the same boundaries; momentary is the last 4 steps, short-term the last 30 (each only once that much has been measured), and integrated gates all blocks since the last reset. The gating tail of `integrated_loudness` moved into `gated_loudness`, with the same arithmetic in the same order, so the offline and live meters share it. The player feeds its finished output to the meter after the peak scan and never writes to it. Verified in Node on the wasm32 build: stereo 1 kHz sines at -23 and -33 dBFS read -22.993 and -32.993 for M, S and I (EBU Tech 3341's tolerance is 0.1 LU); 10 s of tone then 10 s of silence held I at -23.059 while M and S fell to -inf; metered output bit-identical to unmetered; over the whole 3 s stereo test file the live integrated value was -8.2363 against the engine's offline -8.24.

### src/render.rs, src/wasm.rs, src/python.rs · automation envelopes
- refers-to: src/render.rs :: `Envelope`, `Envelope::value_at`, `PlayClip::gain_env`, `PlayClip::pan_env`, `Player::add_envelope`, `Player::clear_envelopes`, `mix`; src/wasm.rs :: `fw_add_clip`, `fw_add_envelope`, `fw_clear_envelopes`; src/python.rs :: `render`, `RenderClip`
- kind: rationale
- logged: v0.31.0 · 2026-09-28

The player holds an envelope table; a clip may reference a volume envelope (linear gain on top of its own gain) and a pan envelope (replacing its pan), each evaluated per sample by linear interpolation between points, the first and last values held. Volume points arrive in dB as f64 on both paths (wasm and pyo3) and are converted to linear gain once, in Rust, on load, so the browser and the engine compute identical gains. Clips without envelopes keep the exact previous arithmetic. Verified in Node on the wasm32 build: a 0 to -20 dB ramp over 48,000 samples equalled f32 linear interpolation of the gains exactly (0), and the hold after the last point exactly; browser and engine renders with volume automation were identical (0.0 over 480,000 frames), and with pan automation too within 3e-8 (sine and cosine in the two math libraries).

### src/render.rs, src/wasm.rs, src/python.rs · master fader
- refers-to: src/render.rs :: `Player::master_gain`, `Player::set_master_db`, `render`; src/wasm.rs :: `fw_set_master_db`; src/python.rs :: `render` (`master_db`)
- kind: rationale
- logged: v0.34.0 · 2026-09-28

The master fader scales the finished mix after the buses and before the peak scan and live loudness, so those meters report what is heard. The dB value is converted once, in Rust, on both the wasm and pyo3 paths; 0 dB clears the stage entirely rather than multiplying by one, so every session at 0 dB renders exactly as before. Verified in Node on the wasm32 build over 288,000 samples: at 0 dB the output was bit-identical to a player never given a master level, and at -6 dB every sample equalled the unity output times f32(10^(-6/20)) exactly.

### src/render.rs, src/wasm.rs · bus metering
- refers-to: src/render.rs :: `Player::bus_peaks`, `mix_buses`, `Player::take_bus_peaks`; src/wasm.rs :: `fw_take_bus_peaks`
- kind: rationale
- logged: v0.35.0 · 2026-09-28

Each bus is measured as it is added to the mix, after its gain and pan: the contribution is bound to a local, added, and its magnitude kept as that bus's peak, the same multiply and add as before, so the audio cannot change. Peaks are kept in the order buses were added (the player's plan order, which leaves muted buses out) and reset when taken. Verified in Node on the wasm32 build: a two-bus session rendered bit-identically on this core and on the v0.34.0 core, and over 750 blocks bus 1's reported peak equalled the output peak of a player holding only bus 1's clip exactly.

### src/fx.rs, src/render.rs, src/wasm.rs, src/python.rs · realtime track filters (coverage wave 8)
- refers-to: src/fx.rs :: `Biquad`; src/render.rs :: `Player::rate`, `clip_fx`, `meter_fx`, `set_rate`, `add_clip_fx`, `reset_fx`, `mix`, `mix_buses`, `meter_tracks`; src/wasm.rs :: `fw_set_rate`, `fw_add_clip_fx`; src/python.rs :: `render` (`rate`, `fx`)
- kind: warning-context
- logged: v0.61.0 (in progress) · 2026-09-30

The first realtime track effects: RBJ Audio EQ Cookbook biquads (high-pass, low-pass, peak, low and high shelf), designed in f64 at the player's rate and run in f32, transposed direct form II, per channel. A track's chain runs on each of its clips before fades, gain and pan; the filters are linear and time-invariant, so filtering each clip and summing equals filtering the track, which leaves buses untouched (a nonlinear effect such as a compressor would need a true per-track stage). meter_tracks mixes every clip again for its meters, so each clip holds two copies of its chain, one advanced by the audio mix and one by the meter pass, each once a block; a shared state would have advanced twice. Seeks and loop wraps clear the filters' memory, as a fresh render would. Both bindings take the rate and stages; the Python render's new arguments have defaults, so existing callers are unchanged. The first high-pass unit test failed on its own measurement (sample peaks of an 8 kHz sine, 6 samples a cycle, read -0.56 dB through a flat filter); a throwaway probe measured the filter at -40.02 dB at 100 Hz as theory gives, and the tests now measure by RMS. Verified: cargo test (high-pass, peak, refusals) and the locked native, python and wasm32 builds pass; through the export render, a 1 kHz high-pass moved 100 Hz by -40.03 dB and 5 kHz by -0.01 dB, a bypassed stage rendered byte for byte as none, and a +6 dB peak at 1 kHz gave +6.00 dB.

### src/render.rs, src/wasm.rs, src/python.rs · a master filter chain (coverage wave 8)
- refers-to: src/render.rs :: `Player::master_fx`, `clear_master_fx`, `add_master_fx`, `reset_fx`, `render`; src/wasm.rs :: `fw_clear_master_fx`, `fw_add_master_fx`; src/python.rs :: `render` (`master_fx`)
- kind: explainer
- logged: v0.62.0 (in progress) · 2026-09-30

The master stack: a chain run on the summed mix, after the tracks and buses and before the master gain, so the meters and loudness see it. It runs inside the block loop on each span right after that span is mixed, so a loop wrap's reset falls exactly where a fresh render would start; seeks reset it too. As a single signal path it is also where a nonlinear stage can go later. The Python render's new argument defaults to empty. Verified through the export render: a 2 kHz master high-pass moved 100 Hz by -52.14 dB, 1 kHz by -12.38 dB (theory -12.3) and 5 kHz by -0.10 dB; a bypassed master stage rendered byte for byte as none; a track low-pass with a master peak combined as expected (-34.62 dB at 5 kHz, the low-pass's -40 plus the peak's 6).

### src/fx.rs, src/render.rs, src/wasm.rs, src/python.rs · a compressor; stage chains on buses and the master (coverage wave 8)
- refers-to: src/fx.rs :: `Compressor`, `Stage`, `COMPRESSOR`; src/render.rs :: `Player::bus_fx`, `master_fx` (stages), `add_master_stage`, `add_bus_stage`, `clear_buses`, `add_bus`, `mix_buses`, `reset_fx`; src/wasm.rs :: `fw_add_master_stage`, `fw_add_bus_stage`; src/python.rs :: `render` (`chains`)
- kind: rationale
- logged: v0.63.0 (in progress) · 2026-09-30

A compressor (feed-forward, stereo-linked, hard knee, gain reduction in dB smoothed with attack and release, makeup gain) cannot run per clip as the filters do, being nonlinear, so it runs where a signal is already summed: bus and master chains now hold stages (a filter or a compressor), run a stereo frame at a time on the bus's sum before its gain and pan, and on the mix before the master gain. The plan gives a track holding a compressor a bus of its own carrying its whole chain in order; filter-only tracks keep the per-clip path. Bus chains stay parallel to the buses and reset with them; the python render takes ordered `chains` (bus by add order, or master), defaulting to empty. Verified: cargo test (the static curve, -6 dBFS through -20 dB at 4:1 within 1 dB of -16.5; a quiet sine unchanged within 0.05 dB) and the locked builds; through the export render a track compressor gave -16.00 dBFS where the static curve gives -16.51 (0.5 dB, the peak detector easing between waveform peaks), a quiet tone through the track's own bus came out at -33.9794 dBFS with and without it (the bus adds nothing), the master compressor matched the track's, and the per-clip high-pass regression held at -40.03 dB.

### src/onsets.rs, src/python.rs · transient detection (coverage wave 10)
- refers-to: src/onsets.rs :: `detect`; src/python.rs :: `onsets`
- kind: warning-context
- logged: v0.64.0 (in progress) · 2026-09-30

Transient detection: the mono mix is first-differenced (attacks over sustained tones), cut into 256-sample frames whose energy is taken in dB; an onset is a local peak of the energy rise above both a threshold (18 dB at sensitivity 0 down to 4 dB at 1) and the local median, at least 50 ms from the last, placed on its frame's largest first-difference sample. Verified: cargo test (a five-click train found within 2 samples of each click; silence and a steady tone give none); through the engine, decaying noise bursts over a sustained 110 Hz tone at 0.30, 0.80, 1.55, 2.10 and 2.70 s were found within 0.5 to 2.4 ms, with no false onsets. Stated limit: 0.4 ms rectangular clicks buried in white noise were missed at sensitivity 0.5 (the noise's high frequencies dominate the first difference) and found at 0.85 (6 of 7) and 1.0 (all 7, exactly on time).

### src/render.rs · per-track metering in one pass over a (track, start) order, not one mix per track (playback at 2048 tracks)
- refers-to: src/render.rs :: `Player::order`, `order_dirty`, `ensure_order`, `mix_one`, `meter_tracks`
- kind: warning-context
- logged: v0.95.0 (in progress) · 2026-10-01

The v0.94.0 finding at 2048 tracks (the realtime thread taking the whole core, the kernel throttling it) was this: `meter_tracks` called `mix` once per track with a selector, and `mix` iterates every clip, so per 128-sample block the core made tracks times clips visits, 4.2 million at 2048 tracks and 1.5 billion per second, with a meter-buffer fill per track besides. The per-clip body of `mix` is now `mix_one`, which tests the clip's overlap with the block before touching its source or pan; `mix` keeps its selector for the bus and main passes; `meter_tracks` walks a `(track, start)`-sorted index of clip positions (rebuilt lazily after `clear_clips` or `add_clip`) in one pass, a run per track, and meters a run only when one of its clips overlaps the block, so the cost per block is one visit per clip plus the mix of the clips that actually sound. The audio and the peaks are unchanged: a clip that did not overlap did nothing in the old path either, so biquad state advances identically. Verified: cargo test 7 passed; through the wasm core in Chromium with the v0.93.0 protocol, 2048 tracks laid end to end start playing 257 ms after Space and 2048 with 80 clips overlapping 448 ms, both holding real time exactly (position against wall time to the sample, ratio 1.0) where both had hung the page past 250 s; verify_track_meters.py, verify_play.py and verify_loop.py unchanged and passing. The remaining decay in the page's responsiveness during that run was on the main thread (the player's report queue), fixed in the same release.

### src/render.rs, src/wasm.rs · sources that stream in: allocated silent, written as pieces arrive
- refers-to: src/render.rs :: `Player::alloc_source`, `Player::write_source`, the `a_streamed_source_plays_what_was_written_and_silence_elsewhere` test; src/wasm.rs :: `fw_source_alloc`, `fw_source_write`
- kind: explainer
- logged: v1.11.0 (in progress) · 2026-10-01

A long file had to arrive whole before it could play. A source can now be allocated silent at its full length and filled with interleaved frames written at any offset (clipped to the length; an unknown source or an offset past the end writes nothing), so the player can start on the piece under the playhead and fill the rest behind it. Verified: the new unit test (written frames read back, silence around them, writes clipped at the end, unknown sources ignored) and the other seven pass; through the wasm core a 70 s stereo file streamed in 2 s pieces and bounced matched the engine's export to 0.0 at 3371 points across the file. Stated: the source is still held whole in memory once filled; this changes when the audio arrives, not how much is held.

---

## formwav-dsp/src/fx.rs {#src-fx}

### src/fx.rs · Stage::latency names every stage that delays, and where that delay is cancelled
- refers-to: src/fx.rs :: `Stage::latency`; src/render.rs :: `mix_buses`, `mix_one`; backend app/services/render.py :: `plan`; frontend src/audio/player.ts :: `planClips`
- kind: warning-context
- logged: v2.12.5 (in progress) · 2026-10-06

Its doc comment said every stage but Voice runs without delay; DeClick (round(rate × 0.0035) + 4 samples, 172 at 48 kHz) and DeReverb (1023 samples) delay theirs too, and it now says so. The core cancels a chain's latency only on a bus, reading the bus's clips that far ahead (mix_buses, primed after a seek, a loop's wrap or a new stage). The de-click entry below calls it "compensated as Voice's is", but the planners that choose a stage's chain sent only a compressor, a reverb or the dialogue isolate to a track's own bus, so de-click and de-reverb on a track played and exported late by those amounts until v2.12.5 added them to that rule (the backend log's render entry; the measurements there). A clip's chain (mix_one) and the master chain have no read-ahead, so these stages there still play late: a read-ahead per clip chain would belong in mix_one with priming state per chain as the buses keep (bus_primed), and the master's would read the whole mix ahead.

### De-reverb in the live rack, and an FFT in the core
- refers-to: native/formwav-dsp/src/fx.rs (Fft; DeReverb, kind 19; tests); backend/app/services/render.py; frontend/src/engine/document.ts, src/audio/player.ts, src/ui/lanes.ts, src/ui/inspector-pane.ts, src/ui/editor-tabs.ts, src/ui/browser-effects.ts; sidecar verification/verify_dereverb.py
- kind: explainer
- logged: v2.11.5 (in progress) · 2026-10-06

The rest of L6. The core had no FFT, so it gained one (iterative radix-2, in place) and a short-time stage on it: late reverberation suppression (Lebart et al. 2001, Habets 2007). Reverb decays at a known rate for a reverb time, so the late reverberation in a band is predicted from the band's power 50 ms before, decayed by that much; a spectral gain takes it out, floored at the reduction allowed, smoothed over time, one gain for both channels; 1024-point frames 256 apart with square-root Hann windows, 1023 samples behind, reported as latency. Rust tests: the FFT against a direct transform; at no reduction the input back delayed within 1e-4 (the first run failed by 1.08, a frame written N places along its ring, found and fixed); bursts in a 1 s room, the tail over 6 dB down and the bursts within 2 dB. Through the export renderer on the JFK speech in a synthetic room (T60 0.8 s, direct and reverberant energy equal), swept: at most 6 dB was the one setting that improved every reading (the tail in the pauses from -23.4 to -25.6 dB against the speech, SI-SDR from -1.7 to -0.5 dB, DNSMOS overall 2.24 to 2.28, background 2.85 to 3.02, speech 2.94 to 2.92), and is the default; at 12 dB the tail went to -26.5 dB but speech quality fell (overall 2.19), as spectral subtraction trades. Wired as de-hum and de-click were; a default edit's guard caught Denoise's export default sharing the line's text and left it alone. In Chromium: 19 effects, De-reverb in all four add lists, a session played with it, no layout shift, no page error.

### Restoration in the live rack: de-hum and de-click while playing
- refers-to: native/formwav-dsp/src/fx.rs (DeHum, kind 17; DeClick, kind 18; tests); backend/app/services/render.py; frontend/src/engine/document.ts, src/audio/player.ts, src/ui/lanes.ts, src/ui/inspector-pane.ts, src/ui/editor-tabs.ts, src/ui/browser-effects.ts; sidecar verification/verify_live_restoration.py
- kind: explainer
- logged: v2.11.3 (in progress) · 2026-10-06

The comparison's L6: repair only offline. Two stages join the core, so they run live in the browser's rack and in export alike. De-hum: notches (RBJ, f64 state) at the hum's frequency and its harmonics, no latency. De-click: a click is a second-difference residual far above its running level (threshold times it, above -80 dBFS, after a 20 ms warm-up); a run longer than a click is an onset and is left alone; a click is replaced by cubic Hermite interpolation from the samples either side, which the stage sees by running 3.5 ms behind, reported as latency and compensated as Voice's is. The first tests caught two faults: de-hum's measurement inside the notch's 0.16 s settling (the test now measures after it), and de-click repairing onsets from silence and over-long runs (now a warm-up, and long runs abandoned). Rust tests: harmonics of 60 Hz over 40 dB down, 1 kHz within 0.5 dB; clean audio through de-click bit-exact, ten clicks repaired within 0.05. Through the export renderer on the JFK speech: the hum alone, each of eight harmonics down 122 to 197 dB; the speech alone, -0.23 dB in level and 0.033 dB on average in its spectrum away from the notches; 40 clicks, the worst error at a click 0.60 before and 0.006 after; clean speech through de-click, 46 samples of 527,828 changed (transients taken for clicks). Wired through the document, the player's two maps, automation (none for these), the export table, the inspector's lists and cards and the effects browser's Repair group; TypeScript caught three places treating any unnamed kind as a filter. De-reverb live is not built: it needs a spectral stage with its own latency, the next of L6.

---

## formwav-dsp/src/native.rs {#src-native}

### Native capture: every channel of an interface, through the engine
- refers-to: native/formwav-dsp/src/native.rs (NativeInput, input_devices, build_input); src/python.rs (NativeInput, native_input_devices); backend/app/routers/native_audio.py (/api/audio/inputs, /record/start, /record/levels, /record/stop); sidecar verification/native_capture
- kind: explainer
- logged: v2.10.8 (in progress) · 2026-10-06

The comparison's Multitrack recording row, past two inputs. A browser takes at most two channels of one interface (measured, and sourced, at the previous entry in the interface's log), so capture of more goes through the engine: NativeInput opens an interface through cpal on its own thread, as the native output does, with the most channels it offers at the rate or the count asked (as an I/O set-up names an interface's width), a 1024-frame buffer within the device's range (a device's default can reach for the top of a very wide range), and float or integer samples converted to float. Its callback takes the lock rather than trying it, unlike the output's: a missed render is silence, a missed capture would be a hole in the take. The engine drains the take every quarter second into a file per track holding that track's channels, so a long take with many channels never sits whole in memory, and on stop each becomes a float WAV in the media store with the take's start on the engine's clock. Checked against a virtual eight-channel ALSA interface fed through a pipe at real-time pace with a tone per channel and a click on every channel each half second: the interface listed, opened at eight channels, levels of 0.2 on every channel mid-take (the tones' level), eight takes of one channel each at the same length, each its own channel's tone, and the clicks on identical frames in all eight. Not yet measured: that virtual interface is not clocked (ALSA's null plugin under it runs about 2.1 times real time and pads silence), so level and frequency fidelity in real time wait for a clocked interface; the harness is kept in the sidecar. The recorder choosing native capture for such an interface, and placing its takes, comes next.

---

## formwav-dsp/tests/stages.rs {#tests-stages}

### tests/stages.rs · the live effect kinds held to the interface's catalogue
- refers-to: tests/stages.rs :: CATALOGUE, and every test in the file
- kind: rationale
- logged: v2.12.5 · 2026-10-06

PLAN_v11's 4.1, written on the owner's explicit ask (2026-10-06: "Write the tests now", answering whether the tests dev-rules bans unasked should be written). Each of the 19 live kinds is held to what the interface promises in frontend/src/ui/editor-tabs.ts (label, one-line promise, parameter ranges and defaults), through the crate's public Stage API only, so the tests read the promise and not the implementation. Over every kind: designs at 44.1, 48 and 96 kHz; stays finite and under 1000 at every corner of its ranges against a hostile signal (full-scale noise, DC, ±4 impulses, a +12 dB tone); silence stays silent; reset leaves no tail; the latency it reports is where its output correlates best with its input; and the settings the catalogue makes neutral (mix 0, depth 0, ratio 1, 0 dB, strength 0) give the input back with the residual under -60 dB. The catalogue's two numbers hold: De-reverb 21 ms and De-click 3.5 ms behind at 48 kHz. Per kind, the untested ones: the low-pass and both shelves, echo repeats at the delay each the feedback times the last, the limiter never past its ceiling by 0.1 dB (a +12 dB tone and noise, two ceilings) and leaving audio under it untouched, the gate reaching its range in a long gap while keeping what is above the threshold and closing faster at a shorter release, tremolo dipping 8 times in 2 s at 4 Hz and steady at depth 0, chorus and flanger moving a steady tone by more than 6 dB, the phaser's notch passing over at least two of four tones, and dialogue isolate equal to RNNoise (nnnoiseless) called directly to within 1e-5 once aligned by a frame, taking room-like noise down more than 10 dB and leaving it at strength 0.

Two first runs failed, and neither failure was a fault in the DSP: dialogue isolate took full-band white noise down only 1.1 dB, which a probe showed is RNNoise's own behaviour on that signal (the stage matched nnnoiseless called directly to 0.1 dB; low-passed noise came down 35 to 41 dB), so the test uses room-like noise and checks the stage against RNNoise itself; and the gate's gap measured 23 dB down 0.2 to 0.5 s after the sound stopped, because its release is the time constant of a gain smoothed in linear terms, so a -60 dB range is reached about seven releases later (about 0.7 s at 100 ms; 17 dB down at 0.2 s). The catalogue does not say which a release means, so the test holds what it does say; whether a release should instead move the gain in decibels and reach the range in one release time is the owner's call, reported. rustfmt is not enforced: the crate has never been formatted with it (245 places would change, this file's 25 among them), and running it over the crate is the kind of scripted rewrite dev-rules' SEDO law forbids. Clippy's 18 warnings in the library predate this file, which has none.
