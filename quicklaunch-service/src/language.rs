//! The code holds the Chinese texts; en.json, written by ../../language.mjs
//! from the view's en.js, their English. What the program answers to the
//! view stays Chinese: the view translates it. What it shows itself follows
//! the interface, whose language comes with every request.
use std::collections::HashMap;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

static ENGLISH: AtomicBool = AtomicBool::new(false);

pub fn hear(language: &str) {
    ENGLISH.store(language == "en", Ordering::Relaxed);
}

/// Translates a finished text, values included.
pub fn say(text: &str) -> String {
    if ENGLISH.load(Ordering::Relaxed) { english(text, 0) } else { text.into() }
}

fn english(text: &str, depth: u8) -> String {
    static TABLE: OnceLock<HashMap<String, String>> = OnceLock::new();
    let table = TABLE.get_or_init(|| serde_json::from_str(include_str!("../en.json")).expect("a table of texts"));
    if !text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)) {
        return text.into();
    }
    if let Some(t) = table.get(text) {
        return t.clone();
    }
    // The longest text that fits is the most specific one.
    let found = table.iter().filter_map(|(k, t)| Some((k.len(), t, values(k, text)?))).max_by_key(|(n, t, _)| (*n, *t));
    let Some((_, t, values)) = found else { return text.into() };
    let mut out = t.clone();
    for (i, v) in values.iter().enumerate() {
        out = out.replace(&format!("{{{i}}}"), &if depth < 3 { english(v, depth + 1) } else { v.to_string() });
    }
    out
}

/// The parts of `text` at {0}, {1}… of `key`, which come in this order.
fn values<'a>(key: &str, text: &'a str) -> Option<Vec<&'a str>> {
    let (first, mut key) = key.split_once("{0}")?;
    let mut rest = text.strip_prefix(first)?;
    let mut out = vec![];
    loop {
        let hole = format!("{{{}}}", out.len() + 1);
        let Some((fixed, more)) = key.split_once(hole.as_str()) else {
            out.push(rest.strip_suffix(key)?);
            return Some(out);
        };
        let (value, after) = rest.split_once(fixed)?;
        out.push(value);
        (rest, key) = (after, more);
    }
}

