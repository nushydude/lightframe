//! Bounded animated GIF and WebP inspection and on-demand composited frame decoding.
use crate::image_resource_policy::{self, ImageSource, OperationClass, PolicyLimits};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use image::codecs::gif::GifDecoder;
use image::codecs::png::PngEncoder;
use image::codecs::webp::WebPDecoder;
use image::{AnimationDecoder, ExtendedColorType, ImageDecoder, ImageEncoder};
use serde::Serialize;
use std::io::BufReader;
use std::path::Path;

pub(crate) const MAX_ANIMATION_FRAMES: usize = 600;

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

fn encode_frame_png_data_url(frame: image::Frame) -> Result<String, String> {
    let buffer = frame.into_buffer();
    let (width, height) = buffer.dimensions();
    let mut png_bytes = Vec::new();
    let encoder = PngEncoder::new(&mut png_bytes);
    encoder
        .write_image(buffer.as_raw(), width, height, ExtendedColorType::Rgba8)
        .map_err(|error| format!("Failed to encode animation frame as PNG: {error}"))?;
    drop(buffer);
    let encoded = BASE64_STANDARD.encode(&png_bytes);
    Ok(format!("data:image/png;base64,{encoded}"))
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
) -> Result<String, String> {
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

    let source = ImageSource::open(path, OperationClass::Preview).map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Preview);
        error.to_string()
    })?;
    let reader = BufReader::new(source.reader().map_err(|error| error.to_string())?.into_inner());

    let frame = match ext.as_str() {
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

    encode_frame_png_data_url(frame)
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
        write_two_frame_gif(&gif_path);

        let info = get_animation_info_for_path(&gif_path).unwrap();
        assert!(info.is_animated);
        assert_eq!(info.frame_count, 2);
        assert_eq!(info.durations_ms.len(), 2);

        let frame0 = get_animation_frame_for_path(&gif_path, 0).unwrap();
        let frame1 = get_animation_frame_for_path(&gif_path, 1).unwrap();
        assert!(frame0.starts_with("data:image/png;base64,"));
        assert!(frame1.starts_with("data:image/png;base64,"));
        assert_ne!(frame0, frame1);

        let png0 =
            BASE64_STANDARD.decode(frame0.strip_prefix("data:image/png;base64,").unwrap()).unwrap();
        let img0 = image::load_from_memory_with_format(&png0, image::ImageFormat::Png).unwrap();
        assert_eq!((img0.width(), img0.height()), (8, 6));

        assert!(get_animation_frame_for_path(&gif_path, 2).unwrap_err().contains("out of bounds"));
        assert!(get_animation_frame_for_path(&gif_path, MAX_ANIMATION_FRAMES)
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
