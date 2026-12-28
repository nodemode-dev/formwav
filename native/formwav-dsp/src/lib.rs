pub mod fx;
pub mod graph;
pub mod instruments;
pub mod layout;
pub mod pan;
pub mod loudness;
pub mod multisample;
pub mod wavetable;
pub mod onsets;
pub mod peaks;
#[cfg(feature = "python")]
mod python;
#[cfg(feature = "native")]
pub mod native;
#[cfg(feature = "native")]
pub mod midi;
#[cfg(feature = "native")]
pub mod plugin;
#[cfg(feature = "native")]
pub mod helper;
pub mod render;
pub mod synth;
pub mod wav;
#[cfg(target_arch = "wasm32")]
mod wasm;

pub use graph::{Endpoint, Graph, GraphError, NodeId, NodeSpec, PortKind};
pub use loudness::integrated_loudness;
pub use peaks::{peak_pyramid, peak_pyramid_file, PeakLevel};
pub use render::{PlayClip, Player};
pub use wav::{decode_wav, probe_wav, AudioBuffer, SampleFormat, WavError, WavInfo};

pub const CRATE_VERSION: &str = env!("CARGO_PKG_VERSION");
