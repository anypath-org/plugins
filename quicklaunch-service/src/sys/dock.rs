//! The Dock keeps what the user put into it in its preferences, a property
//! list. This only changes such a list; reading and writing is elsewhere.
use plist::{Dictionary, Value};
use std::path::Path;

/// The address of an app as the Dock writes it.
fn url(app: &Path) -> String {
    let mut out = String::from("file://");
    for b in app.to_string_lossy().trim_end_matches('/').bytes() {
        if b.is_ascii_alphanumeric() || b"/-_.~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out + "/"
}
fn apps(prefs: &Value) -> &[Value] {
    prefs.as_dictionary().and_then(|d| d.get("persistent-apps")).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}
pub const ID: &str = "org.anypath.quicklaunch";

/// By its address, or by the identifier, which the Dock adds.
fn is(tile: &Value, app: &str) -> bool {
    let at = |v: &Value, k: &str| v.as_dictionary().and_then(|d| d.get(k)).cloned();
    let data = at(tile, "tile-data");
    if data.as_ref().and_then(|d| at(d, "bundle-identifier")).and_then(Value::into_string).is_some_and(|i| i == ID) {
        return true;
    }
    data
        .and_then(|d| at(&d, "file-data"))
        .and_then(|d| at(&d, "_CFURLString"))
        .and_then(Value::into_string)
        .is_some_and(|u| u.trim_end_matches('/') == app.trim_end_matches('/'))
}

pub fn has(prefs: &Value, app: &Path) -> bool {
    let url = url(app);
    apps(prefs).iter().any(|t| is(t, &url))
}

/// Adds the app at the end, behind what is there. None when the list is not
/// in the expected form or has it already.
pub fn add(mut prefs: Value, app: &Path) -> Option<Value> {
    if has(&prefs, app) {
        return None;
    }
    let file: Dictionary = [("_CFURLString".to_string(), Value::from(url(app))), ("_CFURLStringType".into(), Value::from(15))].into_iter().collect();
    let label = app.file_stem()?.to_string_lossy().into_owned();
    let data: Dictionary = [("file-data".to_string(), Value::from(file)), ("file-label".into(), Value::from(label)), ("file-type".into(), Value::from(41))].into_iter().collect();
    let tile: Dictionary = [("tile-data".to_string(), Value::from(data)), ("tile-type".into(), Value::from("file-tile"))].into_iter().collect();
    prefs.as_dictionary_mut()?.get_mut("persistent-apps")?.as_array_mut()?.push(tile.into());
    Some(prefs)
}
/// None when it is not there.
pub fn drop(mut prefs: Value, app: &Path) -> Option<Value> {
    let url = url(app);
    let list = prefs.as_dictionary_mut()?.get_mut("persistent-apps")?.as_array_mut()?;
    let before = list.len();
    list.retain(|t| !is(t, &url));
    (list.len() < before).then_some(prefs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_and_drops_only_its_own() {
        let mail = add(plist::from_bytes(b"<plist><dict><key>persistent-apps</key><array/><key>tilesize</key><integer>48</integer></dict></plist>").unwrap(), Path::new("/Applications/Mail.app")).unwrap();
        let me = Path::new("/Users/a b/Applications/启动器.app");
        assert_eq!(url(me), "file:///Users/a%20b/Applications/%E5%90%AF%E5%8A%A8%E5%99%A8.app/");
        let both = add(mail.clone(), me).unwrap();
        assert!(has(&both, me) && !has(&mail, me) && apps(&both).len() == 2);
        assert!(add(both.clone(), me).is_none());
        // As the Dock may write it later.
        let other = plist::from_bytes(format!("<plist><dict><key>persistent-apps</key><array><dict><key>tile-data</key><dict><key>bundle-identifier</key><string>{ID}</string></dict></dict></array></dict></plist>").as_bytes()).unwrap();
        assert!(has(&other, me) && drop(other, me).is_some_and(|p| apps(&p).is_empty()));
        assert_eq!(drop(both, me), Some(mail.clone()));
        assert!(drop(mail, me).is_none());
        assert!(add(Value::from(Dictionary::new()), me).is_none());
    }
}
