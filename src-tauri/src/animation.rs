//! Bounded animated GIF and WebP inspection and on-demand composited frame decoding.
use crate::image_resource_policy::{self, ImageSource, OperationClass, PolicyLimits};
use crate::path_normalization::normalize_path_for_key;
use crate::thumbnails::{self, GeneratedImageAsset};
use image::codecs::gif::GifDecoder;
use image::codecs::png::PngEncoder;
use image::codecs::webp::WebPDecoder;
use image::{AnimationDecoder, ExtendedColorType, ImageDecoder, ImageEncoder};
use serde::Serialize;
use std::io::BufReader;
use std::path::Path;

pub(crate) const MAX_ANIMATION_FRAMES: usize = 600;
const ANIMATION_FRAME_CACHE_VERSION: &str = "anim-frame-v1";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnimationInfo {
    pub is_animated: bool,
    pub frame_count: usize,
    pub durations_ms: Vec<u32>,
}

fn non_animated_info() -> AnimationInfo {
    AnimationInfo { is_animated: false, frame_count: 1, durations_ms: Vec::new() }
}

fn delay_to_ms(delay: image::Delay) -> u32 {
    let (numer_ms, denom) = delay.numer_denom_ms();
    if denom == 0 {
        return 100;
    }
    let ms = numer_ms / denom;
    ms.clamp(10, 60_000)
}

fn normalized_ext(path: &Path) -> Option<String> {
    path.extension().and_then(|ext| ext.to_str()).map(|ext| ext.to_ascii_lowercase())
}

fn validate_animation_dimensions(
    width: u32,
    height: u32,
    operation: OperationClass,
) -> Result<(), String> {
    let limits = PolicyLimits::for_operation(operation);
    image_resource_policy::validate_dimensions(width, height, &limits).map_err(|error| {
        image_resource_policy::record_rejection(operation);
        error.to_string()
    })?;
    image_resource_policy::validate_working_memory(width, height, 4, 2, &limits).map_err(
        |error| {
            image_resource_policy::record_rejection(operation);
            error.to_string()
        },
    )?;
    Ok(())
}

fn collect_frame_durations<'a, D: AnimationDecoder<'a>>(
    decoder: D,
) -> Result<AnimationInfo, String> {
    let mut durations_ms = Vec::new();
    for frame_result in decoder.into_frames().take(MAX_ANIMATION_FRAMES) {
        let frame =
            frame_result.map_err(|error| format!("Failed to decode animation frame: {error}"))?;
        durations_ms.push(delay_to_ms(frame.delay()));
    }
    if durations_ms.len() <= 1 {
        return Ok(non_animated_info());
    }
    Ok(AnimationInfo { is_animated: true, frame_count: durations_ms.len(), durations_ms })
}

type EncodedFramePng = (Vec<u8>, Option<(u32, u32)>);

fn encode_frame_png_bytes(frame: image::Frame) -> Result<EncodedFramePng, String> {
    let buffer = frame.into_buffer();
    let (width, height) = buffer.dimensions();
    let mut png_bytes = Vec::new();
    let encoder = PngEncoder::new(&mut png_bytes);
    encoder
        .write_image(buffer.as_raw(), width, height, ExtendedColorType::Rgba8)
        .map_err(|error| format!("Failed to encode animation frame as PNG: {error}"))?;
    drop(buffer);
    Ok((png_bytes, Some((width, height))))
}

fn decode_animation_frame_png(
    path: &Path,
    ext: &str,
    frame_index: usize,
) -> Result<EncodedFramePng, String> {
    let source = ImageSource::open(path, OperationClass::Preview).map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Preview);
        error.to_string()
    })?;
    let reader = BufReader::new(source.reader().map_err(|error| error.to_string())?.into_inner());

    let frame = match ext {
        "gif" => {
            let decoder =
                GifDecoder::new(reader).map_err(|error| format!("Invalid GIF image: {error}"))?;
            let (width, height) = decoder.dimensions();
            validate_animation_dimensions(width, height, OperationClass::Preview)?;
            decoder
                .into_frames()
                .nth(frame_index)
                .ok_or_else(|| format!("Animation frame index {frame_index} is out of bounds"))?
                .map_err(|error| format!("Failed to decode GIF frame {frame_index}: {error}"))?
        }
        "webp" => {
            let decoder =
                WebPDecoder::new(reader).map_err(|error| format!("Invalid WebP image: {error}"))?;
            if !decoder.has_animation() {
                return Err("WebP image is not animated".into());
            }
            let (width, height) = decoder.dimensions();
            validate_animation_dimensions(width, height, OperationClass::Preview)?;
            decoder
                .into_frames()
                .nth(frame_index)
                .ok_or_else(|| format!("Animation frame index {frame_index} is out of bounds"))?
                .map_err(|error| format!("Failed to decode WebP frame {frame_index}: {error}"))?
        }
        _ => return Err("Unsupported animation format".into()),
    };

    encode_frame_png_bytes(frame)
}

