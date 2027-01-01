//! What differs between systems.
#[cfg(not(any(windows, target_os = "macos")))]
mod fake;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;
#[cfg(not(any(windows, target_os = "macos")))]
pub use fake::*;
#[cfg(target_os = "macos")]
pub use macos::*;
#[cfg(windows)]
pub use windows::*;

/// A display in the units that windows are placed in.
pub struct Screen {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    /// Pixels for each point of the design, and these units for each.
    pub scale: f64,
    pub unit: f64,
}

/// Lines without the spaces that readers put between Chinese characters.
pub fn tidy(text: &str) -> String {
    let wide = |c: char| ('\u{2e80}'..='\u{9fff}').contains(&c) || ('\u{ff00}'..='\u{ffef}').contains(&c);
    let mut out: Vec<String> = Vec::new();
    for l in text.lines() {
        let c: Vec<char> = l.trim().chars().collect();
        let l: String = c.iter().enumerate().filter(|(i, x)| !(x.is_whitespace() && (c.get(i + 1).is_some_and(|n| wide(*n)) || i.checked_sub(1).is_some_and(|b| wide(c[b]))))).map(|(_, x)| *x).collect();
        if !l.is_empty() && !out.contains(&l) {
            out.push(l);
        }
    }
    out.join("\n")
}

#[cfg(test)]
mod tests {
    #[test]
    fn tidies() {
        assert_eq!(super::tidy("我 真 的 会 谢 \n\nOK got it\n我真的会谢"), "我真的会谢\nOK got it");
    }
}
