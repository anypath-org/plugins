//! Reading pictures in any of the usual formats, and making of them what is
//! kept, shown and copied.
use crate::img::Pic;
use image::codecs::gif::{GifDecoder, GifEncoder, Repeat};
use image::codecs::webp::WebPDecoder;
use image::{AnimationDecoder, DynamicImage, Frame, ImageDecoder, ImageFormat, ImageReader, Limits, Rgba, RgbaImage, imageops};
use std::io::Cursor;
use std::time::Duration;

/// The largest file taken.
pub const BYTES: usize = 10 << 20;
const SIDE: u32 = 8000;
/// Frames of an animation converted from WebP, and what they may hold
/// together in pixels.
const FRAMES: usize = 400;
const PIXELS: u64 = 120_000_000;

/// What is kept of a picture.
pub struct Kept {
    pub bytes: Vec<u8>,
    pub ext: &'static str,
    pub w: u32,
    pub h: u32,
    pub animated: bool,
    /// The first frame.
    pub first: RgbaImage,
}

fn limits() -> Limits {
    let mut l = Limits::default();
    (l.max_image_width, l.max_image_height, l.max_alloc) = (Some(SIDE), Some(SIDE), Some(300 << 20));
    l
}
const UNKNOWN: &str = "不是能识别的图片";
fn bad<E>(_: E) -> String {
    UNKNOWN.into()
}

pub fn format(bytes: &[u8]) -> Option<ImageFormat> {
    use ImageFormat::*;
    image::guess_format(bytes).ok().filter(|f| matches!(f, Png | Jpeg | Gif | WebP | Bmp))
}

/// A still picture the way it is to be looked at: photos say how they are
/// turned.
fn still(bytes: &[u8]) -> Result<RgbaImage, String> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format(bytes).ok_or(UNKNOWN)?);
    reader.limits(limits());
    let mut decoder = reader.into_decoder().map_err(bad)?;
    let turned = decoder.orientation().map_err(bad)?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(bad)?;
    image.apply_orientation(turned);
    Ok(image.into_rgba8())
}

fn gif(bytes: &[u8]) -> Result<impl Iterator<Item = Frame>, String> {
    let mut d = GifDecoder::new(Cursor::new(bytes)).map_err(bad)?;
    d.set_limits(limits()).map_err(bad)?;
    Ok(d.into_frames().map_while(Result::ok))
}

pub fn png(image: &RgbaImage) -> Result<Vec<u8>, String> {
    let mut out = Cursor::new(Vec::new());
    image.write_to(&mut out, ImageFormat::Png).map_err(|e| format!("未能生成图片：{e}"))?;
    Ok(out.into_inner())
}

/// Checks a file and converts what other programs cannot take.
pub fn take(bytes: Vec<u8>) -> Result<Kept, String> {
    if bytes.len() > BYTES {
        return Err("图片超过 10 MB".into());
    }
    let (bytes, ext, first, animated) = match format(&bytes).ok_or(UNKNOWN)? {
        ImageFormat::Gif => {
            let mut frames = gif(&bytes)?;
            let first = frames.next().ok_or(UNKNOWN)?.into_buffer();
            let animated = frames.next().is_some();
            drop(frames);
            (bytes, "gif", first, animated)
        }
        ImageFormat::WebP => {
            let mut d = WebPDecoder::new(Cursor::new(&bytes)).map_err(bad)?;
            d.set_limits(limits()).map_err(bad)?;
            if d.has_animation() {
                let (bytes, first) = converted(d)?;
                (bytes, "gif", first, true)
            } else {
                let first = still(&bytes)?;
                (png(&first)?, "png", first, false)
            }
        }
        ImageFormat::Bmp => {
            let first = still(&bytes)?;
            (png(&first)?, "png", first, false)
        }
        f => {
            let first = still(&bytes)?;
            (bytes, if f == ImageFormat::Png { "png" } else { "jpg" }, first, false)
        }
    };
    let (w, h) = first.dimensions();
    if w == 0 || h == 0 {
        return Err(UNKNOWN.into());
    }
    Ok(Kept { bytes, ext, w, h, animated, first })
}
/// An animated WebP as GIF, which every chat program knows.
fn converted(d: WebPDecoder<Cursor<&Vec<u8>>>) -> Result<(Vec<u8>, RgbaImage), String> {
    let (w, h) = d.dimensions();
    let most = (PIXELS / (w as u64 * h as u64).max(1)).min(FRAMES as u64) as usize;
    let (mut out, mut first) = (Vec::new(), None);
    {
        let mut to = GifEncoder::new_with_speed(&mut out, 10);
        to.set_repeat(Repeat::Infinite).map_err(bad)?;
        for (i, f) in d.into_frames().enumerate() {
            if i >= most {
                return Err("动图太大，无法转换".into());
            }
            let f = f.map_err(bad)?;
            first.get_or_insert_with(|| f.buffer().clone());
            to.encode_frame(f).map_err(|e| format!("未能生成图片：{e}"))?;
        }
    }
    Ok((out, first.ok_or(UNKNOWN)?))
}

