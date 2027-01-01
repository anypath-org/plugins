//! Another program with the clipboard, for the tests on Linux:
//! clip image|file|text <path or text> keeps it there until it is ended,
//! clip get prints what is there.
fn main() {
    let mut c = arboard::Clipboard::new().expect("a clipboard");
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args[0] == "get" {
        if let Ok(f) = c.get().file_list() {
            println!("file {}", f[0].display());
        } else if let Ok(i) = c.get_image() {
            println!("image {}x{} {:?}", i.width, i.height, &i.bytes[..4]);
        } else if let Ok(t) = c.get_text() {
            println!("text {t}");
        }
    }
    #[cfg(target_os = "linux")]
    if args[0] != "get" {
        use arboard::SetExtLinux;
        let set = c.set().wait();
        match args[0].as_str() {
            "image" => {
                let i = image::open(&args[1]).expect("a picture").into_rgba8();
                set.image(arboard::ImageData { width: i.width() as usize, height: i.height() as usize, bytes: i.into_raw().into() })
            }
            "file" => set.file_list(&[&args[1]]),
            _ => set.text(args[1].clone()),
        }
        .expect("a full clipboard");
    }
}
