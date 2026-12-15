use crate::image_resource_policy::{self, OperationClass};
use std::path::Path;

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
    let operation = OperationClass::Tile;
    let checked = || -> Result<(u32, usize), image_resource_policy::ResourcePolicyError> {
        use image_resource_policy::ResourcePolicyError;
        region.x.checked_add(region.width).ok_or(ResourcePolicyError::AllocationOverflow)?;
        region.y.checked_add(region.height).ok_or(ResourcePolicyError::AllocationOverflow)?;
        let stride = region.width.checked_mul(4).ok_or(ResourcePolicyError::AllocationOverflow)?;
        let bytes =
            stride.checked_mul(region.height).ok_or(ResourcePolicyError::AllocationOverflow)?;
        let limits = image_resource_policy::PolicyLimits::for_operation(operation);
        image_resource_policy::validate_output_dimensions(region.width, region.height, &limits)?;
        image_resource_policy::validate_working_memory(region.width, region.height, 4, 3, &limits)?;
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
    image_resource_policy::validate_file_size(path, OperationClass::MetadataOnly)
        .map_err(|error| policy_error(OperationClass::MetadataOnly, error))?;
    let metadata = platform::metadata_from_path(path)?;
    let limits = image_resource_policy::PolicyLimits::for_operation(OperationClass::MetadataOnly);
    image_resource_policy::validate_dimensions(metadata.width, metadata.height, &limits)
        .map_err(|error| policy_error(OperationClass::MetadataOnly, error))?;
    Ok(metadata)
}

pub fn generate_thumbnail_jpeg(path: &Path, max_dimension: u32) -> Result<Vec<u8>, NativeError> {
    reject_raf_container(path)?;
    let _source = image_resource_policy::ImageSource::open(path, OperationClass::Thumbnail)
        .map_err(|error| policy_error(OperationClass::Thumbnail, error))?;
    validate_native_scaled_request(path, max_dimension, OperationClass::Thumbnail)?;
    platform::generate_thumbnail_jpeg(path, max_dimension)
}