/// The first frame of something kept.
pub fn first(bytes: &[u8]) -> Result<RgbaImage, String> {
    if format(bytes) == Some(ImageFormat::Gif) { Ok(gif(bytes)?.next().ok_or(UNKNOWN)?.into_buffer()) } else { still(bytes) }
}

/// Fitted into a square, never larger than it is.
pub fn fitted(image: &RgbaImage, side: u32) -> RgbaImage {
    let (w, h) = image.dimensions();
    let k = (side as f64 / w.max(h) as f64).min(1.0);
    let to = |v: u32| ((v as f64 * k).round() as u32).clamp(1, side);
    if k == 1.0 { image.clone() } else { imageops::resize(image, to(w), to(h), imageops::FilterType::Triangle) }
}
/// In the middle of a square, small ones enlarged, for the window.
pub fn square(image: &RgbaImage, side: usize) -> Pic {
    let (w, h) = image.dimensions();
    let k = (side as f64 / w.max(h) as f64).min(2.0);
    let to = |v: u32| ((v as f64 * k).round() as u32).clamp(1, side as u32);
    let (w, h) = (to(w), to(h));
    let small = imageops::resize(image, w, h, imageops::FilterType::Triangle);
    let mut px = vec![0; side * side * 4];
    let (x, y) = ((side - w as usize) / 2, (side - h as usize) / 2);
    let mut clear = false;
    for (i, row) in small.as_raw().chunks_exact(w as usize * 4).enumerate() {
        let at = ((y + i) * side + x) * 4;
        for (to, p) in px[at..at + row.len()].chunks_exact_mut(4).zip(row.chunks_exact(4)) {
            let a = p[3] as u32;
            clear |= a < 250;
            to.copy_from_slice(&[(p[0] as u32 * a / 255) as u8, (p[1] as u32 * a / 255) as u8, (p[2] as u32 * a / 255) as u8, p[3]]);
        }
    }
    Pic { size: side, px, clear }
}

/// The frames of an animation with how long each is shown, for the window;
/// of a long one only the start.
pub fn moving(bytes: &[u8], side: usize) -> Vec<(Pic, Duration)> {
    let Ok(frames) = gif(bytes) else { return Vec::new() };
    let mut out = Vec::new();
    let mut seen = 0;
    for f in frames {
        seen += f.buffer().len() as u64 / 4;
        if out.len() >= 150 || seen > PIXELS {
            break;
        }
        let wait = Duration::from(f.delay());
        // As browsers do with files that give no time.
        let wait = if wait < Duration::from_millis(20) { Duration::from_millis(100) } else { wait };
        out.push((square(f.buffer(), side), wait));
    }
    out
}

/// On white, for programs that show transparency in black.
pub fn opaque(mut image: RgbaImage) -> RgbaImage {
    for p in image.pixels_mut() {
        let a = p[3] as u32;
        *p = Rgba([0, 1, 2].map(|i| ((p[i] as u32 * a + 255 * (255 - a) + 127) / 255) as u8).into_iter().chain([255]).collect::<Vec<_>>().try_into().expect("four"));
    }
    image
}

