//! The list behind System Settings › Menu Bar: a property list of
//! alternating keys and values, one pair per app. Only `isAllowed` is ever
//! changed; everything else goes back as it came.
use plist::Value;
use std::io::Cursor;

pub struct List(Vec<Value>);

fn bundle(key: &Value) -> Option<&str> {
    key.as_dictionary()?.get("bundle")?.as_dictionary()?.get("_0")?.as_string()
}
fn allowed(value: &Value) -> Option<bool> {
    value.as_dictionary()?.get("isAllowed")?.as_boolean()
}

impl List {
    /// None when the list does not look as expected.
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        let Value::Array(all) = Value::from_reader(Cursor::new(bytes)).ok()? else { return None };
        let known = all.len() % 2 == 0 && (all.is_empty() || all.chunks(2).any(|p| bundle(&p[0]).is_some() && allowed(&p[1]).is_some()));
        known.then_some(Self(all))
    }

    pub fn bytes(&self) -> Option<Vec<u8>> {
        let mut out = Vec::new();
        plist::to_writer_binary(&mut out, &self.0).ok()?;
        Some(out)
    }

    /// The apps and whether they may show icons. An app with several
    /// entries may when one of them may.
    pub fn apps(&self) -> std::collections::BTreeMap<String, bool> {
        let mut out = std::collections::BTreeMap::new();
        for pair in self.0.chunks(2) {
            if let (Some(id), Some(on)) = (bundle(&pair[0]), allowed(&pair[1])) {
                *out.entry(id.to_string()).or_insert(false) |= on;
            }
        }
        out
    }

    /// True when something changed.
    pub fn set(&mut self, id: &str, on: bool) -> bool {
        let mut changed = false;
        for pair in self.0.chunks_mut(2) {
            if bundle(&pair[0]) == Some(id)
                && allowed(&pair[1]) == Some(!on)
                && let Some(d) = pair[1].as_dictionary_mut()
            {
                d.insert("isAllowed".into(), Value::Boolean(on));
                changed = true;
            }
        }
        changed
    }
}

/// A list as the system keeps it, for tests and the stand-in system.
#[cfg(any(test, not(target_os = "macos")))]
pub fn sample(apps: &[(&str, bool)]) -> Vec<u8> {
    use plist::Dictionary;
    let mut all = Vec::new();
    for (i, (id, on)) in apps.iter().enumerate() {
        let inner = Dictionary::from_iter([("_0", Value::from(*id))]);
        all.push(Value::Dictionary(Dictionary::from_iter([("bundle", Value::Dictionary(inner))])));
        all.push(Value::Dictionary(Dictionary::from_iter([
            ("isAllowed", Value::Boolean(*on)),
            ("location", Value::from(i as u64)),
            ("menuItemLocations", Value::Array(vec![Value::Data(vec![1, 2, 3]), Value::Real(1.5)])),
        ])));
    }
    // A kind of entry this program does not know.
    all.push(Value::Dictionary(Dictionary::from_iter([("path", Value::from("/usr/bin/x"))])));
    all.push(Value::Dictionary(Dictionary::from_iter([("isAllowed", Value::Boolean(true))])));
    List(all).bytes().expect("a property list")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_switch_of_the_app_changes() {
        let before = sample(&[("a", true), ("b", true)]);
        let mut l = List::parse(&before).unwrap();
        assert!(l.set("a", false));
        assert!(!l.set("a", false) && !l.set("missing", false));
        let off = List::parse(&l.bytes().unwrap()).unwrap();
        assert_eq!(off.apps(), [("a".to_string(), false), ("b".to_string(), true)].into());
        let whole = List::parse(&before).unwrap();
        assert_eq!(off.0[2..], whole.0[2..]);
        let mut back = off;
        assert!(back.set("a", true));
        assert_eq!(back.0, whole.0);
    }

    #[test]
    fn an_unknown_shape_is_refused() {
        assert!(List::parse(b"nonsense").is_none());
        let odd = |v: Value| {
            let mut out = Vec::new();
            plist::to_writer_binary(&mut out, &v).unwrap();
            List::parse(&out).is_none()
        };
        assert!(odd(Value::Array(vec![Value::from("a")])));
        assert!(odd(Value::Array(vec![Value::from("a"), Value::from("b")])));
        assert!(odd(Value::Dictionary(Default::default())));
    }
}
