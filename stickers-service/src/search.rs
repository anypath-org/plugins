//! Finding pictures by a few letters of their names, tags or what is
//! written in them, also by pinyin and its initials.
use crate::library::Item;
use pinyin::ToPinyinMulti;

/// The names of a picture, each with what it counts for.
pub struct Entry(Vec<(Name, i32)>);

/// A name taken apart: each character with the ways to type it.
#[derive(Clone, Debug)]
struct Name(Vec<Sign>);
#[derive(Clone, Debug)]
struct Sign {
    c: char,
    readings: Vec<&'static str>,
    /// A word starts here.
    start: bool,
}

fn small(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

impl Name {
    fn new(text: &str) -> Self {
        let mut out: Vec<Sign> = Vec::new();
        let mut last = ' ';
        for c in text.chars() {
            if c.is_alphanumeric() {
                let mut readings = Vec::new();
                if let Some(all) = c.to_pinyin_multi() {
                    for p in all {
                        if !readings.contains(&p.plain()) {
                            readings.push(p.plain());
                        }
                    }
                }
                let start = !last.is_alphanumeric() || !readings.is_empty() || (c.is_uppercase() && !last.is_uppercase()) || (c.is_ascii_digit() != last.is_ascii_digit()) || !last.is_ascii() && c.is_ascii();
                out.push(Sign { c: small(c), readings, start });
            }
            last = c;
        }
        Self(out)
    }

    /// How well `q` fits, higher is better; None when it does not.
    fn score(&self, q: &[char]) -> Option<i32> {
        let plain = |at: usize| self.0.len() - at >= q.len() && self.0[at..].iter().zip(q).all(|(s, c)| s.c == *c);
        if plain(0) {
            return Some(if self.0.len() == q.len() { 100 } else { 90 });
        }
        let starts = || (0..self.0.len()).filter(|i| self.0[*i].start);
        if starts().any(plain) {
            return Some(75);
        }
        if let Some(at) = starts().find(|i| typed(&self.0[*i..], q, 0)) {
            return Some(if at == 0 { 80 } else { 65 });
        }
        (q.len() > 1 && (0..self.0.len()).any(plain)).then_some(40)
    }
}

/// True when `q` is typed by going through words from the first one: each
/// gives its first letter or more, a Chinese character any part of its
/// pinyin, and only the last may be left unfinished.
fn typed(signs: &[Sign], q: &[char], steps: usize) -> bool {
    if q.is_empty() {
        return true;
    }
    let Some(s) = signs.first() else { return false };
    if steps > 64 {
        return false;
    }
    if s.c == q[0] {
        // The next letter of the word, or on to the next word.
        if typed(&signs[1..], &q[1..], steps + 1) {
            return true;
        }
        if let Some(next) = signs[1..].iter().position(|s| s.start)
            && typed(&signs[1 + next..], &q[1..], steps + 1)
        {
            return true;
        }
    }
    s.readings.iter().any(|r| {
        let same = r.chars().zip(q).take_while(|(a, b)| a == *b).count();
        // All of it, the first letter (or zh, ch, sh), or the end of what was typed.
        (same == r.len() && typed(&signs[1..], &q[same..], steps + 1))
            || (same >= 1 && typed(&signs[1..], &q[1..], steps + 1))
            || (same >= 2 && r.as_bytes()[1] == b'h' && typed(&signs[1..], &q[2..], steps + 1))
            || (same == q.len())
    })
}

impl Entry {
    pub fn new(i: &Item) -> Self {
        let mut names = vec![(Name::new(&i.name), 5)];
        names.extend(i.tags.iter().map(|t| (Name::new(t), 10)));
        names.extend(i.text.as_deref().unwrap_or("").lines().take(20).map(|l| (Name::new(&l.chars().take(60).collect::<String>()), 0)));
        Self(names)
    }
    /// Each word of what is looked for has to be somewhere, or all of it
    /// together.
    fn score(&self, words: &[Vec<char>], whole: &[char]) -> Option<i32> {
        let best = |q: &[char]| self.0.iter().filter_map(|(n, more)| n.score(q).map(|s| s + more)).max();
        best(whole).or_else(|| if words.len() > 1 { words.iter().map(|w| best(w)).min().flatten() } else { None })
    }
}

/// The numbers of the entries that fit, best first. `weight` tells how much
/// each is used, from 0 to 1; use decides between fits of about the same
/// quality, then which is newer.
pub fn find(all: &[Entry], text: &str, weight: impl Fn(usize) -> f32) -> Vec<usize> {
    let text = text.to_lowercase();
    let words: Vec<Vec<char>> = text.split_whitespace().map(|w| w.chars().filter(|c| c.is_alphanumeric()).collect::<Vec<_>>()).filter(|w| !w.is_empty()).collect();
    let whole = words.concat();
    if whole.is_empty() {
        return Vec::new();
    }
    let mut out: Vec<(f32, usize)> = all.iter().enumerate().filter_map(|(i, e)| Some((e.score(&words, &whole)? as f32 + weight(i) * 20.0, i))).collect();
    out.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
    out.into_iter().map(|e| e.1).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(name: &str, tags: &[&str], text: &str) -> Entry {
        Entry::new(&Item { name: name.into(), tags: tags.iter().map(|t| t.to_string()).collect(), text: Some(text.into()), ..Default::default() })
    }

    #[test]
    fn finds_names_tags_and_text() {
        let all = [item("猫猫点头", &["同意"], ""), item("", &["无语", "震惊"], "我真的会谢"), item("", &[], "好的收到\nOK got it"), item("无所谓", &[], "")];
        let of = |q: &str| find(&all, q, |_| 0.0);
        for (q, n) in [("wy", vec![1]), ("wuyu", vec![1]), ("maomao", vec![0]), ("ty", vec![0]), ("收到", vec![2]), ("got", vec![2]), ("sd", vec![2]), ("会谢", vec![1]), ("无语 震惊", vec![1]), ("zj wy", vec![1]), ("猫 震惊", vec![]), ("zzz", vec![]), (" - ", vec![])] {
            assert_eq!(of(q), n, "{q}");
        }
        assert_eq!(of("无"), [1, 3], "a tag counts more than a name");
        assert_eq!(find(&all, "无", |i| if i == 3 { 1.0 } else { 0.0 }), [3, 1]);
    }

    #[test]
    fn long_input_ends() {
        let all = [item(&"aA".repeat(200), &[], &"一".repeat(100))];
        for q in ["a".repeat(180), "y".repeat(59), format!("{}x", "yi".repeat(40))] {
            find(&all, &q, |_| 0.0);
        }
    }
}
