//! Pure-Rust thumbnail sharpness (Laplacian variance) and perceptual dHash analysis.
use crate::thumbnails::{
    get_or_create_thumbnail_with_generation, resolve_source_metadata, CacheGeneration,
};
use image::imageops::FilterType;
use image::DynamicImage;
use serde::Serialize;
use std::path::Path;

pub(crate) const MAX_METRICS_BATCH_SIZE: usize = 64;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThumbnailMetricsResult {
    pub path: String,
    pub sharpness_score: f32,
    pub dhash: String,
}

/// Computes Laplacian variance over grayscale luminance, skipping a 1 px border.
/// Returns `0.0` for images smaller than 3x3.
pub fn compute_sharpness_score(image: &DynamicImage) -> f32 {
    let gray = image.to_luma8();
    let (width, height) = gray.dimensions();
    if width < 3 || height < 3 {
        return 0.0;
    }

    let raw = gray.as_raw();
    let stride = width as usize;
    let mut sum = 0.0_f64;
    let mut sum_sq = 0.0_f64;
    let mut count = 0u64;

    for y in 1..(height as usize - 1) {
        let row = y * stride;
        let prev_row = (y - 1) * stride;
        let next_row = (y + 1) * stride;
        for x in 1..(stride - 1) {
            let center = f64::from(raw[row + x]);
            let lap = f64::from(raw[row + x - 1])
                + f64::from(raw[row + x + 1])
                + f64::from(raw[prev_row + x])
                + f64::from(raw[next_row + x])
                - 4.0 * center;
            sum += lap;
            sum_sq += lap * lap;
            count += 1;
        }
    }

    if count == 0 {
        return 0.0;
    }
    let n = count as f64;
    let mean = sum / n;
    let variance = (sum_sq / n - mean * mean).max(0.0);
    variance as f32
}

/// Computes a 64-bit horizontal gradient perceptual hash (dHash) on a 9x8 grayscale downsample,
/// encoded as a 16-character lowercase hexadecimal string.
pub fn compute_dhash(image: &DynamicImage) -> String {
    let small = image.resize_exact(9, 8, FilterType::Triangle).to_luma8();
    let mut hash = 0u64;
    for y in 0..8u32 {
        for x in 0..8u32 {
            let left = small.get_pixel(x, y)[0];
            let right = small.get_pixel(x + 1, y)[0];
            if left > right {
                hash |= 1u64 << (y * 8 + x);
            }
        }
    }
    format!("{hash:016x}")
}

pub fn analyze_image(path: String, image: &DynamicImage) -> ThumbnailMetricsResult {
    ThumbnailMetricsResult {
        path,
        sharpness_score: compute_sharpness_score(image),
        dhash: compute_dhash(image),
    }
}

/// Computes sharpness and dHash for up to `MAX_METRICS_BATCH_SIZE` paths using cached thumbnails
/// (or generating bounded thumbnails on cache miss). Non-raster placeholder SVGs are skipped.
pub(crate) fn compute_thumbnail_metrics_batch(
    paths: Vec<std::path::PathBuf>,
    thumbnail_cache_dir: &Path,
) -> Result<Vec<ThumbnailMetricsResult>, String> {
    let mut results = Vec::new();
    for path in paths.into_iter().take(MAX_METRICS_BATCH_SIZE) {
        let Ok(metadata) = resolve_source_metadata(&path, None, None) else {
            continue;
        };
        let Ok(generation) = CacheGeneration::capture(thumbnail_cache_dir) else {
            continue;
        };
        let Ok(asset) = get_or_create_thumbnail_with_generation(
            &path,
            &metadata,
            thumbnail_cache_dir,
            generation,
        ) else {
            continue;
        };
        let thumb_path = Path::new(&asset.file_path);
        if thumb_path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("svg")) {
            continue;
        }
        let Ok(thumb_image) = image::open(thumb_path) else {
            continue;
        };
        results.push(analyze_image(path.to_string_lossy().into_owned(), &thumb_image));
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{GrayImage, Luma, Rgb, RgbImage};

    #[test]
    fn sharpness_is_zero_for_tiny_and_flat_images_and_high_for_edges() {
        let tiny = DynamicImage::ImageLuma8(GrayImage::from_pixel(2, 2, Luma([128])));
        assert_eq!(compute_sharpness_score(&tiny), 0.0);

        let flat = DynamicImage::ImageLuma8(GrayImage::from_pixel(32, 32, Luma([100])));
        assert_eq!(compute_sharpness_score(&flat), 0.0);

        let mut checkerboard = GrayImage::new(32, 32);
        for y in 0..32 {
            for x in 0..32 {
                let value = if (x + y) % 2 == 0 { 255 } else { 0 };
                checkerboard.put_pixel(x, y, Luma([value]));
            }
        }
        let sharp = compute_sharpness_score(&DynamicImage::ImageLuma8(checkerboard));
        assert!(sharp > 10_000.0, "expected high Laplacian variance, got {sharp}");
    }

    #[test]
    fn dhash_is_16_char_hex_and_distinguishes_opposite_gradients() {
        let mut left_bright = GrayImage::new(36, 32);
        let mut right_bright = GrayImage::new(36, 32);
        for y in 0..32 {
            for x in 0..36 {
                let v = ((x * 255) / 35) as u8;
                left_bright.put_pixel(x, y, Luma([255 - v]));
                right_bright.put_pixel(x, y, Luma([v]));
            }
        }
        let h_left = compute_dhash(&DynamicImage::ImageLuma8(left_bright));
        let h_right = compute_dhash(&DynamicImage::ImageLuma8(right_bright));

        assert_eq!(h_left.len(), 16);
        assert_eq!(h_right.len(), 16);
        assert_eq!(h_left, "ffffffffffffffff");
        assert_eq!(h_right, "0000000000000000");
    }

    #[test]
    fn batch_metrics_reads_cached_thumbnails_and_respects_batch_cap() {
        let dir = tempfile::tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");
        let img_path = dir.path().join("shot.png");
        let mut rgb = RgbImage::new(64, 64);
        for y in 0..64 {
            for x in 0..64 {
                rgb.put_pixel(x, y, Rgb([(x * 4) as u8, (y * 4) as u8, 128]));
            }
        }
        rgb.save(&img_path).unwrap();

        let results = compute_thumbnail_metrics_batch(vec![img_path.clone()], &cache_dir).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].path, img_path.to_string_lossy());
        assert_eq!(results[0].dhash.len(), 16);
        assert!(results[0].sharpness_score >= 0.0);

        // Passing more than MAX_METRICS_BATCH_SIZE paths caps output at MAX_METRICS_BATCH_SIZE.
        let many = vec![img_path; MAX_METRICS_BATCH_SIZE + 5];
        let capped = compute_thumbnail_metrics_batch(many, &cache_dir).unwrap();
        assert_eq!(capped.len(), MAX_METRICS_BATCH_SIZE);
    }
}
