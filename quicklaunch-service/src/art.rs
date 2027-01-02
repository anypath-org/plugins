//! The pictures the icon can have, drawn in art/ and made by art/make.mjs.
use crate::config::Settings;

pub struct Art {
    pub id: &'static str,
    pub svg: &'static str,
    /// In the form this system wants.
    #[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
    pub file: &'static [u8],
}
macro_rules! arts {
    ($($id:literal),*) => {
        &[$(Art {
            id: $id,
            svg: include_str!(concat!("../art/", $id, ".svg")),
            #[cfg(target_os = "macos")]
            file: include_bytes!(concat!("../art/", $id, ".icns")),
            #[cfg(not(target_os = "macos"))]
            file: include_bytes!(concat!("../art/", $id, ".ico")),
        }),*]
    };
}
pub const ALL: &[Art] = arts!["gradient", "light", "colorful", "simple"];

/// What the user chose, or the first.
pub fn of(s: &Settings) -> &'static Art {
    ALL.iter().find(|a| a.id == s.art).unwrap_or(&ALL[0])
}
