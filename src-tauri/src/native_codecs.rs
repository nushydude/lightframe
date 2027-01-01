use crate::image_resource_policy::{self, OperationClass};
#[cfg(any(windows, test))]
use image::metadata::Orientation;
use std::path::Path;

#[cfg(any(windows, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct OrientationTransform {
    rotate_degrees: u16,
    flip_horizontal: bool,
    flip_vertical: bool,
}

#[cfg(any(windows, test))]
fn parse_exif_orientation(value: u16) -> Option<Orientation> {
    u8::try_from(value).ok().and_then(Orientation::from_exif)
}

#[cfg(any(windows, test))]
fn parse_exif_orientation_str(value: &str) -> Option<Orientation> {
    value.trim().parse::<u16>().ok().and_then(parse_exif_orientation)
}

#[cfg(any(windows, test))]
fn orientation_swaps_axes(orientation: Orientation) -> bool {
    matches!(
        orientation,
        Orientation::Rotate90
            | Orientation::Rotate270
            | Orientation::Rotate90FlipH
            | Orientation::Rotate270FlipH
    )
}

#[cfg(any(windows, test))]
fn oriented_dimensions(raw_width: u32, raw_height: u32, orientation: Orientation) -> (u32, u32) {
    if orientation_swaps_axes(orientation) {
        (raw_height, raw_width)
    } else {
        (raw_width, raw_height)
    }
}

/// Returns the orientation transform to apply to an embedded thumbnail/preview.
/// Cameras frequently store embedded thumbnails already upright even when the raw
/// frame has a 90°/270° EXIF orientation; rotating an already-upright thumbnail
/// would turn it sideways.
#[cfg(any(windows, test))]
fn effective_embedded_orientation(
    raw_dims: (u32, u32),
    embedded_dims: (u32, u32),
    frame_orientation: Orientation,
) -> Orientation {
    let (raw_w, raw_h) = raw_dims;
    let (emb_w, emb_h) = embedded_dims;
    if orientation_swaps_axes(frame_orientation)
        && raw_w != raw_h
        && emb_w != emb_h
        && (emb_w > emb_h) != (raw_w > raw_h)
    {
        Orientation::NoTransforms
    } else {
        frame_orientation
    }
}

/// Maps EXIF orientation 1..=8 to WIC's `IWICBitmapFlipRotator` transform steps.
/// In Windows WIC's `IWICBitmapFlipRotator`, horizontal/vertical flip is applied
/// before the clockwise rotation (so EXIF 5 Transpose is `FlipHorizontal` + `Rotate270`,
/// and EXIF 7 Transverse is `FlipHorizontal` + `Rotate90`).
#[cfg(any(windows, test))]
fn orientation_transform(orientation: Orientation) -> OrientationTransform {
    match orientation {
        Orientation::NoTransforms => {
            OrientationTransform { rotate_degrees: 0, flip_horizontal: false, flip_vertical: false }
        }
        Orientation::FlipHorizontal => {
            OrientationTransform { rotate_degrees: 0, flip_horizontal: true, flip_vertical: false }
        }
        Orientation::Rotate180 => OrientationTransform {
            rotate_degrees: 180,
            flip_horizontal: false,
            flip_vertical: false,
        },
        Orientation::FlipVertical => {
            OrientationTransform { rotate_degrees: 0, flip_horizontal: false, flip_vertical: true }
        }
        Orientation::Rotate90FlipH => OrientationTransform {
            rotate_degrees: 270,
            flip_horizontal: true,
            flip_vertical: false,
        },
        Orientation::Rotate90 => OrientationTransform {
            rotate_degrees: 90,
            flip_horizontal: false,
            flip_vertical: false,
        },
        Orientation::Rotate270FlipH => {
            OrientationTransform { rotate_degrees: 90, flip_horizontal: true, flip_vertical: false }
        }
        Orientation::Rotate270 => OrientationTransform {
            rotate_degrees: 270,
            flip_horizontal: false,
            flip_vertical: false,
        },
    }
}

#[cfg(any(windows, test))]
fn inverse_oriented_pixel(
    x: u32,
    y: u32,
    raw_width: u32,
    raw_height: u32,
    orientation: Orientation,
) -> (u32, u32) {
    match orientation {
        Orientation::NoTransforms => (x, y),
        Orientation::Rotate90 => (y, raw_height - 1 - x),
        Orientation::Rotate180 => (raw_width - 1 - x, raw_height - 1 - y),
        Orientation::Rotate270 => (raw_width - 1 - y, x),
        Orientation::FlipHorizontal => (raw_width - 1 - x, y),
        Orientation::FlipVertical => (x, raw_height - 1 - y),
        Orientation::Rotate90FlipH => (y, x),
        Orientation::Rotate270FlipH => (raw_width - 1 - y, raw_height - 1 - x),
    }
}

#[cfg(any(windows, test))]
fn raw_region_for_orientation(
    displayed: NativeImageRegion,
    raw_width: u32,
    raw_height: u32,
    orientation: Orientation,
) -> Result<NativeImageRegion, NativeError> {
    let (display_width, display_height) = oriented_dimensions(raw_width, raw_height, orientation);
    let in_bounds = displayed.width > 0
        && displayed.height > 0
        && displayed.x.checked_add(displayed.width).is_some_and(|end_x| end_x <= display_width)
        && displayed.y.checked_add(displayed.height).is_some_and(|end_y| end_y <= display_height);
    if !in_bounds {
        return Err("Windows native tile region is outside the oriented image".to_string().into());
    }
    let right = displayed.x + displayed.width - 1;
    let bottom = displayed.y + displayed.height - 1;
    let corners = [
        inverse_oriented_pixel(displayed.x, displayed.y, raw_width, raw_height, orientation),
        inverse_oriented_pixel(right, displayed.y, raw_width, raw_height, orientation),
        inverse_oriented_pixel(displayed.x, bottom, raw_width, raw_height, orientation),
        inverse_oriented_pixel(right, bottom, raw_width, raw_height, orientation),
    ];
    let min_x = corners.iter().map(|(x, _)| *x).min().unwrap();
    let max_x = corners.iter().map(|(x, _)| *x).max().unwrap();
    let min_y = corners.iter().map(|(_, y)| *y).min().unwrap();
    let max_y = corners.iter().map(|(_, y)| *y).max().unwrap();
    Ok(NativeImageRegion {
        x: min_x,
        y: min_y,
        width: max_x - min_x + 1,
        height: max_y - min_y + 1,
    })
}

#[derive(Debug)]
pub enum NativeError {
    Policy(image_resource_policy::ResourcePolicyError),
    Codec(String),
}
impl From<String> for NativeError {
    fn from(value: String) -> Self {
        Self::Codec(value)
    }
}
impl std::fmt::Display for NativeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Policy(error) => error.fmt(f),
            Self::Codec(error) => error.fmt(f),
        }
    }
}

