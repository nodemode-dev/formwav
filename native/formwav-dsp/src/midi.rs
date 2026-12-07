//! AU-37: MIDI input read by the engine itself, for the desktop app, whose WebKit WebView has no Web MIDI: midir opens
//! a device through the platform's own MIDI (CoreMIDI on macOS, ALSA's sequencer on Linux, WinMM on Windows) and its
//! callback queues each message with its timestamp; the engine drains the queue and passes the messages to the page,
//! which plays and records them as it does Web MIDI's. The connection lives on a thread of its own (midir's
//! connections are not Send on every platform), so only the queue is shared.

use std::collections::VecDeque;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

/// Messages held for the engine at most: a reader that stops draining loses the oldest, never grows memory without end.
pub const QUEUE_LIMIT: usize = 4096;

/// A message queued as it arrives: midir's timestamp (microseconds) and the bytes; the oldest goes first when full.
pub fn push(queue: &Mutex<VecDeque<(u64, Vec<u8>)>>, stamp: u64, message: &[u8]) {
    if let Ok(mut q) = queue.lock() {
        if q.len() >= QUEUE_LIMIT {
            q.pop_front();
        }
        q.push_back((stamp, message.to_vec()));
    }
}

/// The MIDI input devices, by name.
pub fn inputs() -> Result<Vec<String>, String> {
    let midi = midir::MidiInput::new("formwav").map_err(|e| e.to_string())?;
    Ok(midi.ports().iter().filter_map(|p| midi.port_name(p).ok()).collect())
}

/// One device being read: its messages queue up until drained.
pub struct MidiListener {
    queue: Arc<Mutex<VecDeque<(u64, Vec<u8>)>>>,
    stop: Option<mpsc::Sender<()>>,
    thread: Option<JoinHandle<()>>,
    pub name: String,
}