/// Stills to read text from: the first, one in the middle and the last,
/// small ones enlarged.
pub fn stills(bytes: &[u8]) -> Vec<RgbaImage> {
    let mut list = Vec::new();
    if format(bytes) == Some(ImageFormat::Gif) {
        let n = gif(bytes).map_or(0, |f| f.take(FRAMES).count());
        let wanted = [0, n / 2, n.saturating_sub(1)];
        list.extend(gif(bytes).into_iter().flatten().take(n).enumerate().filter(|(i, _)| wanted.contains(i)).map(|(_, f)| f.into_buffer()));
    } else {
        list.extend(still(bytes));
    }
    list.into_iter()
        .map(|i| {
            let i = opaque(i);
            let long = i.width().max(i.height());
            if long > 2000 {
                fitted(&i, 2000)
            } else if long < 700 {
                imageops::resize(&i, i.width() * 2, i.height() * 2, imageops::FilterType::CatmullRom)
            } else {
                i
            }
        })
        .collect()
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use image::Delay;

    pub fn plain(w: u32, h: u32, c: [u8; 4]) -> RgbaImage {
        RgbaImage::from_pixel(w, h, Rgba(c))
    }
    pub fn animation(colors: &[[u8; 4]]) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let mut e = GifEncoder::new(&mut out);
            e.set_repeat(Repeat::Infinite).unwrap();
            for c in colors {
                e.encode_frame(Frame::from_parts(plain(40, 30, *c), 0, 0, Delay::from_numer_denom_ms(50, 1))).unwrap();
            }
        }
        out
    }
    fn as_format(f: ImageFormat) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(plain(50, 20, [200, 30, 40, 255])).into_rgb8().write_to(&mut out, f).unwrap();
        out.into_inner()
    }

    #[test]
    fn keeps_what_programs_know_and_converts_the_rest() {
        for (f, ext) in [(ImageFormat::Png, "png"), (ImageFormat::Jpeg, "jpg"), (ImageFormat::WebP, "png"), (ImageFormat::Bmp, "png")] {
            let from = as_format(f);
            let k = take(from.clone()).unwrap();
            assert_eq!((k.ext, k.w, k.h, k.animated), (ext, 50, 20, false), "{f:?}");
            assert_eq!(k.bytes == from, matches!(f, ImageFormat::Png | ImageFormat::Jpeg));
            assert_eq!(first(&k.bytes).unwrap().dimensions(), (50, 20));
        }
        let moving = animation(&[[255, 0, 0, 255], [0, 255, 0, 255]]);
        let k = take(moving.clone()).unwrap();
        assert!(k.animated && k.ext == "gif" && k.bytes == moving);
        assert!(!take(animation(&[[255, 0, 0, 255]])).unwrap().animated);
        for b in [b"hello".to_vec(), vec![], moving[..20].to_vec(), b"\x89PNG\r\n\x1a\n0000".to_vec()] {
            assert!(take(b).is_err());
        }
        assert_eq!(take(vec![0; BYTES + 1]).err().unwrap(), "图片超过 10 MB");
    }

    #[test]
    fn an_animated_webp_becomes_a_gif() {
        let still = as_format(ImageFormat::WebP);
        let n = |v: u32| v.to_le_bytes()[..3].to_vec();
        let chunk = |name: &[u8], body: &[u8]| [name, &(body.len() as u32).to_le_bytes()[..], body, &[0][..body.len() % 2]].concat();
        let frame = chunk(b"ANMF", &[n(0), n(0), n(49), n(19), n(80), vec![0], still[12..].to_vec()].concat());
        let body = [b"WEBP".to_vec(), chunk(b"VP8X", &[vec![2, 0, 0, 0], n(49), n(19)].concat()), chunk(b"ANIM", &[0; 6]), frame.clone(), frame].concat();
        let k = take(chunk(b"RIFF", &body)).unwrap();
        assert!(k.animated && k.ext == "gif");
        let frames = super::moving(&k.bytes, 32);
        assert_eq!((frames.len(), frames[0].1), (2, Duration::from_millis(80)));
    }

    #[test]
    fn squares_and_frames() {
        let p = square(&plain(40, 20, [255, 0, 0, 255]), 40);
        assert_eq!((p.px[3], p.px[(20 * 40 + 20) * 4], p.clear), (0, 255, false));
        assert!(square(&plain(10, 10, [255, 255, 255, 100]), 40).clear);
        let m = moving(&animation(&[[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255]]), 30);
        assert_eq!((m.len(), m[1].1), (3, Duration::from_millis(50)));
        assert_eq!(opaque(plain(1, 1, [0, 0, 0, 0])).into_raw(), [255; 4]);
        assert_eq!(stills(&animation(&[[255, 0, 0, 255]; 9])).len(), 3);
        assert_eq!(fitted(&plain(400, 100, [0; 4]), 200).dimensions(), (200, 50));
    }
}