pub(crate) fn get_animation_info_for_path(path: &Path) -> Result<AnimationInfo, String> {
    let Some(ext) = normalized_ext(path) else {
        return Ok(non_animated_info());
    };
    if ext != "gif" && ext != "webp" {
        return Ok(non_animated_info());
    }

    let source = ImageSource::open(path, OperationClass::MetadataOnly).map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::MetadataOnly);
        error.to_string()
    })?;
    let reader = BufReader::new(source.reader().map_err(|error| error.to_string())?.into_inner());

    match ext.as_str() {
        "gif" => {
            let decoder =
                GifDecoder::new(reader).map_err(|error| format!("Invalid GIF image: {error}"))?;
            let (width, height) = decoder.dimensions();
            validate_animation_dimensions(width, height, OperationClass::MetadataOnly)?;
            collect_frame_durations(decoder)
        }
        "webp" => {
            let decoder =
                WebPDecoder::new(reader).map_err(|error| format!("Invalid WebP image: {error}"))?;
            if !decoder.has_animation() {
                return Ok(non_animated_info());
            }
            let (width, height) = decoder.dimensions();
            validate_animation_dimensions(width, height, OperationClass::MetadataOnly)?;
            collect_frame_durations(decoder)
        }
        _ => Ok(non_animated_info()),
    }
}

pub(crate) fn get_animation_frame_for_path(
    path: &Path,
    frame_index: usize,
    cache_root: &Path,
) -> Result<GeneratedImageAsset, String> {
    if frame_index >= MAX_ANIMATION_FRAMES {
        return Err(format!(
            "Animation frame index {frame_index} exceeds maximum supported frame limit ({MAX_ANIMATION_FRAMES})"
        ));
    }

    let Some(ext) = normalized_ext(path) else {
        return Err("Unsupported animation format".into());
    };
    if ext != "gif" && ext != "webp" {
        return Err("Frame stepping is supported for animated GIF and WebP images".into());
    }

    // Check file-size / source policy before reading cache or decoding.
    image_resource_policy::validate_file_size(path, OperationClass::Preview).map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Preview);
        error.to_string()
    })?;

    let cache_key =
        format!("{ANIMATION_FRAME_CACHE_VERSION}|{}|{frame_index}", normalize_path_for_key(path));
    thumbnails::get_or_create_cached_png_asset(path, cache_root, &cache_key, || {
        decode_animation_frame_png(path, &ext, frame_index)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::codecs::gif::GifEncoder;
    use image::{Delay, Frame, Rgba, RgbaImage};
    use std::fs::File;

    fn write_two_frame_gif(path: &Path) {
        let file = File::create(path).unwrap();
        let mut encoder = GifEncoder::new(file);
        let red = RgbaImage::from_pixel(8, 6, Rgba([255, 0, 0, 255]));
        let blue = RgbaImage::from_pixel(8, 6, Rgba([0, 0, 255, 255]));
        encoder
            .encode_frames([
                Frame::from_parts(red, 0, 0, Delay::from_numer_denom_ms(120, 1)),
                Frame::from_parts(blue, 0, 0, Delay::from_numer_denom_ms(240, 1)),
            ])
            .unwrap();
    }

    #[test]
    fn animated_gif_info_and_frame_extraction_work_and_reject_oob() {
        let dir = tempfile::tempdir().unwrap();
        let gif_path = dir.path().join("anim.gif");
        let cache_dir = dir.path().join("animation-frames");
        write_two_frame_gif(&gif_path);

        let info = get_animation_info_for_path(&gif_path).unwrap();
        assert!(info.is_animated);
        assert_eq!(info.frame_count, 2);
        assert_eq!(info.durations_ms.len(), 2);

        let frame0 = get_animation_frame_for_path(&gif_path, 0, &cache_dir).unwrap();
        let frame1 = get_animation_frame_for_path(&gif_path, 1, &cache_dir).unwrap();
        assert!(frame0.file_path.ends_with(".png"));
        assert!(frame1.file_path.ends_with(".png"));
        assert_ne!(frame0.cache_key, frame1.cache_key);
        assert_ne!(frame0.file_path, frame1.file_path);
        assert_eq!((frame0.width, frame0.height), (Some(8), Some(6)));

        let img0 = image::open(&frame0.file_path).unwrap();
        assert_eq!((img0.width(), img0.height()), (8, 6));

        // Second lookup hits the cached PNG file on disk cleanly.
        let frame0_cached = get_animation_frame_for_path(&gif_path, 0, &cache_dir).unwrap();
        assert_eq!(frame0_cached.file_path, frame0.file_path);
        assert_eq!(frame0_cached.cache_key, frame0.cache_key);

        assert!(get_animation_frame_for_path(&gif_path, 2, &cache_dir)
            .unwrap_err()
            .contains("out of bounds"));
        assert!(get_animation_frame_for_path(&gif_path, MAX_ANIMATION_FRAMES, &cache_dir)
            .unwrap_err()
            .contains("maximum supported frame limit"));
    }

    #[test]
    fn non_animated_png_returns_is_animated_false() {
        let dir = tempfile::tempdir().unwrap();
        let png_path = dir.path().join("static.png");
        RgbaImage::from_pixel(4, 4, Rgba([10, 20, 30, 255])).save(&png_path).unwrap();

        let info = get_animation_info_for_path(&png_path).unwrap();
        assert!(!info.is_animated);
        assert_eq!(info.frame_count, 1);
        assert!(info.durations_ms.is_empty());
    }
}