#[cfg(windows)]
fn optional_native_result(
    result: Result<Vec<u8>, NativeError>,
) -> Result<Option<Vec<u8>>, NativeError> {
    match result {
        Ok(bytes) => Ok(Some(bytes)),
        Err(NativeError::Codec(_)) => Ok(None),
        Err(error @ NativeError::Policy(_)) => Err(error),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodecBackend {
    RustImage,
    WindowsNative,
    BrowserRenderable,
    Unsupported,
}

impl CodecBackend {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RustImage => "rust_image",
            Self::WindowsNative => "windows_native",
            Self::BrowserRenderable => "browser_renderable",
            Self::Unsupported => "unsupported",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CodecCapability {
    pub metadata: CodecBackend,
    pub metadata_fallback: Option<CodecBackend>,
    pub thumbnail: CodecBackend,
    pub detail: CodecBackend,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeImageMetadata {
    pub width: u32,
    pub height: u32,
    pub format: Option<&'static str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NativeImageRegion {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

fn region_buffer_layout(region: NativeImageRegion) -> Result<(u32, usize), NativeError> {
    region_buffer_layout_with_bpp(region, 4)
}

#[cfg(windows)]
fn region_rgb_buffer_layout(region: NativeImageRegion) -> Result<(u32, usize), NativeError> {
    region_buffer_layout_with_bpp(region, 3)
}

fn region_buffer_layout_with_bpp(
    region: NativeImageRegion,
    bytes_per_pixel: u32,
) -> Result<(u32, usize), NativeError> {
    let operation = OperationClass::Tile;
    let checked = || -> Result<(u32, usize), image_resource_policy::ResourcePolicyError> {
        use image_resource_policy::ResourcePolicyError;
        region.x.checked_add(region.width).ok_or(ResourcePolicyError::AllocationOverflow)?;
        region.y.checked_add(region.height).ok_or(ResourcePolicyError::AllocationOverflow)?;
        let stride = region
            .width
            .checked_mul(bytes_per_pixel)
            .ok_or(ResourcePolicyError::AllocationOverflow)?;
        let bytes =
            stride.checked_mul(region.height).ok_or(ResourcePolicyError::AllocationOverflow)?;
        let limits = image_resource_policy::PolicyLimits::for_active_operation(operation);
        image_resource_policy::validate_output_dimensions(region.width, region.height, &limits)?;
        image_resource_policy::validate_working_memory(
            region.width,
            region.height,
            u64::from(bytes_per_pixel),
            3,
            &limits,
        )?;
        Ok((
            stride,
            usize::try_from(bytes)
                .map_err(|_| ResourcePolicyError::AllocationTooLargeForPlatform)?,
        ))
    };
    checked().map_err(|error| policy_error(operation, error))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeDecoderHealth {
    pub available: bool,
    pub decoder_names: Vec<String>,
    pub supported_extensions: Vec<String>,
    pub missing_extensions: Vec<String>,
    pub error: Option<String>,
}

pub fn codec_capability_for_extension(extension: &str) -> CodecCapability {
    match extension.trim_start_matches('.').to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => CodecCapability {
            metadata: CodecBackend::RustImage,
            metadata_fallback: None,
            thumbnail: CodecBackend::RustImage,
            detail: CodecBackend::RustImage,
        },
        "png" | "webp" | "gif" | "bmp" | "tiff" | "tif" | "avif" => CodecCapability {
            metadata: CodecBackend::RustImage,
            metadata_fallback: None,
            thumbnail: CodecBackend::RustImage,
            detail: CodecBackend::Unsupported,
        },
        "heic" | "heif" => CodecCapability {
            metadata: native_backend_or_browser(),
            metadata_fallback: native_metadata_fallback(),
            thumbnail: native_backend_or_browser(),
            detail: native_detail_backend(),
        },
        "jxl" => CodecCapability {
            metadata: native_backend_or_browser(),
            metadata_fallback: native_metadata_fallback(),
            thumbnail: native_backend_or_browser(),
            detail: CodecBackend::Unsupported,
        },
        "svg" => CodecCapability {
            metadata: CodecBackend::BrowserRenderable,
            metadata_fallback: None,
            thumbnail: CodecBackend::BrowserRenderable,
            detail: CodecBackend::Unsupported,
        },
        "raf" | "nef" | "cr2" | "cr3" | "arw" | "dng" | "orf" | "rw2" => CodecCapability {
            metadata: CodecBackend::RustImage,
            metadata_fallback: None,
            thumbnail: CodecBackend::RustImage,
            detail: CodecBackend::Unsupported,
        },
        "nrw" | "srf" | "sr2" | "pef" | "srw" => CodecCapability {
            metadata: raw_native_backend(),
            metadata_fallback: None,
            thumbnail: raw_native_backend(),
            detail: CodecBackend::Unsupported,
        },
        _ => CodecCapability {
            metadata: CodecBackend::Unsupported,
            metadata_fallback: None,
            thumbnail: CodecBackend::Unsupported,
            detail: CodecBackend::Unsupported,
        },
    }
}

pub fn codec_capability_for_path(path: &Path) -> CodecCapability {
    path.extension()
        .and_then(|extension| extension.to_str())
        .map(codec_capability_for_extension)
        .unwrap_or(CodecCapability {
            metadata: CodecBackend::Unsupported,
            metadata_fallback: None,
            thumbnail: CodecBackend::Unsupported,
            detail: CodecBackend::Unsupported,
        })
}

pub fn should_prefer_native_thumbnail(path: &Path) -> bool {
    codec_capability_for_path(path).thumbnail == CodecBackend::WindowsNative
}

pub fn should_prefer_native_preview(path: &Path) -> bool {
    codec_capability_for_path(path).thumbnail == CodecBackend::WindowsNative
}

pub fn should_prefer_native_detail(path: &Path) -> bool {
    codec_capability_for_path(path).detail == CodecBackend::WindowsNative
}

pub fn metadata_from_path(path: &Path) -> Result<NativeImageMetadata, NativeError> {
    reject_raf_container(path)?;
    let _source = image_resource_policy::ImageSource::open(path, OperationClass::MetadataOnly)
        .map_err(|error| policy_error(OperationClass::MetadataOnly, error))?;
    let metadata = platform::metadata_from_path(path)?;
    let limits =
        image_resource_policy::PolicyLimits::for_active_operation(OperationClass::MetadataOnly);
    image_resource_policy::validate_dimensions(metadata.width, metadata.height, &limits)
        .map_err(|error| policy_error(OperationClass::MetadataOnly, error))?;
    Ok(metadata)
}

pub fn generate_thumbnail_jpeg(path: &Path, max_dimension: u32) -> Result<Vec<u8>, NativeError> {
    reject_raf_container(path)?;
    image_resource_policy::validate_requested_dimension(max_dimension, OperationClass::Thumbnail)
        .map_err(|error| policy_error(OperationClass::Thumbnail, error))?;
    let _source = image_resource_policy::ImageSource::open(path, OperationClass::Thumbnail)
        .map_err(|error| policy_error(OperationClass::Thumbnail, error))?;
    platform::generate_thumbnail_jpeg(path, max_dimension)
}

pub fn generate_preview_jpeg(path: &Path, max_dimension: u32) -> Result<Vec<u8>, NativeError> {
    reject_raf_container(path)?;
    image_resource_policy::validate_requested_dimension(max_dimension, OperationClass::Preview)
        .map_err(|error| policy_error(OperationClass::Preview, error))?;
    let _source = image_resource_policy::ImageSource::open(path, OperationClass::Preview)
        .map_err(|error| policy_error(OperationClass::Preview, error))?;
    platform::generate_preview_jpeg(path, max_dimension)
}

pub fn generate_region_jpeg(
    path: &Path,
    region: NativeImageRegion,
) -> Result<Vec<u8>, NativeError> {
    reject_raf_container(path)?;
    region_buffer_layout(region)?;
    let _source = image_resource_policy::ImageSource::open(path, OperationClass::Tile)
        .map_err(|error| policy_error(OperationClass::Tile, error))?;
    let limits = image_resource_policy::PolicyLimits::for_active_operation(OperationClass::Tile);
    image_resource_policy::validate_output_dimensions(region.width, region.height, &limits)
        .map_err(|error| policy_error(OperationClass::Tile, error))?;
    image_resource_policy::validate_working_memory(region.width, region.height, 4, 2, &limits)
        .map_err(|error| policy_error(OperationClass::Tile, error))?;
    platform::generate_region_jpeg(path, region)
}

fn reject_raf_container(path: &Path) -> Result<(), NativeError> {
    if crate::raw_preview::is_bounded_raw(path) {
        return Err(NativeError::Codec(
            "Bounded RAW formats (RAF/NEF/CR2/CR3/ARW/DNG/ORF/RW2) require the bounded embedded JPEG path; native container decoding is disabled"
                .into(),
        ));
    }
    Ok(())
}

fn policy_error(
    operation: OperationClass,
    error: image_resource_policy::ResourcePolicyError,
) -> NativeError {
    image_resource_policy::record_rejection(operation);
    NativeError::Policy(error)
}

pub fn native_decoder_health_for_extensions(extensions: &[&str]) -> NativeDecoderHealth {
    platform::native_decoder_health_for_extensions(extensions)
}

#[cfg(windows)]
fn native_backend_or_browser() -> CodecBackend {
    CodecBackend::WindowsNative
}

#[cfg(windows)]
fn native_detail_backend() -> CodecBackend {
    CodecBackend::WindowsNative
}

#[cfg(windows)]
fn native_metadata_fallback() -> Option<CodecBackend> {
    Some(CodecBackend::BrowserRenderable)
}

#[cfg(windows)]
fn raw_native_backend() -> CodecBackend {
    CodecBackend::WindowsNative
}

#[cfg(not(windows))]
fn native_backend_or_browser() -> CodecBackend {
    CodecBackend::BrowserRenderable
}

#[cfg(not(windows))]
fn native_detail_backend() -> CodecBackend {
    CodecBackend::Unsupported
}

#[cfg(not(windows))]
fn native_metadata_fallback() -> Option<CodecBackend> {
    None
}

#[cfg(not(windows))]
fn raw_native_backend() -> CodecBackend {
    CodecBackend::Unsupported
}

#[cfg(windows)]
mod platform {
    use super::{NativeDecoderHealth, NativeError, NativeImageMetadata, NativeImageRegion};
    use crate::image_resource_policy::{self, OperationClass};
    use image::metadata::Orientation;
    use image::{DynamicImage, RgbImage};
    use std::io::Cursor;
    use std::path::Path;
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::Foundation::{GENERIC_READ, RPC_E_CHANGED_MODE, S_FALSE, S_OK};
    use windows::Win32::Graphics::Imaging::{
        CLSID_WICImagingFactory, GUID_ContainerFormatBmp, GUID_ContainerFormatGif,
        GUID_ContainerFormatHeif, GUID_ContainerFormatJpeg, GUID_ContainerFormatPng,
        GUID_ContainerFormatTiff, GUID_ContainerFormatWebp, GUID_WICPixelFormat24bppRGB,
        GUID_WICPixelFormat32bppBGRA, IWICBitmapDecoder, IWICBitmapDecoderInfo,
        IWICBitmapFrameDecode, IWICBitmapSource, IWICImagingFactory, WICBitmapDitherTypeNone,
        WICBitmapInterpolationModeFant, WICBitmapPaletteTypeCustom,
        WICBitmapTransformFlipHorizontal, WICBitmapTransformFlipVertical,
        WICBitmapTransformOptions, WICBitmapTransformRotate0, WICBitmapTransformRotate180,
        WICBitmapTransformRotate270, WICBitmapTransformRotate90, WICDecodeMetadataCacheOnDemand,
        WICDecoder, WICRect,
    };
    use windows::Win32::System::Com::StructuredStorage::{PropVariantClear, PROPVARIANT};
    use windows::Win32::System::Variant::{
        VT_BSTR, VT_I2, VT_I4, VT_INT, VT_LPSTR, VT_LPWSTR, VT_UI1, VT_UI2, VT_UI4, VT_UINT,
    };

    const WIC_ORIENTATION_QUERY_PATHS: [&str; 4] = [
        "System.Photo.Orientation",
        "/app1/ifd/{ushort=274}",
        "/ifd/{ushort=274}",
        "/xmp/tiff:Orientation",
    ];

    #[derive(Default)]
    struct OwnedPropVariant(PROPVARIANT);

    impl Drop for OwnedPropVariant {
        fn drop(&mut self) {
            unsafe {
                let _ = PropVariantClear(&mut self.0);
            }
        }
    }

    impl OwnedPropVariant {
        fn to_orientation(&self) -> Option<Orientation> {
            unsafe {
                let inner = &*self.0.Anonymous.Anonymous;
                match inner.vt {
                    VT_UI1 => super::parse_exif_orientation(u16::from(inner.Anonymous.bVal)),
                    VT_UI2 => super::parse_exif_orientation(inner.Anonymous.uiVal),
                    VT_UI4 => u16::try_from(inner.Anonymous.ulVal)
                        .ok()
                        .and_then(super::parse_exif_orientation),
                    VT_UINT => u16::try_from(inner.Anonymous.uintVal)
                        .ok()
                        .and_then(super::parse_exif_orientation),
                    VT_I2 => u16::try_from(inner.Anonymous.iVal)
                        .ok()
                        .and_then(super::parse_exif_orientation),
                    VT_I4 => u16::try_from(inner.Anonymous.lVal)
                        .ok()
                        .and_then(super::parse_exif_orientation),
                    VT_INT => u16::try_from(inner.Anonymous.intVal)
                        .ok()
                        .and_then(super::parse_exif_orientation),
                    VT_LPWSTR => {
                        let ptr = inner.Anonymous.pwszVal;
                        if ptr.is_null() {
                            return None;
                        }
                        ptr.to_string().ok().and_then(|s| super::parse_exif_orientation_str(&s))
                    }
                    VT_LPSTR => {
                        let ptr = inner.Anonymous.pszVal;
                        if ptr.is_null() {
                            return None;
                        }
                        ptr.to_string().ok().and_then(|s| super::parse_exif_orientation_str(&s))
                    }
                    VT_BSTR => {
                        let value = String::from_utf16_lossy(&inner.Anonymous.bstrVal);
                        super::parse_exif_orientation_str(&value)
                    }
                    _ => None,
                }
            }
        }
    }

    fn frame_orientation(frame: &IWICBitmapFrameDecode) -> Orientation {
        let Ok(reader) = (unsafe { frame.GetMetadataQueryReader() }) else {
            return Orientation::NoTransforms;
        };
        for query in WIC_ORIENTATION_QUERY_PATHS {
            let wide: Vec<u16> = query.encode_utf16().chain(std::iter::once(0)).collect();
            let mut prop = OwnedPropVariant::default();
            if unsafe { reader.GetMetadataByName(PCWSTR::from_raw(wide.as_ptr()), &mut prop.0) }
                .is_ok()
            {
                if let Some(orientation) = prop.to_orientation() {
                    return orientation;
                }
            }
        }
        Orientation::NoTransforms
    }

    fn wic_transform_for_orientation(orientation: Orientation) -> WICBitmapTransformOptions {
        let transform = super::orientation_transform(orientation);
        let mut flags = match transform.rotate_degrees {
            90 => WICBitmapTransformRotate90.0,
            180 => WICBitmapTransformRotate180.0,
            270 => WICBitmapTransformRotate270.0,
            _ => WICBitmapTransformRotate0.0,
        };
        if transform.flip_horizontal {
            flags |= WICBitmapTransformFlipHorizontal.0;
        }
        if transform.flip_vertical {
            flags |= WICBitmapTransformFlipVertical.0;
        }
        WICBitmapTransformOptions(flags)
    }

    fn orient_bitmap_source(
        factory: &IWICImagingFactory,
        source: &IWICBitmapSource,
        orientation: Orientation,
    ) -> Result<IWICBitmapSource, NativeError> {
        if orientation == Orientation::NoTransforms {
            return Ok(source.clone());
        }
        let rotator = unsafe { factory.CreateBitmapFlipRotator() }.map_err(windows_error)?;
        let options = wic_transform_for_orientation(orientation);
        unsafe { rotator.Initialize(source, options) }.map_err(windows_error)?;
        rotator.cast::<IWICBitmapSource>().map_err(windows_error)
    }

    fn policy_error(
        operation: OperationClass,
        error: image_resource_policy::ResourcePolicyError,
    ) -> NativeError {
        image_resource_policy::record_rejection(operation);
        NativeError::Policy(error)
    }
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };

    struct ThreadComApartment;

    impl Drop for ThreadComApartment {
        fn drop(&mut self) {
            unsafe {
                CoUninitialize();
            }
        }
    }

    #[cfg(test)]
    thread_local! {
        static THREAD_COM_INIT_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
        static WIC_SCALER_INVOCATIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    thread_local! {
        static THREAD_COM_APARTMENT: std::cell::RefCell<Option<ThreadComApartment>> =
            const { std::cell::RefCell::new(None) };
    }

    pub fn metadata_from_path(path: &Path) -> Result<NativeImageMetadata, NativeError> {
        ensure_com_initialized()?;
        let factory = create_factory()?;
        let decoder = create_decoder(&factory, path)?;
        let frame = unsafe { decoder.GetFrame(0) }.map_err(windows_error)?;

        let (raw_width, raw_height) = bitmap_source_size(&frame)?;
        let orientation = frame_orientation(&frame);
        let (width, height) = super::oriented_dimensions(raw_width, raw_height, orientation);
        let container_format = unsafe { decoder.GetContainerFormat() }.ok();

        Ok(NativeImageMetadata {
            width,
            height,
            format: container_format.and_then(container_format_label),
        })
    }

    pub fn generate_thumbnail_jpeg(
        path: &Path,
        max_dimension: u32,
    ) -> Result<Vec<u8>, NativeError> {
        generate_scaled_jpeg(path, max_dimension, NativeScaledSourceKind::Thumbnail)
    }

    pub fn generate_preview_jpeg(path: &Path, max_dimension: u32) -> Result<Vec<u8>, NativeError> {
        generate_scaled_jpeg(path, max_dimension, NativeScaledSourceKind::Preview)
    }

    #[derive(Clone, Copy)]
    enum NativeScaledSourceKind {
        Thumbnail,
        Preview,
    }

    fn embedded_or_full(
        embedded: impl FnOnce() -> Result<Option<Vec<u8>>, NativeError>,
        full: impl FnOnce() -> Result<Vec<u8>, NativeError>,
    ) -> Result<Vec<u8>, NativeError> {
        match embedded()? {
            Some(bytes) => Ok(bytes),
            None => full(),
        }
    }

    struct LazyFrame0<'a> {
        decoder: &'a IWICBitmapDecoder,
        frame: std::cell::OnceCell<IWICBitmapFrameDecode>,
    }

    impl<'a> LazyFrame0<'a> {
        fn new(decoder: &'a IWICBitmapDecoder) -> Self {
            Self { decoder, frame: std::cell::OnceCell::new() }
        }

        fn get(&self) -> Result<&IWICBitmapFrameDecode, NativeError> {
            if let Some(frame) = self.frame.get() {
                return Ok(frame);
            }
            let frame = unsafe { self.decoder.GetFrame(0) }.map_err(windows_error)?;
            let _ = self.frame.set(frame);
            Ok(self.frame.get().expect("frame 0 was just initialized"))
        }

        fn orientation_for_embedded(&self, embedded: &IWICBitmapSource) -> Orientation {
            let Ok(frame) = self.get() else {
                return Orientation::NoTransforms;
            };
            let orientation = frame_orientation(frame);
            if orientation == Orientation::NoTransforms {
                return Orientation::NoTransforms;
            }
            let (Ok(raw_dims), Ok(embedded_dims)) =
                (bitmap_source_size(frame), bitmap_source_size(embedded))
            else {
                return orientation;
            };
            super::effective_embedded_orientation(raw_dims, embedded_dims, orientation)
        }
    }

    fn generate_scaled_jpeg(
        path: &Path,
        max_dimension: u32,
        source_kind: NativeScaledSourceKind,
    ) -> Result<Vec<u8>, NativeError> {
        if max_dimension == 0 {
            return Err("max_dimension must be greater than zero".to_string().into());
        }

        ensure_com_initialized()?;
        let factory = create_factory()?;
        let decoder = create_decoder(&factory, path)?;
        let operation = match source_kind {
            NativeScaledSourceKind::Thumbnail => OperationClass::Thumbnail,
            NativeScaledSourceKind::Preview => OperationClass::Preview,
        };
        let frame0 = LazyFrame0::new(&decoder);
        // Try decoder-owned sources before frame 0 so RAW codecs can use embedded previews.
        embedded_or_full(
            || {
                Ok(match source_kind {
                    NativeScaledSourceKind::Thumbnail => try_decoder_thumbnail(
                        &factory,
                        &decoder,
                        max_dimension,
                        &frame0,
                        operation,
                    )?
                    .map(|bytes| Ok(Some(bytes)))
                    .unwrap_or_else(|| {
                        try_decoder_preview(&factory, &decoder, max_dimension, &frame0, operation)
                    })?,
                    NativeScaledSourceKind::Preview => {
                        try_decoder_preview(&factory, &decoder, max_dimension, &frame0, operation)?
                            .map(|bytes| Ok(Some(bytes)))
                            .unwrap_or_else(|| {
                                try_decoder_thumbnail_for_preview(
                                    &factory,
                                    &decoder,
                                    max_dimension,
                                    &frame0,
                                    operation,
                                )
                            })?
                    }
                })
            },
            || {
                let frame = frame0.get()?;
                if let Some(bytes) = match source_kind {
                    NativeScaledSourceKind::Thumbnail => {
                        try_frame_thumbnail(&factory, frame, max_dimension, &frame0, operation)
                    }
                    NativeScaledSourceKind::Preview => try_frame_thumbnail_for_preview(
                        &factory,
                        frame,
                        max_dimension,
                        &frame0,
                        operation,
                    ),
                }? {
                    return Ok(bytes);
                }
                let orientation = frame_orientation(frame);
                let (source_width, source_height) = bitmap_source_size(frame)?;
                let limits = image_resource_policy::PolicyLimits::for_active_operation(operation);
                image_resource_policy::validate_dimensions(source_width, source_height, &limits)
                    .map_err(|error| policy_error(operation, error))?;
                image_resource_policy::validate_working_memory(
                    source_width,
                    source_height,
                    4,
                    3,
                    &limits,
                )
                .map_err(|error| policy_error(operation, error))?;
                encode_scaled_source_as_jpeg(&factory, frame, max_dimension, orientation, operation)
            },
        )
    }

    pub fn generate_region_jpeg(
        path: &Path,
        region: NativeImageRegion,
    ) -> Result<Vec<u8>, NativeError> {
        ensure_com_initialized()?;
        let factory = create_factory()?;
        let decoder = create_decoder(&factory, path)?;
        let frame = unsafe { decoder.GetFrame(0) }.map_err(windows_error)?;
        let limits =
            image_resource_policy::PolicyLimits::for_active_operation(OperationClass::Tile);
        let (raw_width, raw_height) = bitmap_source_size(&frame)?;
        image_resource_policy::validate_dimensions(raw_width, raw_height, &limits)
            .map_err(|error| policy_error(OperationClass::Tile, error))?;
        let orientation = frame_orientation(&frame);
        let (display_width, display_height) =
            super::oriented_dimensions(raw_width, raw_height, orientation);
        let display_region = clipped_region_for_size(display_width, display_height, region)?;
        let raw_region =
            super::raw_region_for_orientation(display_region, raw_width, raw_height, orientation)?;
        let rgb = if orientation == Orientation::NoTransforms {
            source_region_to_rgb(&factory, &frame, raw_region)?
        } else {
            let clipper = unsafe { factory.CreateBitmapClipper() }.map_err(windows_error)?;
            let rect = wic_rect_for_region(raw_region)?;
            unsafe { clipper.Initialize(&frame, &rect) }.map_err(windows_error)?;
            let clipped_source = clipper.cast::<IWICBitmapSource>().map_err(windows_error)?;
            let oriented_source = orient_bitmap_source(&factory, &clipped_source, orientation)?;
            source_region_to_rgb(
                &factory,
                &oriented_source,
                NativeImageRegion {
                    x: 0,
                    y: 0,
                    width: display_region.width,
                    height: display_region.height,
                },
            )?
        };
        encode_rgb_as_jpeg(rgb)
    }

    pub fn native_decoder_health_for_extensions(extensions: &[&str]) -> NativeDecoderHealth {
        match native_decoder_health(extensions) {
            Ok(health) => health,
            Err(error) => NativeDecoderHealth {
                available: false,
                decoder_names: Vec::new(),
                supported_extensions: Vec::new(),
                missing_extensions: extensions
                    .iter()
                    .map(|extension| normalize_extension_label(extension))
                    .collect(),
                error: Some(error.to_string()),
            },
        }
    }

    fn ensure_com_initialized() -> Result<(), NativeError> {
        THREAD_COM_APARTMENT.with(|slot| {
            if slot.borrow().is_some() {
                return Ok(());
            }
            #[cfg(test)]
            THREAD_COM_INIT_COUNT.with(|count| count.set(count.get() + 1));
            let result = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if result == S_OK || result == S_FALSE {
                *slot.borrow_mut() = Some(ThreadComApartment);
                Ok(())
            } else if result == RPC_E_CHANGED_MODE {
                // Thread is already initialized as STA (e.g., UI/WebView2 thread). WIC works in
                // STA, so return Ok without caching an apartment in TLS: if STA is later torn
                // down on this thread, a subsequent call will cleanly initialize MTA instead of
                // failing with CO_E_NOTINITIALIZED.
                Ok(())
            } else {
                Err(windows_hresult_error(result))
            }
        })
    }

    fn create_factory() -> Result<IWICImagingFactory, NativeError> {
        unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }
            .map_err(windows_error)
    }

    fn create_decoder(
        factory: &IWICImagingFactory,
        path: &Path,
    ) -> Result<windows::Win32::Graphics::Imaging::IWICBitmapDecoder, NativeError> {
        let path_wide =
            crate::atomic_file::encode_windows_api_path(path).map_err(NativeError::Codec)?;
        unsafe {
            factory.CreateDecoderFromFilename(
                PCWSTR::from_raw(path_wide.as_ptr()),
                None,
                GENERIC_READ,
                WICDecodeMetadataCacheOnDemand,
            )
        }
        .map_err(windows_error)
    }

    fn native_decoder_health(extensions: &[&str]) -> Result<NativeDecoderHealth, NativeError> {
        let normalized_extensions: Vec<String> =
            extensions.iter().map(|extension| normalize_extension_label(extension)).collect();

        ensure_com_initialized()?;
        let factory = create_factory()?;
        let enumerator = unsafe { factory.CreateComponentEnumerator(WICDecoder.0 as u32, 0) }
            .map_err(windows_error)?;
        let mut decoder_names = Vec::new();
        let mut supported_extensions = Vec::new();

        loop {
            let mut fetched = 0_u32;
            let mut items = [None];
            let result = unsafe { enumerator.Next(&mut items, Some(&mut fetched)) };
            if result == S_FALSE || fetched == 0 {
                break;
            }
            if result != S_OK {
                return Err(windows_hresult_error(result));
            }

            let Some(component) = items[0].take() else {
                continue;
            };
            let Ok(decoder_info) = component.cast::<IWICBitmapDecoderInfo>() else {
                continue;
            };
            let decoder_extensions = decoder_file_extensions(&decoder_info);
            let decoder_supported_extensions: Vec<String> = normalized_extensions
                .iter()
                .filter(|extension| decoder_extensions.contains(extension))
                .cloned()
                .collect();
            if decoder_supported_extensions.is_empty() {
                continue;
            }

            let decoder_name = wic_string(|buffer, actual| unsafe {
                decoder_info.GetFriendlyName(buffer, actual)
            })
            .unwrap_or_else(|| "Windows Imaging Component decoder".to_string());
            if !decoder_names.contains(&decoder_name) {
                decoder_names.push(decoder_name);
            }
            for extension in decoder_supported_extensions {
                if !supported_extensions.contains(&extension) {
                    supported_extensions.push(extension);
                }
            }
        }

        decoder_names.sort();
        supported_extensions.sort();
        let missing_extensions: Vec<String> = normalized_extensions
            .into_iter()
            .filter(|extension| !supported_extensions.contains(extension))
            .collect();

        Ok(NativeDecoderHealth {
            available: !supported_extensions.is_empty() && missing_extensions.is_empty(),
            decoder_names,
            supported_extensions,
            missing_extensions,
            error: None,
        })
    }

    fn decoder_file_extensions(decoder_info: &IWICBitmapDecoderInfo) -> Vec<String> {
        wic_string(|buffer, actual| unsafe { decoder_info.GetFileExtensions(buffer, actual) })
            .map(|extensions| {
                extensions
                    .split([',', ';', ' '])
                    .map(normalize_extension_label)
                    .filter(|extension| !extension.is_empty())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn normalize_extension_label(extension: &str) -> String {
        extension.trim().trim_start_matches('.').to_ascii_lowercase()
    }

    fn wic_string<F>(mut read: F) -> Option<String>
    where
        F: FnMut(&mut [u16], *mut u32) -> windows::core::Result<()>,
    {
        let mut actual = 0_u32;
        let mut empty_buffer: [u16; 0] = [];
        let probe_result = read(&mut empty_buffer, &mut actual);
        if actual == 0 {
            probe_result.ok()?;
            return None;
        }

        let mut buffer = vec![0_u16; usize::try_from(actual).ok()?];
        actual = 0;
        read(&mut buffer, &mut actual).ok()?;
        let length = usize::try_from(actual).ok()?.saturating_sub(1).min(buffer.len());
        if length == 0 {
            return None;
        }

        Some(String::from_utf16_lossy(&buffer[..length]))
    }

    fn bitmap_source_size(source: &IWICBitmapSource) -> Result<(u32, u32), NativeError> {
        let mut width = 0;
        let mut height = 0;
        unsafe { source.GetSize(&mut width, &mut height) }.map_err(windows_error)?;
        Ok((width, height))
    }

    fn scaled_dimensions(width: u32, height: u32, max_dimension: u32) -> (u32, u32) {
        let scale = (max_dimension as f64 / width.max(height) as f64).min(1.0);
        let target_width = ((width as f64 * scale).round() as u32).max(1);
        let target_height = ((height as f64 * scale).round() as u32).max(1);
        (target_width, target_height)
    }

    fn validate_scaled_source_policy(
        width: u32,
        height: u32,
        max_dimension: u32,
        operation: OperationClass,
    ) -> Result<(u32, u32), NativeError> {
        let limits = image_resource_policy::PolicyLimits::for_active_operation(operation);
        image_resource_policy::validate_dimensions(width, height, &limits)
            .map_err(|error| policy_error(operation, error))?;
        image_resource_policy::validate_working_memory(width, height, 4, 3, &limits)
            .map_err(|error| policy_error(operation, error))?;
        let (target_width, target_height) = scaled_dimensions(width, height, max_dimension);
        image_resource_policy::validate_output_dimensions(target_width, target_height, &limits)
            .map_err(|error| policy_error(operation, error))?;
        image_resource_policy::validate_working_memory(target_width, target_height, 4, 2, &limits)
            .map_err(|error| policy_error(operation, error))?;
        Ok((target_width, target_height))
    }

    fn scaled_source(
        factory: &IWICImagingFactory,
        source: &IWICBitmapSource,
        source_width: u32,
        source_height: u32,
        target_width: u32,
        target_height: u32,
    ) -> Result<IWICBitmapSource, NativeError> {
        if source_width == target_width && source_height == target_height {
            return Ok(source.clone());
        }
        #[cfg(test)]
        WIC_SCALER_INVOCATIONS.with(|count| count.set(count.get() + 1));
        let scaler = unsafe { factory.CreateBitmapScaler() }.map_err(windows_error)?;
        unsafe {
            scaler.Initialize(source, target_width, target_height, WICBitmapInterpolationModeFant)
        }
        .map_err(windows_error)?;
        scaler.cast::<IWICBitmapSource>().map_err(windows_error)
    }

    fn try_decoder_preview(
        factory: &IWICImagingFactory,
        decoder: &IWICBitmapDecoder,
        max_dimension: u32,
        frame0: &LazyFrame0<'_>,
        operation: OperationClass,
    ) -> Result<Option<Vec<u8>>, NativeError> {
        let source = unsafe { decoder.GetPreview() }.ok();
        match source {
            Some(source) => {
                let orientation = frame0.orientation_for_embedded(&source);
                super::optional_native_result(encode_scaled_source_as_jpeg(
                    factory,
                    &source,
                    max_dimension,
                    orientation,
                    operation,
                ))
            }
            None => Ok(None),
        }
    }
    fn try_decoder_thumbnail(
        factory: &IWICImagingFactory,
        decoder: &IWICBitmapDecoder,
        max_dimension: u32,
        frame0: &LazyFrame0<'_>,
        operation: OperationClass,
    ) -> Result<Option<Vec<u8>>, NativeError> {
        let source = unsafe { decoder.GetThumbnail() }.ok();
        match source {
            Some(source) => {
                let orientation = frame0.orientation_for_embedded(&source);
                super::optional_native_result(encode_scaled_source_as_jpeg(
                    factory,
                    &source,
                    max_dimension,
                    orientation,
                    operation,
                ))
            }
            None => Ok(None),
        }
    }
    fn try_decoder_thumbnail_for_preview(
        factory: &IWICImagingFactory,
        decoder: &IWICBitmapDecoder,
        max_dimension: u32,
        frame0: &LazyFrame0<'_>,
        operation: OperationClass,
    ) -> Result<Option<Vec<u8>>, NativeError> {
        let source = unsafe { decoder.GetThumbnail() }.ok();
        match source.filter(|source| source_is_large_enough_for_preview(source, max_dimension)) {
            Some(source) => {
                let orientation = frame0.orientation_for_embedded(&source);
                super::optional_native_result(encode_scaled_source_as_jpeg(
                    factory,
                    &source,
                    max_dimension,
                    orientation,
                    operation,
                ))
            }
            None => Ok(None),
        }
    }
    fn try_frame_thumbnail(
        factory: &IWICImagingFactory,
        frame: &IWICBitmapFrameDecode,
        max_dimension: u32,
        frame0: &LazyFrame0<'_>,
        operation: OperationClass,
    ) -> Result<Option<Vec<u8>>, NativeError> {
        let source = unsafe { frame.GetThumbnail() }.ok();
        match source {
            Some(source) => {
                let orientation = frame0.orientation_for_embedded(&source);
                super::optional_native_result(encode_scaled_source_as_jpeg(
                    factory,
                    &source,
                    max_dimension,
                    orientation,
                    operation,
                ))
            }
            None => Ok(None),
        }
    }
    fn try_frame_thumbnail_for_preview(
        factory: &IWICImagingFactory,
        frame: &IWICBitmapFrameDecode,
        max_dimension: u32,
        frame0: &LazyFrame0<'_>,
        operation: OperationClass,
    ) -> Result<Option<Vec<u8>>, NativeError> {
        let source = unsafe { frame.GetThumbnail() }.ok();
        match source.filter(|source| source_is_large_enough_for_preview(source, max_dimension)) {
            Some(source) => {
                let orientation = frame0.orientation_for_embedded(&source);
                super::optional_native_result(encode_scaled_source_as_jpeg(
                    factory,
                    &source,
                    max_dimension,
                    orientation,
                    operation,
                ))
            }
            None => Ok(None),
        }
    }
    fn source_is_large_enough_for_preview(source: &IWICBitmapSource, max_dimension: u32) -> bool {
        bitmap_source_size(source)
            .map(|(width, height)| {
                width.max(height) >= preview_thumbnail_min_dimension(max_dimension)
            })
            .unwrap_or(false)
    }

    fn preview_thumbnail_min_dimension(max_dimension: u32) -> u32 {
        ((max_dimension / 2).max(1)).max(512).min(max_dimension)
    }

    fn encode_scaled_source_as_jpeg(
        factory: &IWICImagingFactory,
        source: &IWICBitmapSource,
        max_dimension: u32,
        orientation: Orientation,
        operation: OperationClass,
    ) -> Result<Vec<u8>, NativeError> {
        let (width, height) = bitmap_source_size(source)?;
        let (target_width, target_height) =
            validate_scaled_source_policy(width, height, max_dimension, operation)?;
        let scaled = scaled_source(factory, source, width, height, target_width, target_height)?;
        let oriented = orient_bitmap_source(factory, &scaled, orientation)?;
        let rgb = source_to_rgb(factory, &oriented, operation)?;
        encode_rgb_as_jpeg(rgb)
    }

    struct RgbPixels {
        width: u32,
        height: u32,
        pixels: Vec<u8>,
    }

    fn create_rgb_or_bgra_converter(
        factory: &IWICImagingFactory,
        source: &IWICBitmapSource,
    ) -> Result<(windows::Win32::Graphics::Imaging::IWICFormatConverter, bool), NativeError> {
        let rgb_converter = unsafe { factory.CreateFormatConverter() }.map_err(windows_error)?;
        if unsafe {
            rgb_converter.Initialize(
                source,
                &GUID_WICPixelFormat24bppRGB,
                WICBitmapDitherTypeNone,
                None::<&windows::Win32::Graphics::Imaging::IWICPalette>,
                0.0,
                WICBitmapPaletteTypeCustom,
            )
        }
        .is_ok()
        {
            return Ok((rgb_converter, true));
        }

        // Instantiate a fresh IWICFormatConverter for the 32bppBGRA fallback rather than
        // calling Initialize twice on a converter instance whose first Initialize failed.
        let bgra_converter = unsafe { factory.CreateFormatConverter() }.map_err(windows_error)?;
        unsafe {
            bgra_converter.Initialize(
                source,
                &GUID_WICPixelFormat32bppBGRA,
                WICBitmapDitherTypeNone,
                None::<&windows::Win32::Graphics::Imaging::IWICPalette>,
                0.0,
                WICBitmapPaletteTypeCustom,
            )
        }
        .map_err(windows_error)?;
        Ok((bgra_converter, false))
    }

    fn source_to_rgb(
        factory: &IWICImagingFactory,
        source: &IWICBitmapSource,
        operation: OperationClass,
    ) -> Result<RgbPixels, NativeError> {
        let (converter, direct_rgb) = create_rgb_or_bgra_converter(factory, source)?;
        let bpp: u32 = if direct_rgb { 3 } else { 4 };
        let (width, height) = bitmap_source_size(&converter)?;
        let stride = width
            .checked_mul(bpp)
            .ok_or_else(|| "Windows native image stride overflowed".to_string())?;
        let buffer_size = stride
            .checked_mul(height)
            .ok_or_else(|| "Windows native image buffer size overflowed".to_string())?;
        let allocation = image_resource_policy::validate_allocation_for_operation(
            width,
            height,
            u64::from(bpp),
            2,
            operation,
        )
        .map_err(|error| policy_error(operation, error))?;
        let buffer_size = usize::try_from(buffer_size).map_err(|_| {
            "Windows native image buffer is too large for this platform".to_string()
        })?;
        if buffer_size > allocation {
            return Err("Windows native image buffer exceeded the safety estimate"
                .to_string()
                .into());
        }
        let mut pixels = vec![0_u8; buffer_size];

        unsafe { converter.CopyPixels(std::ptr::null(), stride, &mut pixels) }
            .map_err(windows_error)?;

        if !direct_rgb {
            bgra_to_rgb_in_place(&mut pixels);
        }

        Ok(RgbPixels { width, height, pixels })
    }

    fn wic_rect_for_region(region: NativeImageRegion) -> Result<WICRect, NativeError> {
        Ok(WICRect {
            X: i32::try_from(region.x)
                .map_err(|_| "Windows native tile x coordinate is too large".to_string())?,
            Y: i32::try_from(region.y)
                .map_err(|_| "Windows native tile y coordinate is too large".to_string())?,
            Width: i32::try_from(region.width)
                .map_err(|_| "Windows native tile width is too large".to_string())?,
            Height: i32::try_from(region.height)
                .map_err(|_| "Windows native tile height is too large".to_string())?,
        })
    }

    fn source_region_to_rgb(
        factory: &IWICImagingFactory,
        source: &IWICBitmapSource,
        region: NativeImageRegion,
    ) -> Result<RgbPixels, NativeError> {
        let (converter, direct_rgb) = create_rgb_or_bgra_converter(factory, source)?;
        let rect = wic_rect_for_region(region)?;
        let (stride, buffer_size) = if direct_rgb {
            super::region_rgb_buffer_layout(region)?
        } else {
            super::region_buffer_layout(region)?
        };
        let mut pixels = vec![0_u8; buffer_size];

        unsafe { converter.CopyPixels(&rect, stride, &mut pixels) }.map_err(windows_error)?;

        if !direct_rgb {
            bgra_to_rgb_in_place(&mut pixels);
        }

        Ok(RgbPixels { width: region.width, height: region.height, pixels })
    }

    fn clipped_region_for_size(
        source_width: u32,
        source_height: u32,
        region: NativeImageRegion,
    ) -> Result<NativeImageRegion, NativeError> {
        if region.width == 0 || region.height == 0 {
            return Err("Windows native tile region must be greater than zero".to_string().into());
        }

        if region.x >= source_width || region.y >= source_height {
            return Err("Windows native tile region is outside the source image"
                .to_string()
                .into());
        }

        Ok(NativeImageRegion {
            x: region.x,
            y: region.y,
            width: region.width.min(source_width - region.x),
            height: region.height.min(source_height - region.y),
        })
    }

    fn encode_rgb_as_jpeg(rgb: RgbPixels) -> Result<Vec<u8>, NativeError> {
        let image = RgbImage::from_raw(rgb.width, rgb.height, rgb.pixels)
            .ok_or_else(|| "Windows native image buffer had invalid dimensions".to_string())?;

        let mut buffer = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(image)
            .write_to(&mut buffer, image::ImageFormat::Jpeg)
            .map_err(|err| format!("Failed to encode Windows native image: {}", err))?;
        Ok(buffer.into_inner())
    }

    /// Compact 32bpp BGRA pixels into 24bpp RGB in-place without allocating a second buffer.
    fn bgra_to_rgb_in_place(buffer: &mut Vec<u8>) {
        let pixel_count = buffer.len() / 4;
        for index in 0..pixel_count {
            let src = index * 4;
            let dst = index * 3;
            let b = buffer[src];
            let g = buffer[src + 1];
            let r = buffer[src + 2];
            buffer[dst] = r;
            buffer[dst + 1] = g;
            buffer[dst + 2] = b;
        }
        buffer.truncate(pixel_count * 3);
    }

    fn container_format_label(format: windows::core::GUID) -> Option<&'static str> {
        if format == GUID_ContainerFormatJpeg {
            Some("JPEG")
        } else if format == GUID_ContainerFormatPng {
            Some("PNG")
        } else if format == GUID_ContainerFormatGif {
            Some("GIF")
        } else if format == GUID_ContainerFormatBmp {
            Some("BMP")
        } else if format == GUID_ContainerFormatTiff {
            Some("TIFF")
        } else if format == GUID_ContainerFormatWebp {
            Some("WebP")
        } else if format == GUID_ContainerFormatHeif {
            Some("HEIC")
        } else {
            None
        }
    }

    fn windows_error(error: windows::core::Error) -> NativeError {
        NativeError::Codec(error.message().to_string())
    }

    fn windows_hresult_error(error: windows::core::HRESULT) -> NativeError {
        NativeError::Codec(windows::core::Error::from(error).message().to_string())
    }

    #[cfg(test)]
    mod embedded_tests {
        use super::*;
        use image::GenericImageView;

        #[test]
        fn embedded_wic_source_succeeds_without_full_frame_admission() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("embedded.png");
            image::RgbImage::new(32, 24).save(&path).unwrap();
            ensure_com_initialized().unwrap();
            let factory = create_factory().unwrap();
            let decoder = create_decoder(&factory, &path).unwrap();
            let bounded = unsafe { decoder.GetFrame(0) }.unwrap();
            let full = || -> Result<Vec<u8>, NativeError> {
                let limits =
                    image_resource_policy::PolicyLimits::for_operation(OperationClass::Thumbnail);
                image_resource_policy::validate_dimensions(20000, 20000, &limits)
                    .map_err(|error| policy_error(OperationClass::Thumbnail, error))?;
                panic!("full-frame pixels must not be decoded");
            };
            let bytes = embedded_or_full(
                || {
                    encode_scaled_source_as_jpeg(
                        &factory,
                        &bounded,
                        160,
                        Orientation::NoTransforms,
                        OperationClass::Thumbnail,
                    )
                    .map(Some)
                },
                full,
            )
            .unwrap();
            assert_eq!(image::load_from_memory(&bytes).unwrap().width(), 32);
            assert!(matches!(embedded_or_full(|| Ok(None), full), Err(NativeError::Policy(_))));
        }

        #[test]
        fn validate_scaled_source_policy_allows_standard_cameras_and_rejects_abusive_dimensions() {
            // 24 MP and 42 MP camera frames succeed under Thumbnail policy (512 MiB working budget).
            assert_eq!(
                validate_scaled_source_policy(6000, 4000, 320, OperationClass::Thumbnail).unwrap(),
                (320, 213)
            );
            assert_eq!(
                validate_scaled_source_policy(7952, 5304, 320, OperationClass::Thumbnail).unwrap(),
                (320, 213)
            );

            // 24 MP, 45 MP, and 60 MP camera frames succeed under Preview policy (1 GiB working budget).
            assert_eq!(
                validate_scaled_source_policy(6000, 4000, 2048, OperationClass::Preview).unwrap(),
                (2048, 1365)
            );
            assert_eq!(
                validate_scaled_source_policy(8192, 5464, 2048, OperationClass::Preview).unwrap(),
                (2048, 1366)
            );
            assert_eq!(
                validate_scaled_source_policy(9504, 6336, 2048, OperationClass::Preview).unwrap(),
                (2048, 1365)
            );

            // Abusive dimensions remain rejected by policy.
            assert!(matches!(
                validate_scaled_source_policy(20000, 20000, 320, OperationClass::Thumbnail),
                Err(NativeError::Policy(_))
            ));
            assert!(matches!(
                validate_scaled_source_policy(10000, 10000, 2048, OperationClass::Preview),
                Err(NativeError::Policy(_))
            ));
        }

        #[test]
        fn bgra_to_rgb_in_place_converts_complete_pixels_and_ignores_trailing_bytes() {
            let mut empty = Vec::new();
            bgra_to_rgb_in_place(&mut empty);
            assert!(empty.is_empty());

            let mut partial = vec![1, 2, 3];
            bgra_to_rgb_in_place(&mut partial);
            assert!(partial.is_empty());

            let mut exact = vec![10, 20, 30, 255, 40, 50, 60, 128];
            bgra_to_rgb_in_place(&mut exact);
            assert_eq!(exact, vec![30, 20, 10, 60, 50, 40]);

            let mut trailing = vec![10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90];
            bgra_to_rgb_in_place(&mut trailing);
            assert_eq!(trailing, vec![30, 20, 10, 60, 50, 40]);
        }

        #[test]
        fn thread_local_com_guard_initializes_once_per_thread() {
            let init_count = std::thread::spawn(|| {
                ensure_com_initialized().unwrap();
                ensure_com_initialized().unwrap();
                ensure_com_initialized().unwrap();
                THREAD_COM_INIT_COUNT.with(|count| count.get())
            })
            .join()
            .unwrap();
            assert_eq!(init_count, 1);
        }

        #[test]
        fn sta_teardown_recovers_to_mta_on_subsequent_call() {
            use windows::Win32::System::Com::COINIT_APARTMENTTHREADED;

            let init_count = std::thread::spawn(|| {
                let sta = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
                assert!(sta == S_OK || sta == S_FALSE, "unexpected STA init result: {sta:?}");

                // While STA is active, ensure_com_initialized() observes RPC_E_CHANGED_MODE,
                // returns Ok, and intentionally does not cache an apartment in TLS.
                ensure_com_initialized().unwrap();
                let _factory_in_sta = create_factory().unwrap();

                // Tear down the temporary STA apartment.
                unsafe {
                    CoUninitialize();
                }

                // Subsequent call must initialize MTA cleanly instead of hitting
                // CO_E_NOTINITIALIZED.
                ensure_com_initialized().unwrap();
                let _factory_in_mta = create_factory().unwrap();
                // And a further call reuses the cached MTA apartment.
                ensure_com_initialized().unwrap();
                THREAD_COM_INIT_COUNT.with(|count| count.get())
            })
            .join()
            .unwrap();
            assert_eq!(init_count, 2);
        }

        #[test]
        fn wic_scaler_is_skipped_when_dimensions_already_match() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("no-scale.png");
            image::RgbImage::from_pixel(64, 48, image::Rgb([100, 150, 200])).save(&path).unwrap();

            let before = WIC_SCALER_INVOCATIONS.with(|count| count.get());
            let same_size = generate_preview_jpeg(&path, 128).unwrap();
            assert_eq!(WIC_SCALER_INVOCATIONS.with(|count| count.get()), before);
            assert_eq!(image::load_from_memory(&same_size).unwrap().dimensions(), (64, 48));

            let downscaled = generate_thumbnail_jpeg(&path, 32).unwrap();
            assert_eq!(WIC_SCALER_INVOCATIONS.with(|count| count.get()), before + 1);
            assert_eq!(image::load_from_memory(&downscaled).unwrap().dimensions(), (32, 24));
        }

        #[test]
        fn windows_native_codecs_open_extended_length_paths() {
            use std::os::windows::ffi::OsStrExt;
            let dir = tempfile::tempdir().unwrap();
            let mut nested = dir.path().to_path_buf();
            for index in 0..6 {
                nested.push(format!("segment-{index}-abcdefghijklmnopqrstuvwxyz0123456789"));
            }
            std::fs::create_dir_all(&nested).unwrap();
            let path = nested.join("extended-length-native.png");
            assert!(path.as_os_str().encode_wide().count() > 260);
            image::RgbImage::from_pixel(80, 60, image::Rgb([40, 120, 200])).save(&path).unwrap();

            let meta = super::metadata_from_path(&path).unwrap();
            assert_eq!((meta.width, meta.height), (80, 60));

            let thumb = super::generate_thumbnail_jpeg(&path, 40).unwrap();
            assert_eq!(image::load_from_memory(&thumb).unwrap().dimensions(), (40, 30));

            let tile = super::generate_region_jpeg(
                &path,
                NativeImageRegion { x: 10, y: 10, width: 35, height: 24 },
            )
            .unwrap();
            assert_eq!(image::load_from_memory(&tile).unwrap().dimensions(), (35, 24));
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::{NativeDecoderHealth, NativeError, NativeImageMetadata, NativeImageRegion};
    use std::path::Path;

    pub fn metadata_from_path(_path: &Path) -> Result<NativeImageMetadata, NativeError> {
        Err("Windows native codec path is unavailable on this platform".to_string().into())
    }

    pub fn generate_thumbnail_jpeg(
        _path: &Path,
        _max_dimension: u32,
    ) -> Result<Vec<u8>, NativeError> {
        Err("Windows native codec path is unavailable on this platform".to_string().into())
    }

    pub fn generate_preview_jpeg(
        _path: &Path,
        _max_dimension: u32,
    ) -> Result<Vec<u8>, NativeError> {
        Err("Windows native codec path is unavailable on this platform".to_string().into())
    }

    pub fn generate_region_jpeg(
        _path: &Path,
        _region: NativeImageRegion,
    ) -> Result<Vec<u8>, NativeError> {
        Err("Windows native codec path is unavailable on this platform".to_string().into())
    }

    pub fn native_decoder_health_for_extensions(_extensions: &[&str]) -> NativeDecoderHealth {
        NativeDecoderHealth {
            available: false,
            decoder_names: Vec::new(),
            supported_extensions: Vec::new(),
            missing_extensions: Vec::new(),
            error: Some("Windows native codec path is unavailable on this platform".to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_region_overflow_and_budget_fail_before_open_or_allocation() {
        for region in [
            NativeImageRegion { x: u32::MAX, y: 0, width: 2, height: 1 },
            NativeImageRegion { x: 0, y: 0, width: u32::MAX, height: 2 },
            NativeImageRegion { x: 0, y: 0, width: 4097, height: 4097 },
        ] {
            assert!(matches!(
                generate_region_jpeg(Path::new("not-opened.png"), region),
                Err(NativeError::Policy(_))
            ));
        }
        assert_eq!(
            region_buffer_layout(NativeImageRegion { x: 0, y: 0, width: 35, height: 24 }).unwrap(),
            (140, 3360)
        );
    }

    #[test]
    fn codec_capability_uses_rust_for_standard_decode_formats() {
        let capability = codec_capability_for_extension("jpg");

        assert_eq!(capability.metadata, CodecBackend::RustImage);
        assert_eq!(capability.metadata_fallback, None);
        assert_eq!(capability.thumbnail, CodecBackend::RustImage);
        assert_eq!(capability.detail, CodecBackend::RustImage);
    }

    #[test]
    fn codec_capability_keeps_standard_non_jpeg_detail_unsupported() {
        let capability = codec_capability_for_extension("png");

        assert_eq!(capability.metadata, CodecBackend::RustImage);
        assert_eq!(capability.thumbnail, CodecBackend::RustImage);
        assert_eq!(capability.detail, CodecBackend::Unsupported);
    }

    #[cfg(windows)]
    #[test]
    fn codec_capability_prefers_windows_native_for_heif_formats_on_windows() {
        for extension in ["heic", "heif"] {
            let capability = codec_capability_for_extension(extension);

            assert_eq!(capability.metadata, CodecBackend::WindowsNative);
            assert_eq!(capability.metadata_fallback, Some(CodecBackend::BrowserRenderable));
            assert_eq!(capability.thumbnail, CodecBackend::WindowsNative);
            assert_eq!(capability.detail, CodecBackend::WindowsNative);
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn codec_capability_keeps_heif_browser_renderable_without_windows_native() {
        let capability = codec_capability_for_extension("heic");

        assert_eq!(capability.metadata, CodecBackend::BrowserRenderable);
        assert_eq!(capability.metadata_fallback, None);
        assert_eq!(capability.thumbnail, CodecBackend::BrowserRenderable);
        assert_eq!(capability.detail, CodecBackend::Unsupported);
    }

    #[test]
    fn codec_capability_marks_svg_as_browser_renderable() {
        let capability = codec_capability_for_extension("svg");

        assert_eq!(capability.metadata, CodecBackend::BrowserRenderable);
        assert_eq!(capability.metadata_fallback, None);
        assert_eq!(capability.thumbnail, CodecBackend::BrowserRenderable);
        assert_eq!(capability.detail, CodecBackend::Unsupported);
    }

    #[cfg(windows)]
    #[test]
    fn codec_capability_uses_windows_native_for_raw_previews_on_windows() {
        for extension in ["nrw", "srf", "sr2", "pef", "srw"] {
            let capability = codec_capability_for_extension(extension);

            assert_eq!(capability.metadata, CodecBackend::WindowsNative);
            assert_eq!(capability.metadata_fallback, None);
            assert_eq!(capability.thumbnail, CodecBackend::WindowsNative);
            assert_eq!(capability.detail, CodecBackend::Unsupported);
        }
    }

    #[test]
    fn codec_capability_uses_rust_bounded_preview_for_expanded_raw_formats() {
        for extension in ["raf", "nef", "cr2", "cr3", "arw", "dng", "orf", "rw2"] {
            let capability = codec_capability_for_extension(extension);

            assert_eq!(capability.metadata, CodecBackend::RustImage);
            assert_eq!(capability.metadata_fallback, None);
            assert_eq!(capability.thumbnail, CodecBackend::RustImage);
            assert_eq!(capability.detail, CodecBackend::Unsupported);
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn codec_capability_keeps_raw_formats_on_placeholder_paths_without_windows_native() {
        for extension in ["nrw", "srf", "sr2", "pef", "srw"] {
            let capability = codec_capability_for_extension(extension);

            assert_eq!(capability.metadata, CodecBackend::Unsupported);
            assert_eq!(capability.metadata_fallback, None);
            assert_eq!(capability.thumbnail, CodecBackend::Unsupported);
            assert_eq!(capability.detail, CodecBackend::Unsupported);
        }
    }

    #[cfg(windows)]
    #[test]
    fn native_preview_is_preferred_for_heif_formats_on_windows() {
        assert!(should_prefer_native_preview(Path::new("sample.heic")));
        assert!(should_prefer_native_preview(Path::new("sample.HEIF")));
        assert!(should_prefer_native_preview(Path::new("sample.pef")));
        assert!(!should_prefer_native_preview(Path::new("sample.cr2")));
        assert!(!should_prefer_native_preview(Path::new("sample.DNG")));
        assert!(!should_prefer_native_preview(Path::new("sample.jpg")));
    }

    #[cfg(not(windows))]
    #[test]
    fn native_preview_is_not_preferred_without_windows_native_codecs() {
        assert!(!should_prefer_native_preview(Path::new("sample.heic")));
        assert!(!should_prefer_native_preview(Path::new("sample.cr2")));
    }

    #[test]
    fn codec_capability_supports_jxl_via_native_or_browser() {
        let capability = codec_capability_for_extension("jxl");
        assert_eq!(capability.metadata, native_backend_or_browser());
        assert_eq!(capability.metadata_fallback, native_metadata_fallback());
        assert_eq!(capability.thumbnail, native_backend_or_browser());
        assert_eq!(capability.detail, CodecBackend::Unsupported);
    }

    #[test]
    fn codec_capability_rejects_unknown_extensions() {
        let capability = codec_capability_for_extension("txt");

        assert_eq!(capability.metadata, CodecBackend::Unsupported);
        assert_eq!(capability.metadata_fallback, None);
        assert_eq!(capability.thumbnail, CodecBackend::Unsupported);
        assert_eq!(capability.detail, CodecBackend::Unsupported);
    }

    #[test]
    fn raf_bounded_never_prefers_native_container_decoder() {
        let path = Path::new("camera.RAF");
        let capability = codec_capability_for_path(path);
        assert_eq!(capability.metadata, CodecBackend::RustImage);
        assert_eq!(capability.thumbnail, CodecBackend::RustImage);
        assert_eq!(capability.detail, CodecBackend::Unsupported);
        assert!(!should_prefer_native_thumbnail(path));
        assert!(!should_prefer_native_preview(path));
        assert!(!should_prefer_native_detail(path));
        assert!(metadata_from_path(path)
            .unwrap_err()
            .to_string()
            .contains("native container decoding is disabled"));
        assert!(generate_preview_jpeg(path, 160)
            .unwrap_err()
            .to_string()
            .contains("native container decoding is disabled"));
        assert!(generate_thumbnail_jpeg(path, 160)
            .unwrap_err()
            .to_string()
            .contains("native container decoding is disabled"));
        assert!(generate_region_jpeg(
            path,
            NativeImageRegion { x: 0, y: 0, width: 128, height: 128 }
        )
        .unwrap_err()
        .to_string()
        .contains("native container decoding is disabled"));
    }

    #[test]
    fn tiff_family_bounded_never_uses_native_container_decoder() {
        let path = Path::new("camera.NEF");
        let capability = codec_capability_for_path(path);
        assert_eq!(capability.metadata, CodecBackend::RustImage);
        assert_eq!(capability.thumbnail, CodecBackend::RustImage);
        assert_eq!(capability.detail, CodecBackend::Unsupported);
        assert!(!should_prefer_native_thumbnail(path));
        assert!(!should_prefer_native_preview(path));
        for result in [
            metadata_from_path(path).map(|_| ()),
            generate_preview_jpeg(path, 160).map(|_| ()),
            generate_thumbnail_jpeg(path, 160).map(|_| ()),
        ] {
            assert!(result
                .unwrap_err()
                .to_string()
                .contains("native container decoding is disabled"));
        }
        assert!(generate_region_jpeg(path, NativeImageRegion { x: 0, y: 0, width: 1, height: 1 })
            .unwrap_err()
            .to_string()
            .contains("native container decoding is disabled"));
    }

    #[cfg(windows)]
    #[test]
    fn native_decoder_health_finds_builtin_jpeg_decoder_on_windows() {
        let health = native_decoder_health_for_extensions(&["jpg", "jpeg"]);

        assert!(health.available);
        assert!(health.error.is_none());
        assert!(!health.decoder_names.is_empty());
        assert!(health.supported_extensions.contains(&"jpg".to_string()));
        assert!(health.supported_extensions.contains(&"jpeg".to_string()));
        assert!(health.missing_extensions.is_empty());
    }

    #[cfg(not(windows))]
    #[test]
    fn native_decoder_health_reports_unavailable_without_windows_native() {
        let health = native_decoder_health_for_extensions(&["heic"]);

        assert!(!health.available);
        assert!(health.decoder_names.is_empty());
        assert!(health.supported_extensions.is_empty());
        assert!(health.error.as_deref().unwrap_or_default().contains("unavailable"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_native_metadata_reads_dimensions_for_decodable_images() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("native.png");
        image::RgbaImage::from_pixel(17, 11, image::Rgba([20, 40, 60, 255]))
            .save(&image_path)
            .unwrap();

        let metadata = metadata_from_path(&image_path).unwrap();

        assert_eq!(metadata.width, 17);
        assert_eq!(metadata.height, 11);
        assert_eq!(metadata.format, Some("PNG"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_native_thumbnail_generates_bounded_jpeg_for_decodable_images() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("native-thumbnail.png");
        image::RgbaImage::from_pixel(400, 200, image::Rgba([20, 40, 60, 255]))
            .save(&image_path)
            .unwrap();

        let bytes = generate_thumbnail_jpeg(&image_path, 160).unwrap();
        let thumbnail = image::load_from_memory(&bytes).unwrap();

        assert!(thumbnail.width() <= 160);
        assert!(thumbnail.height() <= 160);
    }

    #[cfg(windows)]
    #[test]
    fn windows_native_preview_generates_bounded_jpeg_for_decodable_images() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("native-preview.png");
        image::RgbaImage::from_pixel(1200, 600, image::Rgba([20, 40, 60, 255]))
            .save(&image_path)
            .unwrap();

        let bytes = generate_preview_jpeg(&image_path, 512).unwrap();
        let preview = image::load_from_memory(&bytes).unwrap();

        assert!(preview.width() <= 512);
        assert!(preview.height() <= 512);
    }

    #[cfg(windows)]
    #[test]
    fn windows_native_region_generates_original_scale_jpeg_tile() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("native-region.png");
        image::RgbaImage::from_pixel(120, 90, image::Rgba([20, 40, 60, 255]))
            .save(&image_path)
            .unwrap();

        let bytes = generate_region_jpeg(
            &image_path,
            NativeImageRegion { x: 10, y: 12, width: 35, height: 24 },
        )
        .unwrap();
        let tile = image::load_from_memory(&bytes).unwrap();

        assert_eq!(tile.width(), 35);
        assert_eq!(tile.height(), 24);
    }

    fn asymmetric_quadrant_image(width: u32, height: u32) -> image::RgbImage {
        let mut img = image::RgbImage::new(width, height);
        for y in 0..height {
            for x in 0..width {
                let color = match (x < width / 2, y < height / 2) {
                    (true, true) => image::Rgb([220, 30, 30]), // top-left: red
                    (false, true) => image::Rgb([30, 220, 30]), // top-right: green
                    (true, false) => image::Rgb([30, 30, 220]), // bottom-left: blue
                    (false, false) => image::Rgb([230, 220, 30]), // bottom-right: yellow
                };
                img.put_pixel(x, y, color);
            }
        }
        img
    }

    fn apply_wic_transform_reference(
        img: &image::RgbImage,
        transform: OrientationTransform,
    ) -> image::RgbImage {
        let mut dynamic = image::DynamicImage::ImageRgb8(img.clone());
        if transform.flip_horizontal {
            dynamic = dynamic.fliph();
        }
        if transform.flip_vertical {
            dynamic = dynamic.flipv();
        }
        dynamic = match transform.rotate_degrees {
            90 => dynamic.rotate90(),
            180 => dynamic.rotate180(),
            270 => dynamic.rotate270(),
            _ => dynamic,
        };
        dynamic.into_rgb8()
    }

    #[test]
    fn orientation_helpers_match_image_crate_for_all_eight_exif_orientations() {
        assert_eq!(parse_exif_orientation(0), None);
        assert_eq!(parse_exif_orientation(9), None);
        assert_eq!(parse_exif_orientation_str(" 6 "), Some(Orientation::Rotate90));
        assert_eq!(parse_exif_orientation_str("invalid"), None);

        let raw = asymmetric_quadrant_image(48, 32);
        for exif in 1u16..=8 {
            let orientation = parse_exif_orientation(exif).unwrap();
            let mut expected = image::DynamicImage::ImageRgb8(raw.clone());
            expected.apply_orientation(orientation);
            let expected = expected.into_rgb8();

            assert_eq!(
                oriented_dimensions(48, 32, orientation),
                expected.dimensions(),
                "oriented_dimensions mismatch for EXIF {exif}"
            );
            assert_eq!(
                orientation_swaps_axes(orientation),
                expected.width() == 32 && expected.height() == 48,
                "orientation_swaps_axes mismatch for EXIF {exif}"
            );

            let transformed =
                apply_wic_transform_reference(&raw, orientation_transform(orientation));
            assert_eq!(transformed, expected, "orientation_transform mismatch for EXIF {exif}");

            // Verify inverse tile region mapping + transform round-trip for a non-symmetric tile.
            let display_region = NativeImageRegion { x: 4, y: 6, width: 20, height: 18 };
            let raw_region =
                raw_region_for_orientation(display_region, 48, 32, orientation).unwrap();
            let raw_crop = image::imageops::crop_imm(
                &raw,
                raw_region.x,
                raw_region.y,
                raw_region.width,
                raw_region.height,
            )
            .to_image();
            let oriented_crop =
                apply_wic_transform_reference(&raw_crop, orientation_transform(orientation));
            let expected_crop = image::imageops::crop_imm(
                &expected,
                display_region.x,
                display_region.y,
                display_region.width,
                display_region.height,
            )
            .to_image();
            assert_eq!(
                oriented_crop, expected_crop,
                "raw_region_for_orientation round-trip mismatch for EXIF {exif}"
            );
        }
    }

    #[test]
    fn effective_embedded_orientation_preserves_already_upright_thumbnails() {
        for exif in 1u16..=8 {
            let orientation = parse_exif_orientation(exif).unwrap();
            let swaps = orientation_swaps_axes(orientation);

            // Raw landscape (4000x3000) with unrotated landscape thumbnail (320x240) -> keep orientation.
            assert_eq!(
                effective_embedded_orientation((4000, 3000), (320, 240), orientation),
                orientation,
                "unrotated thumbnail mismatch for EXIF {exif}"
            );

            // Raw landscape (4000x3000) with already-upright portrait thumbnail (240x320):
            // 90°/270° orientations must NOT rotate again; non-swapping orientations stay intact.
            let expected_upright = if swaps { Orientation::NoTransforms } else { orientation };
            assert_eq!(
                effective_embedded_orientation((4000, 3000), (240, 320), orientation),
                expected_upright,
                "already-upright portrait thumbnail mismatch for EXIF {exif}"
            );

            // Raw portrait (3000x4000) with already-upright landscape thumbnail (320x240).
            assert_eq!(
                effective_embedded_orientation((3000, 4000), (320, 240), orientation),
                expected_upright,
                "already-upright landscape thumbnail mismatch for EXIF {exif}"
            );

            // Square raw or square embedded thumbnail: axes are ambiguous, keep frame orientation.
            assert_eq!(
                effective_embedded_orientation((3000, 3000), (240, 320), orientation),
                orientation,
                "square raw mismatch for EXIF {exif}"
            );
            assert_eq!(
                effective_embedded_orientation((4000, 3000), (256, 256), orientation),
                orientation,
                "square embedded mismatch for EXIF {exif}"
            );
        }
    }

    #[cfg(windows)]
    fn jpeg_with_exif_orientation(img: &image::RgbImage, exif_orientation: u16) -> Vec<u8> {
        let base = libjpeg_turbo_rs::compress(
            img.as_raw(),
            img.width() as usize,
            img.height() as usize,
            libjpeg_turbo_rs::PixelFormat::Rgb,
            98,
            libjpeg_turbo_rs::Subsampling::S444,
        )
        .unwrap();
        // Minimal little-endian EXIF APP1 segment containing IFD0 tag 274 (Orientation).
        let mut exif_payload = Vec::from(*b"Exif\0\0");
        exif_payload.extend_from_slice(b"II\x2a\x00");
        exif_payload.extend_from_slice(&8u32.to_le_bytes()); // IFD0 offset
        exif_payload.extend_from_slice(&1u16.to_le_bytes()); // 1 entry
        exif_payload.extend_from_slice(&274u16.to_le_bytes()); // Tag: Orientation
        exif_payload.extend_from_slice(&3u16.to_le_bytes()); // Type: SHORT
        exif_payload.extend_from_slice(&1u32.to_le_bytes()); // Count: 1
        exif_payload.extend_from_slice(&exif_orientation.to_le_bytes());
        exif_payload.extend_from_slice(&0u16.to_le_bytes());
        exif_payload.extend_from_slice(&0u32.to_le_bytes()); // Next IFD = 0

        let mut app1 = vec![0xff, 0xe1];
        app1.extend_from_slice(&((exif_payload.len() + 2) as u16).to_be_bytes());
        app1.extend_from_slice(&exif_payload);

        let mut out = Vec::with_capacity(base.len() + app1.len());
        out.extend_from_slice(&base[..2]); // SOI
        out.extend_from_slice(&app1);
        out.extend_from_slice(&base[2..]);
        out
    }

    #[cfg(windows)]
    #[test]
    fn windows_wic_applies_all_eight_exif_orientations_to_metadata_preview_and_regions() {
        let dir = tempfile::tempdir().unwrap();
        let raw = asymmetric_quadrant_image(64, 48);

        for exif in 1u16..=8 {
            let orientation = parse_exif_orientation(exif).unwrap();
            let mut expected = image::DynamicImage::ImageRgb8(raw.clone());
            expected.apply_orientation(orientation);
            let expected = expected.into_rgb8();

            let path = dir.path().join(format!("oriented_{exif}.jpg"));
            std::fs::write(&path, jpeg_with_exif_orientation(&raw, exif)).unwrap();

            // 1. Metadata reports oriented dimensions.
            let metadata = metadata_from_path(&path).unwrap();
            assert_eq!(
                (metadata.width, metadata.height),
                expected.dimensions(),
                "WIC metadata dimensions mismatch for EXIF {exif}"
            );

            // 2. Preview decodes with exact oriented dimensions and quadrant colors.
            let preview_bytes = generate_preview_jpeg(&path, 512).unwrap();
            let preview = image::load_from_memory(&preview_bytes).unwrap().into_rgb8();
            assert_eq!(
                preview.dimensions(),
                expected.dimensions(),
                "WIC preview dimensions mismatch for EXIF {exif}"
            );
            for (sx, sy) in [
                (expected.width() / 4, expected.height() / 4),
                (expected.width() * 3 / 4, expected.height() / 4),
                (expected.width() / 4, expected.height() * 3 / 4),
                (expected.width() * 3 / 4, expected.height() * 3 / 4),
            ] {
                let got = preview.get_pixel(sx, sy);
                let want = expected.get_pixel(sx, sy);
                assert!(
                    got[0].abs_diff(want[0]) <= 15
                        && got[1].abs_diff(want[1]) <= 15
                        && got[2].abs_diff(want[2]) <= 15,
                    "WIC preview pixel mismatch for EXIF {exif} at ({sx},{sy}): got {got:?}, want {want:?}"
                );
            }

            // 3. Region tile crops in displayed coordinates and matches expected oriented crop.
            let region = NativeImageRegion { x: 8, y: 6, width: 32, height: 28 };
            let tile_bytes = generate_region_jpeg(&path, region).unwrap();
            let tile = image::load_from_memory(&tile_bytes).unwrap().into_rgb8();
            assert_eq!(
                tile.dimensions(),
                (region.width, region.height),
                "WIC region dimensions mismatch for EXIF {exif}"
            );
            for (tx, ty) in [(4, 4), (26, 4), (4, 22), (26, 22)] {
                let got = tile.get_pixel(tx, ty);
                let want = expected.get_pixel(region.x + tx, region.y + ty);
                assert!(
                    got[0].abs_diff(want[0]) <= 15
                        && got[1].abs_diff(want[1]) <= 15
                        && got[2].abs_diff(want[2]) <= 15,
                    "WIC region pixel mismatch for EXIF {exif} at ({tx},{ty}): got {got:?}, want {want:?}"
                );
            }
        }
    }
}
