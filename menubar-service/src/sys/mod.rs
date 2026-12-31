//! What differs by system. The program is for macOS only; elsewhere a
//! stand-in keeps the list in a file, for the tests of the view.
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::*;
#[cfg(not(target_os = "macos"))]
mod fake;
#[cfg(not(target_os = "macos"))]
pub use fake::*;

/// How an app is shown: its name and its icon, a PNG in Base64.
pub struct Look {
    pub name: String,
    pub icon: String,
}