impl MidiListener {
    /// Opens the device named `name` (as `inputs` names it). System exclusive and active sensing are left out: notes and
    /// controllers are what formwav plays and records, and (P2) the clock, start, continue, stop and song position are
    /// what it follows.
    pub fn open(name: &str) -> Result<MidiListener, String> {
        let queue = Arc::new(Mutex::new(VecDeque::new()));
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let (want, q) = (name.to_string(), queue.clone());
        let thread = std::thread::Builder::new()
            .name("formwav-midi-input".into())
            .spawn(move || {
                let opened = (|| -> Result<midir::MidiInputConnection<()>, String> {
                    let mut midi = midir::MidiInput::new("formwav").map_err(|e| e.to_string())?;
                    midi.ignore(midir::Ignore::SysexAndActiveSense);
                    let port = midi
                        .ports()
                        .into_iter()
                        .find(|p| midi.port_name(p).map(|n| n == want).unwrap_or(false))
                        .ok_or(format!("no MIDI input named {want}"))?;
                    midi.connect(&port, "formwav-input", move |stamp, message, _| push(&q, stamp, message), ()).map_err(|e| e.to_string())
                })();
                match opened {
                    Ok(connection) => {
                        let _ = ready_tx.send(Ok(()));
                        let _ = stop_rx.recv(); // held open until closed
                        connection.close();
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        match ready_rx.recv() {
            Ok(Ok(())) => Ok(MidiListener { queue, stop: Some(stop_tx), thread: Some(thread), name: name.to_string() }),
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(_) => Err("the MIDI input thread ended before opening".into()),
        }
    }

    /// The messages that arrived since the last drain, oldest first.
    pub fn drain(&self) -> Vec<(u64, Vec<u8>)> {
        self.queue.lock().map(|mut q| q.drain(..).collect()).unwrap_or_default()
    }
}

impl Drop for MidiListener {
    fn drop(&mut self) {
        drop(self.stop.take()); // the thread's recv ends: it closes the connection
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// P2: the MIDI output devices, by name.
pub fn outputs() -> Result<Vec<String>, String> {
    let midi = midir::MidiOutput::new("formwav").map_err(|e| e.to_string())?;
    Ok(midi.ports().iter().filter_map(|p| midi.port_name(p).ok()).collect())
}

enum Out {
    At(std::time::Instant, Vec<u8>),
    Clear,
}

/// P2: messages waiting to be sent, earliest first (the sequence keeps the order of ones due at the same moment).
#[derive(Default)]
pub struct Due {
    heap: std::collections::BinaryHeap<std::cmp::Reverse<(std::time::Instant, u64, Vec<u8>)>>,
    seq: u64,
}

impl Due {
    pub fn push(&mut self, at: std::time::Instant, bytes: Vec<u8>) {
        self.seq += 1;
        self.heap.push(std::cmp::Reverse((at, self.seq, bytes)));
    }

    pub fn next_at(&self) -> Option<std::time::Instant> {
        self.heap.peek().map(|r| r.0 .0)
    }

    /// The messages due by `now`, in order.
    pub fn take_due(&mut self, now: std::time::Instant) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        while self.next_at().is_some_and(|t| t <= now) {
            if let Some(std::cmp::Reverse((_, _, bytes))) = self.heap.pop() {
                out.push(bytes);
            }
        }
        out
    }

    pub fn clear(&mut self) {
        self.heap.clear();
    }

    pub fn len(&self) -> usize {
        self.heap.len()
    }

    pub fn is_empty(&self) -> bool {
        self.heap.is_empty()
    }
}

/// P2: one device written to, from a thread of its own (midir's connections are not Send on every platform): each
/// message waits there until its time, so the page can send a little ahead and the device still hears it on time.
pub struct MidiSender {
    tx: Option<mpsc::Sender<Out>>,
    thread: Option<JoinHandle<()>>,
    pub name: String,
}

impl MidiSender {
    /// Opens the output named `name` (as `outputs` names it).
    pub fn open(name: &str) -> Result<MidiSender, String> {
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        let (tx, rx) = mpsc::channel::<Out>();
        let want = name.to_string();
        let thread = std::thread::Builder::new()
            .name("formwav-midi-output".into())
            .spawn(move || {
                let opened = (|| -> Result<midir::MidiOutputConnection, String> {
                    let midi = midir::MidiOutput::new("formwav").map_err(|e| e.to_string())?;
                    let port = midi
                        .ports()
                        .into_iter()
                        .find(|p| midi.port_name(p).map(|n| n == want).unwrap_or(false))
                        .ok_or(format!("no MIDI output named {want}"))?;
                    midi.connect(&port, "formwav-output").map_err(|e| e.to_string())
                })();
                let mut connection = match opened {
                    Ok(c) => {
                        let _ = ready_tx.send(Ok(()));
                        c
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                };
                let mut due = Due::default();
                loop {
                    let wait = due.next_at().map(|t| t.saturating_duration_since(std::time::Instant::now()));
                    let got = match wait {
                        Some(d) => rx.recv_timeout(d),
                        None => rx.recv().map_err(|_| mpsc::RecvTimeoutError::Disconnected),
                    };
                    match got {
                        Ok(Out::At(at, bytes)) => due.push(at, bytes),
                        Ok(Out::Clear) => due.clear(),
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                    for bytes in due.take_due(std::time::Instant::now()) {
                        let _ = connection.send(&bytes);
                    }
                }
                connection.close();
            })
            .map_err(|e| e.to_string())?;
        match ready_rx.recv() {
            Ok(Ok(())) => Ok(MidiSender { tx: Some(tx), thread: Some(thread), name: name.to_string() }),
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(_) => Err("the MIDI output thread ended before opening".into()),
        }
    }

    /// Sends `bytes` after `delay` (at once for zero).
    pub fn send(&self, delay: std::time::Duration, bytes: Vec<u8>) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(Out::At(std::time::Instant::now() + delay, bytes));
        }
    }

    /// Drops every message still waiting (a stop or a seek: what was scheduled no longer belongs).
    pub fn clear(&self) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(Out::Clear);
        }
    }
}

impl Drop for MidiSender {
    fn drop(&mut self) {
        drop(self.tx.take()); // the thread's recv ends: it closes the connection
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{push, Due, QUEUE_LIMIT};

    /// P2: an output's waiting messages leave in time order (the same time in the order sent), only once due, and a
    /// clear drops what still waits.
    #[test]
    fn due_messages_leave_in_time_order_and_a_clear_drops_them() {
        let t0 = std::time::Instant::now();
        let ms = |n: u64| t0 + std::time::Duration::from_millis(n);
        let mut due = Due::default();
        due.push(ms(30), vec![0x80, 60, 0]);
        due.push(ms(10), vec![0x90, 60, 100]);
        due.push(ms(10), vec![0x90, 64, 100]);
        assert_eq!(due.take_due(ms(5)), Vec::<Vec<u8>>::new());
        assert_eq!(due.take_due(ms(10)), vec![vec![0x90, 60, 100], vec![0x90, 64, 100]]);
        assert_eq!(due.next_at(), Some(ms(30)));
        due.clear();
        assert!(due.is_empty() && due.take_due(ms(40)).is_empty());
    }
    use std::collections::VecDeque;
    use std::sync::Mutex;

    /// AU-37: messages queue in order with their stamps, and a full queue drops its oldest rather than growing.
    #[test]
    fn the_queue_keeps_order_and_its_limit() {
        let q = Mutex::new(VecDeque::new());
        push(&q, 10, &[0x90, 60, 100]);
        push(&q, 20, &[0x80, 60, 0]);
        let got: Vec<_> = q.lock().unwrap().iter().cloned().collect();
        assert_eq!(got, vec![(10, vec![0x90, 60, 100]), (20, vec![0x80, 60, 0])]);
        for i in 0..(QUEUE_LIMIT as u64 + 5) {
            push(&q, 100 + i, &[0x90, 64, 1]);
        }
        let g = q.lock().unwrap();
        assert_eq!(g.len(), QUEUE_LIMIT);
        // QUEUE_LIMIT + 7 pushed in all: the seven oldest (stamps 10, 20 and 100 to 104) went first
        assert_eq!(g.front().unwrap().0, 105);
    }
}