pub fn generate_preview_jpeg(path: &Path, max_dimension: u32) -> Result<Vec<u8>, NativeError> {
    reject_raf_container(path)?;
    let _source = image_resource_policy::ImageSource::open(path, OperationClass::Preview)
        .map_err(|error| policy_error(OperationClass::Preview, error))?;
    validate_native_scaled_request(path, max_dimension, OperationClass::Preview)?;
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
    image_resource_policy::validate_file_size(path, OperationClass::Tile)
        .map_err(|error| policy_error(OperationClass::Tile, error))?;
    let limits = image_resource_policy::PolicyLimits::for_operation(OperationClass::Tile);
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

fn validate_native_scaled_request(
    path: &Path,
    max_dimension: u32,
    operation: OperationClass,
) -> Result<(), NativeError> {
    image_resource_policy::validate_requested_dimension(max_dimension, operation)
        .map_err(|error| policy_error(operation, error))?;
    image_resource_policy::validate_file_size(path, operation)
        .map_err(|error| policy_error(operation, error))?;
    Ok(())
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
    use image::{DynamicImage, RgbImage};
    use std::io::Cursor;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::Foundation::{GENERIC_READ, RPC_E_CHANGED_MODE, S_FALSE, S_OK};
    use windows::Win32::Graphics::Imaging::{
        CLSID_WICImagingFactory, GUID_ContainerFormatBmp, GUID_ContainerFormatGif,
        GUID_ContainerFormatHeif, GUID_ContainerFormatJpeg, GUID_ContainerFormatPng,
        GUID_ContainerFormatTiff, GUID_ContainerFormatWebp, GUID_WICPixelFormat32bppBGRA,
        IWICBitmapDecoder, IWICBitmapDecoderInfo, IWICBitmapFrameDecode, IWICBitmapSource,
        IWICImagingFactory, WICBitmapDitherTypeNone, WICBitmapInterpolationModeFant,
        WICBitmapPaletteTypeCustom, WICDecodeMetadataCacheOnDemand, WICDecoder, WICRect,
    };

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

    struct ComApartment {
        should_uninitialize: bool,
    }

    impl Drop for ComApartment {
        fn drop(&mut self) {
            if self.should_uninitialize {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    pub fn metadata_from_path(path: &Path) -> Result<NativeImageMetadata, NativeError> {
        let _com = initialize_com()?;
        let factory = create_factory()?;
        let decoder = create_decoder(&factory, path)?;
        let frame = unsafe { decoder.GetFrame(0) }.map_err(windows_error)?;

        let (width, height) = bitmap_source_size(&frame)?;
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

    fn generate_scaled_jpeg(
        path: &Path,
        max_dimension: u32,
        source_kind: NativeScaledSourceKind,
    ) -> Result<Vec<u8>, NativeError> {
        if max_dimension == 0 {
            return Err("max_dimension must be greater than zero".to_string().into());
        }

        let _com = initialize_com()?;
        let factory = create_factory()?;
        let decoder = create_decoder(&factory, path)?;
        let operation = match source_kind {
            NativeScaledSourceKind::Thumbnail => OperationClass::Thumbnail,
            NativeScaledSourceKind::Preview => OperationClass::Preview,
        };
        // Try decoder-owned sources before frame 0 so RAW codecs can use embedded previews.
        embedded_or_full(
            || {
                Ok(match source_kind {
                    NativeScaledSourceKind::Thumbnail => {
                        try_decoder_thumbnail(&factory, &decoder, max_dimension, operation)?
                            .map(|bytes| Ok(Some(bytes)))
                            .unwrap_or_else(|| {
                                try_decoder_preview(&factory, &decoder, max_dimension, operation)
                            })?
                    }
                    NativeScaledSourceKind::Preview => {
                        try_decoder_preview(&factory, &decoder, max_dimension, operation)?
                            .map(|bytes| Ok(Some(bytes)))
                            .unwrap_or_else(|| {
                                try_decoder_thumbnail_for_preview(
                                    &factory,
                                    &decoder,
                                    max_dimension,
                                    operation,
                                )
                            })?
                    }
                })
            },
            || {
                let frame_for_limits = unsafe { decoder.GetFrame(0) }.map_err(windows_error)?;
                let frame = frame_for_limits;
                if let Some(bytes) = match source_kind {
                    NativeScaledSourceKind::Thumbnail => {
                        try_frame_thumbnail(&factory, &frame, max_dimension, operation)
                    }
                    NativeScaledSourceKind::Preview => {
                        try_frame_thumbnail_for_preview(&factory, &frame, max_dimension, operation)
                    }
                }? {
                    return Ok(bytes);
                }
                let (source_width, source_height) = bitmap_source_size(&frame)?;
                let limits = image_resource_policy::PolicyLimits::for_operation(operation);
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
                encode_scaled_source_as_jpeg(&factory, &frame, max_dimension, operation)
            },
        )
    }

    pub fn generate_region_jpeg(
        path: &Path,
        region: NativeImageRegion,
    ) -> Result<Vec<u8>, NativeError> {
        let _com = initialize_com()?;
        let factory = create_factory()?;
        let decoder = create_decoder(&factory, path)?;
        let frame = unsafe { decoder.GetFrame(0) }.map_err(windows_error)?;
        let limits = image_resource_policy::PolicyLimits::for_operation(OperationClass::Tile);
        let (source_width, source_height) = bitmap_source_size(&frame)?;
        image_resource_policy::validate_dimensions(source_width, source_height, &limits)
            .map_err(|error| policy_error(OperationClass::Tile, error))?;
        let region = clipped_region(&frame, region)?;
        let bgra = source_region_to_bgra(&factory, &frame, region)?;
        encode_bgra_as_jpeg(bgra)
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

    fn initialize_com() -> Result<ComApartment, NativeError> {
        let result = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if result == S_OK || result == S_FALSE {
            return Ok(ComApartment { should_uninitialize: true });
        }

        if result == RPC_E_CHANGED_MODE {
            return Ok(ComApartment { should_uninitialize: false });
        }

        Err(windows_hresult_error(result))
    }

    fn create_factory() -> Result<IWICImagingFactory, NativeError> {
        unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }
            .map_err(windows_error)
    }

    fn create_decoder(
        factory: &IWICImagingFactory,
        path: &Path,
    ) -> Result<windows::Win32::Graphics::Imaging::IWICBitmapDecoder, NativeError> {
        let path_wide = path_to_wide(path);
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

        let _com = initialize_com()?;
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

    fn path_to_wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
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
        let limits = image_resource_policy::PolicyLimits::for_operation(operation);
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
        target_width: u32,
        target_height: u32,
    ) -> Result<IWICBitmapSource, NativeError> {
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
        operation: OperationClass,
    ) -> Result<Option<Vec<u8>>, NativeError> {
        let source = unsafe { decoder.GetPreview() }.ok();
        match source {
            Some(source) => super::optional_native_result(encode_scaled_source_as_jpeg(
                factory,
                &source,
                max_dimension,
                operation,
            )),
            None => Ok(None),
        }
    }
    fn try_decoder_thumbnail(
        factory: &IWICImagingFactory,
        decoder: &IWICBitmapDecoder,
        max_dimension: u32,
        operation: OperationClass,
    ) -> Result<Option<Vec<u8>>, NativeError> {
        let source = unsafe { decoder.GetThumbnail() }.ok();
        match source {
            Some(source) => super::optional_native_result(encode_scaled_source_as_jpeg(
                factory,
                &source,
                max_dimension,
                operation,
            )),
            None => Ok(None),
        }
    }
    fn try_decoder_thumbnail_for_preview(
        factory: &IWICImagingFactory,
        decoder: &IWICBitmapDecoder,
        max_dimension: u32,
        operation: OperationClass,
    ) -> Result<Option<Vec<u8>>, NativeError> {
        let source = unsafe { decoder.GetThumbnail() }.ok();
        match source.filter(|source| source_is_large_enough_for_preview(source, max_dimension)) {
            Some(source) => super::optional_native_result(encode_scaled_source_as_jpeg(
                factory,
                &source,
                max_dimension,
                operation,
            )),
            None => Ok(None),
        }
    }
    fn try_frame_thumbnail(
        factory: &IWICImagingFactory,
        frame: &IWICBitmapFrameDecode,
        max_dimension: u32,
        operation: OperationClass,
    ) -> Result<Option<Vec<u8>>, NativeError> {
        let source = unsafe { frame.GetThumbnail() }.ok();
        match source {
            Some(source) => super::optional_native_result(encode_scaled_source_as_jpeg(
                factory,
                &source,
                max_dimension,
                operation,
            )),
            None => Ok(None),
        }
    }
    fn try_frame_thumbnail_for_preview(
        factory: &IWICImagingFactory,
        frame: &IWICBitmapFrameDecode,
        max_dimension: u32,
        operation: OperationClass,
    ) -> Result<Option<Vec<u8>>, NativeError> {
        let source = unsafe { frame.GetThumbnail() }.ok();
        match source.filter(|source| source_is_large_enough_for_preview(source, max_dimension)) {
            Some(source) => super::optional_native_result(encode_scaled_source_as_jpeg(
                factory,
                &source,
                max_dimension,
                operation,
            )),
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
        operation: OperationClass,
    ) -> Result<Vec<u8>, NativeError> {
        let (width, height) = bitmap_source_size(source)?;
        let (target_width, target_height) =
            validate_scaled_source_policy(width, height, max_dimension, operation)?;
        let source = scaled_source(factory, source, target_width, target_height)?;
        let bgra = source_to_bgra(factory, &source)?;
        encode_bgra_as_jpeg(bgra)
    }

    struct BgraPixels {
        width: u32,
        height: u32,
        pixels: Vec<u8>,
    }

    fn source_to_bgra(
        factory: &IWICImagingFactory,
        source: &IWICBitmapSource,
    ) -> Result<BgraPixels, NativeError> {
        let converter = unsafe { factory.CreateFormatConverter() }.map_err(windows_error)?;
        unsafe {
            converter.Initialize(
                source,
                &GUID_WICPixelFormat32bppBGRA,
                WICBitmapDitherTypeNone,
                None::<&windows::Win32::Graphics::Imaging::IWICPalette>,
                0.0,
                WICBitmapPaletteTypeCustom,
            )
        }
        .map_err(windows_error)?;

        let (width, height) = bitmap_source_size(&converter)?;
        let stride = width
            .checked_mul(4)
            .ok_or_else(|| "Windows native image stride overflowed".to_string())?;
        let buffer_size = stride
            .checked_mul(height)
            .ok_or_else(|| "Windows native image buffer size overflowed".to_string())?;
        let allocation = image_resource_policy::validate_allocation_for_operation(
            width,
            height,
            4,
            2,
            OperationClass::Preview,
        )
        .map_err(|error| policy_error(OperationClass::Preview, error))?;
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

        Ok(BgraPixels { width, height, pixels })
    }

    fn source_region_to_bgra(
        factory: &IWICImagingFactory,
        source: &IWICBitmapSource,
        region: NativeImageRegion,
    ) -> Result<BgraPixels, NativeError> {
        let converter = unsafe { factory.CreateFormatConverter() }.map_err(windows_error)?;
        unsafe {
            converter.Initialize(
                source,
                &GUID_WICPixelFormat32bppBGRA,
                WICBitmapDitherTypeNone,
                None::<&windows::Win32::Graphics::Imaging::IWICPalette>,
                0.0,
                WICBitmapPaletteTypeCustom,
            )
        }
        .map_err(windows_error)?;

        let rect = WICRect {
            X: i32::try_from(region.x)
                .map_err(|_| "Windows native tile x coordinate is too large".to_string())?,
            Y: i32::try_from(region.y)
                .map_err(|_| "Windows native tile y coordinate is too large".to_string())?,
            Width: i32::try_from(region.width)
                .map_err(|_| "Windows native tile width is too large".to_string())?,
            Height: i32::try_from(region.height)
                .map_err(|_| "Windows native tile height is too large".to_string())?,
        };
        let (stride, buffer_size) = super::region_buffer_layout(region)?;
        let mut pixels = vec![0_u8; buffer_size];

        unsafe { converter.CopyPixels(&rect, stride, &mut pixels) }.map_err(windows_error)?;

        Ok(BgraPixels { width: region.width, height: region.height, pixels })
    }

    fn clipped_region(
        source: &IWICBitmapSource,
        region: NativeImageRegion,
    ) -> Result<NativeImageRegion, NativeError> {
        if region.width == 0 || region.height == 0 {
            return Err("Windows native tile region must be greater than zero".to_string().into());
        }

        let (source_width, source_height) = bitmap_source_size(source)?;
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

    fn encode_bgra_as_jpeg(bgra: BgraPixels) -> Result<Vec<u8>, NativeError> {
        let rgb = bgra_to_rgb(&bgra.pixels)?;
        let image = RgbImage::from_raw(bgra.width, bgra.height, rgb)
            .ok_or_else(|| "Windows native image buffer had invalid dimensions".to_string())?;

        let mut buffer = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(image)
            .write_to(&mut buffer, image::ImageFormat::Jpeg)
            .map_err(|err| format!("Failed to encode Windows native image: {}", err))?;
        Ok(buffer.into_inner())
    }

    fn bgra_to_rgb(bgra: &[u8]) -> Result<Vec<u8>, NativeError> {
        let capacity = bgra
            .len()
            .checked_div(4)
            .and_then(|pixels| pixels.checked_mul(3))
            .ok_or_else(|| "Windows native RGB buffer size overflowed".to_string())?;
        let mut rgb = Vec::with_capacity(capacity);
        for pixel in bgra.as_chunks::<4>().0 {
            rgb.push(pixel[2]);
            rgb.push(pixel[1]);
            rgb.push(pixel[0]);
        }
        Ok(rgb)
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

        #[test]
        fn embedded_wic_source_succeeds_without_full_frame_admission() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("embedded.png");
            image::RgbImage::new(32, 24).save(&path).unwrap();
            let _com = initialize_com().unwrap();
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
                    encode_scaled_source_as_jpeg(&factory, &bounded, 160, OperationClass::Thumbnail)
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
        fn bgra_to_rgb_converts_complete_pixels_and_ignores_trailing_bytes() {
            assert!(bgra_to_rgb(&[]).unwrap().is_empty());
            assert!(bgra_to_rgb(&[1, 2, 3]).unwrap().is_empty());
            assert_eq!(
                bgra_to_rgb(&[10, 20, 30, 255, 40, 50, 60, 128]).unwrap(),
                vec![30, 20, 10, 60, 50, 40]
            );
            assert_eq!(
                bgra_to_rgb(&[10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90]).unwrap(),
                vec![30, 20, 10, 60, 50, 40]
            );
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
}
