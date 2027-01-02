use crate::image_resource_policy::{self, OperationClass};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

#[derive(Debug, Serialize, Clone)]
pub struct ExifData {
    pub make: Option<String>,
    pub model: Option<String>,
    pub software: Option<String>,
    pub date_time: Option<String>,
    pub f_number: Option<f64>,
    pub exposure_time: Option<String>,
    pub iso: Option<u32>,
    pub focal_length: Option<String>,
    pub raw: HashMap<String, String>,
}

const MAX_XMP_SIDECAR_BYTES: u64 = 2 * 1024 * 1024;
const MAX_EMBEDDED_METADATA_READ_BYTES: u64 = 8 * 1024 * 1024;
const MAX_TIFF_IFD_ENTRIES: usize = 4_096;
const MAX_TIFF_IFDS: usize = 8;
const MAX_ISO_BOXES: usize = 512;
const CANON_CR3_META_UUID: [u8; 16] = [
    0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0, 0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48,
];
const CANON_CR3_PREVIEW_UUID: [u8; 16] = [
    0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88, 0xb9, 0xfb, 0xb7, 0xdc, 0x40, 0x6e, 0x4d, 0x16,
];

fn policy_error(error: image_resource_policy::ResourcePolicyError) -> String {
    image_resource_policy::record_rejection(OperationClass::MetadataOnly);
    error.to_string()
}

fn read_bounded_text(path: &Path, max_bytes: u64) -> Result<String, String> {
    let file =
        fs::File::open(path).map_err(|error| format!("Failed to read XMP sidecar: {error}"))?;
    let mut bytes = Vec::new();
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Failed to read XMP sidecar: {error}"))?;
    if bytes.len() as u64 > max_bytes {
        image_resource_policy::record_rejection(OperationClass::MetadataOnly);
        return Err("XMP sidecar is too large to read safely".to_string());
    }
    String::from_utf8(bytes).map_err(|error| format!("XMP sidecar is not valid UTF-8: {error}"))
}

#[cfg(test)]
fn read_bounded_prefix(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let file = fs::File::open(path).map_err(|error| format!("Failed to open image: {error}"))?;
    let mut bytes = Vec::new();
    file.take(max_bytes)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Failed to read bounded embedded metadata: {error}"))?;
    Ok(bytes)
}

#[derive(Clone, Copy)]
enum TiffEndian {
    Little,
    Big,
}

impl TiffEndian {
    fn u16(self, bytes: &[u8]) -> u16 {
        let value = [bytes[0], bytes[1]];
        match self {
            Self::Little => u16::from_le_bytes(value),
            Self::Big => u16::from_be_bytes(value),
        }
    }

    fn u32(self, bytes: &[u8]) -> u32 {
        let value = [bytes[0], bytes[1], bytes[2], bytes[3]];
        match self {
            Self::Little => u32::from_le_bytes(value),
            Self::Big => u32::from_be_bytes(value),
        }
    }

    fn put_u32(self, target: &mut [u8], value: u32) {
        let bytes = match self {
            Self::Little => value.to_le_bytes(),
            Self::Big => value.to_be_bytes(),
        };
        target.copy_from_slice(&bytes);
    }
}

#[derive(Debug)]
enum TiffCompactError {
    Io(std::io::Error),
    Invalid(&'static str),
    Budget,
    Offset,
}

impl std::fmt::Display for TiffCompactError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(error) => write!(formatter, "{error}"),
            Self::Invalid(message) => formatter.write_str(message),
            Self::Budget => formatter.write_str("embedded metadata exceeds the safe read budget"),
            Self::Offset => formatter.write_str("embedded metadata contains an invalid offset"),
        }
    }
}

struct BoundedTiffSource<R = fs::File> {
    file: R,
    file_len: u64,
    bytes_read: u64,
    limit: u64,
}

#[cfg(test)]
impl BoundedTiffSource {
    fn open(path: &Path) -> Result<Self, TiffCompactError> {
        let file = fs::File::open(path).map_err(TiffCompactError::Io)?;
        let file_len = file.metadata().map_err(TiffCompactError::Io)?.len();
        image_resource_policy::validate_input_bytes(
            file_len,
            &image_resource_policy::PolicyLimits::for_operation(OperationClass::MetadataOnly),
        )
        .map_err(|_| TiffCompactError::Budget)?;
        Ok(Self { file, file_len, bytes_read: 0, limit: MAX_EMBEDDED_METADATA_READ_BYTES })
    }
}

impl BoundedTiffSource<std::io::BufReader<image_resource_policy::BoundedSourceReader>> {
    fn from_image_source(
        source: &image_resource_policy::ImageSource,
    ) -> Result<Self, TiffCompactError> {
        let reader = source.reader().map_err(|error| match error {
            image_resource_policy::ResourcePolicyError::InputBytesExceedLimit { .. }
            | image_resource_policy::ResourcePolicyError::MetadataBytesExceedLimit { .. }
            | image_resource_policy::ResourcePolicyError::WorkingBytesExceedLimit { .. } => {
                TiffCompactError::Budget
            }
            other => TiffCompactError::Io(std::io::Error::other(other)),
        })?;
        Ok(Self {
            file: reader,
            file_len: source.encoded_len(),
            bytes_read: 0,
            limit: MAX_EMBEDDED_METADATA_READ_BYTES,
        })
    }
}

impl<R: Read + Seek> BoundedTiffSource<R> {
    fn read_at(&mut self, offset: u64, length: usize) -> Result<Vec<u8>, TiffCompactError> {
        let length_u64 = u64::try_from(length).map_err(|_| TiffCompactError::Offset)?;
        let end = offset.checked_add(length_u64).ok_or(TiffCompactError::Offset)?;
        if end > self.file_len {
            return Err(TiffCompactError::Offset);
        }
        let next_budget =
            self.bytes_read.checked_add(length_u64).ok_or(TiffCompactError::Budget)?;
        if next_budget > self.limit {
            return Err(TiffCompactError::Budget);
        }
        self.file.seek(SeekFrom::Start(offset)).map_err(TiffCompactError::Io)?;
        let mut bytes = vec![0; length];
        self.file.read_exact(&mut bytes).map_err(TiffCompactError::Io)?;
        self.bytes_read = next_budget;
        Ok(bytes)
    }

    fn file_len(&self) -> u64 {
        self.file_len
    }

    fn check_range(&self, offset: u64, length: u64) -> Result<(), TiffCompactError> {
        let end = offset.checked_add(length).ok_or(TiffCompactError::Offset)?;
        if end > self.file_len {
            return Err(TiffCompactError::Offset);
        }
        Ok(())
    }
}

struct TiffCompactor<R = fs::File> {
    source: BoundedTiffSource<R>,
    endian: TiffEndian,
    ifd0_offset: u32,
    is_rw2: bool,
    rw2_jpg_from_raw: Option<(u64, u64)>,
    output: Vec<u8>,
    ifd_offsets: HashMap<u32, u32>,
    active_ifds: std::collections::HashSet<u32>,
    ifd_count: usize,
}

#[cfg(test)]
impl TiffCompactor<fs::File> {
    fn new(path: &Path) -> Result<Self, TiffCompactError> {
        let source = BoundedTiffSource::open(path)?;
        Self::from_source(source, None)
    }
}

impl<R: Read + Seek> TiffCompactor<R> {
    fn from_source(
        mut source: BoundedTiffSource<R>,
        preloaded_header: Option<&[u8]>,
    ) -> Result<Self, TiffCompactError> {
        let header = match preloaded_header {
            Some(bytes) if bytes.len() >= 8 => bytes[..8].to_vec(),
            _ => source.read_at(0, 8)?,
        };
        let endian = match &header[..2] {
            b"II" => TiffEndian::Little,
            b"MM" => TiffEndian::Big,
            _ => return Err(TiffCompactError::Invalid("invalid TIFF byte order")),
        };
        let magic = endian.u16(&header[2..4]);
        let supported_magic = match endian {
            TiffEndian::Little => matches!(magic, 42 | 0x4f52 | 0x5352 | 0x0055),
            TiffEndian::Big => magic == 42,
        };
        if !supported_magic {
            return Err(TiffCompactError::Invalid("unsupported TIFF header"));
        }
        let is_rw2 = matches!(endian, TiffEndian::Little) && magic == 0x0055;
        let first_ifd = endian.u32(&header[4..8]);
        let mut output = header;
        let normalized_magic = match endian {
            TiffEndian::Little => 42u16.to_le_bytes(),
            TiffEndian::Big => 42u16.to_be_bytes(),
        };
        output[2..4].copy_from_slice(&normalized_magic);
        output[4..8].copy_from_slice(&[0; 4]);
        let mut compactor = Self {
            source,
            endian,
            ifd0_offset: first_ifd,
            is_rw2,
            rw2_jpg_from_raw: None,
            output,
            ifd_offsets: HashMap::new(),
            active_ifds: std::collections::HashSet::new(),
            ifd_count: 0,
        };
        let compact_ifd = compactor.append_ifd(first_ifd)?;
        let endian = compactor.endian;
        endian.put_u32(&mut compactor.output[4..8], compact_ifd);
        Ok(compactor)
    }

    fn append_ifd(&mut self, original_offset: u32) -> Result<u32, TiffCompactError> {
        if original_offset == 0 {
            return Ok(0);
        }
        if self.active_ifds.contains(&original_offset) {
            return Err(TiffCompactError::Invalid("cyclic TIFF IFD pointer"));
        }
        if let Some(&offset) = self.ifd_offsets.get(&original_offset) {
            return Ok(offset);
        }
        if self.ifd_count >= MAX_TIFF_IFDS {
            return Err(TiffCompactError::Budget);
        }

        let count_bytes = self.source.read_at(u64::from(original_offset), 2)?;
        let count = usize::from(self.endian.u16(&count_bytes));
        if count > MAX_TIFF_IFD_ENTRIES {
            return Err(TiffCompactError::Budget);
        }
        let entries_bytes = count.checked_mul(12).ok_or(TiffCompactError::Budget)?;
        let rest_length = entries_bytes.checked_add(4).ok_or(TiffCompactError::Budget)?;
        let block_length = 2usize.checked_add(rest_length).ok_or(TiffCompactError::Budget)?;
        let rest_offset =
            u64::from(original_offset).checked_add(2).ok_or(TiffCompactError::Offset)?;
        let rest = self.source.read_at(rest_offset, rest_length)?;
        let mut original_block = Vec::with_capacity(block_length);
        original_block.extend_from_slice(&count_bytes);
        original_block.extend_from_slice(&rest);
        let compact_offset =
            u32::try_from(self.output.len()).map_err(|_| TiffCompactError::Budget)?;
        if self.output.len().checked_add(block_length).ok_or(TiffCompactError::Budget)?
            > usize::try_from(MAX_EMBEDDED_METADATA_READ_BYTES).unwrap()
        {
            return Err(TiffCompactError::Budget);
        }
        self.output.extend_from_slice(&original_block);
        self.ifd_offsets.insert(original_offset, compact_offset);
        self.active_ifds.insert(original_offset);
        self.ifd_count += 1;

        for index in 0..count {
            let entry_offset = 2 + index * 12;
            let tag = self.endian.u16(&original_block[entry_offset..entry_offset + 2]);
            let typ = self.endian.u16(&original_block[entry_offset + 2..entry_offset + 4]);
            let count = self.endian.u32(&original_block[entry_offset + 4..entry_offset + 8]);
            let unit_size =
                tiff_type_size(typ).ok_or(TiffCompactError::Invalid("unsupported TIFF type"))?;
            let value_length =
                unit_size.checked_mul(u64::from(count)).ok_or(TiffCompactError::Budget)?;
            let output_entry = usize::try_from(compact_offset)
                .ok()
                .and_then(|offset| offset.checked_add(entry_offset))
                .ok_or(TiffCompactError::Budget)?;
            if value_length <= 4 {
                if is_tiff_ifd_pointer(tag, typ, count) {
                    let child =
                        self.endian.u32(&original_block[entry_offset + 8..entry_offset + 12]);
                    let compact_child = self.append_ifd(child)?;
                    self.endian.put_u32(
                        &mut self.output[output_entry + 8..output_entry + 12],
                        compact_child,
                    );
                }
                continue;
            }

            let original_value_offset =
                self.endian.u32(&original_block[entry_offset + 8..entry_offset + 12]);
            if self.is_rw2 && original_offset == self.ifd0_offset && tag == 0x002e && typ == 7 {
                let start = u64::from(original_value_offset);
                self.source.check_range(start, value_length)?;
                let end = start.checked_add(value_length).ok_or(TiffCompactError::Offset)?;
                self.rw2_jpg_from_raw = Some((start, end));
                // Omit the multi-megabyte embedded JPEG payload from the compacted TIFF
                // so it never blows the 8 MiB metadata budget; we scan its APP1 EXIF directly.
                self.output[output_entry + 4..output_entry + 8].copy_from_slice(&[0; 4]);
                self.output[output_entry + 8..output_entry + 12].copy_from_slice(&[0; 4]);
                continue;
            }
            let value = self.source.read_at(
                u64::from(original_value_offset),
                usize::try_from(value_length).map_err(|_| TiffCompactError::Budget)?,
            )?;
            if self.output.len().checked_add(value.len()).ok_or(TiffCompactError::Budget)?
                > usize::try_from(MAX_EMBEDDED_METADATA_READ_BYTES).unwrap()
            {
                return Err(TiffCompactError::Budget);
            }
            let compact_value_offset =
                u32::try_from(self.output.len()).map_err(|_| TiffCompactError::Budget)?;
            self.output.extend_from_slice(&value);
            self.endian.put_u32(
                &mut self.output[output_entry + 8..output_entry + 12],
                compact_value_offset,
            );
        }

        let next_offset_position = usize::try_from(compact_offset)
            .ok()
            .and_then(|offset| offset.checked_add(2 + entries_bytes))
            .ok_or(TiffCompactError::Budget)?;
        let next_original = self.endian.u32(&original_block[2 + entries_bytes..block_length]);
        let next_compact = self.append_ifd(next_original)?;
        self.endian.put_u32(
            &mut self.output[next_offset_position..next_offset_position + 4],
            next_compact,
        );
        self.active_ifds.remove(&original_offset);
        Ok(compact_offset)
    }
}

fn tiff_type_size(typ: u16) -> Option<u64> {
    match typ {
        1 | 2 | 6 | 7 => Some(1),
        3 | 8 => Some(2),
        4 | 9 | 11 | 13 => Some(4),
        5 | 10 | 12 => Some(8),
        _ => None,
    }
}

fn is_tiff_ifd_pointer(tag: u16, typ: u16, count: u32) -> bool {
    matches!(typ, 4 | 13) && count == 1 && matches!(tag, 0x8769 | 0x8825 | 0xa005)
}

// The EXIF parser revisits shared child IFDs for every incoming pointer. Bound
// that expanded traversal, not just the number of unique source IFDs. Apply this
// equally to compact TIFFs and TIFF payloads extracted from image containers.
fn with_admitted_tiff<T>(
    mut bytes: Vec<u8>,
    parse: impl FnOnce(Vec<u8>) -> Result<T, String>,
) -> Result<T, String> {
    fn admit(bytes: &[u8]) -> Result<(TiffEndian, Vec<usize>), TiffCompactError> {
        struct Walk<'a> {
            bytes: &'a [u8],
            endian: TiffEndian,
            entries: usize,
            expanded_bytes: u64,
            type13_pointers: Vec<usize>,
        }
        impl Walk<'_> {
            fn range(&self, offset: usize, length: usize) -> Result<&[u8], TiffCompactError> {
                self.bytes
                    .get(offset..offset.checked_add(length).ok_or(TiffCompactError::Offset)?)
                    .ok_or(TiffCompactError::Offset)
            }

            fn ifd(&mut self, offset: usize, context: u8) -> Result<u32, TiffCompactError> {
                let count = usize::from(self.endian.u16(self.range(offset, 2)?));
                self.entries = self.entries.checked_add(count).ok_or(TiffCompactError::Budget)?;
                if self.entries > MAX_TIFF_IFD_ENTRIES {
                    return Err(TiffCompactError::Budget);
                }
                // At most three context levels: TIFF -> Exif -> Interop;
                // GPS is a leaf. Match kamadak-exif's context-sensitive tags.
                for index in 0..count {
                    let entry_offset = offset + 2 + index * 12;
                    let entry = self.range(entry_offset, 12)?;
                    let tag = self.endian.u16(entry);
                    let typ = self.endian.u16(&entry[2..]);
                    let units = self.endian.u32(&entry[4..]);
                    let value_offset = self.endian.u32(&entry[8..]);
                    let length = tiff_type_size(typ).unwrap_or(0) * u64::from(units);
                    if length > 4 {
                        self.range(
                            value_offset as usize,
                            usize::try_from(length).map_err(|_| TiffCompactError::Budget)?,
                        )?;
                    }
                    // Include field/index bookkeeping and vector capacity growth.
                    // Only ASCII has a nested Vec per unit (one string per NUL);
                    // byte/MakerNote and numeric values use flat typed vectors.
                    // Charge aliases again: the parser allocates them again.
                    let value_allocation =
                        if typ == 2 { 64 * (u64::from(units) + 1) + length } else { 2 * length };
                    self.expanded_bytes = self
                        .expanded_bytes
                        .checked_add(256 + value_allocation)
                        .ok_or(TiffCompactError::Budget)?;
                    // Reserve half the working budget for retained raw bytes,
                    // display strings and the final metadata map. The separate
                    // input/output metadata ceiling remains 8 MiB.
                    if self.expanded_bytes
                        > image_resource_policy::PolicyLimits::for_operation(
                            OperationClass::MetadataOnly,
                        )
                        .max_working_bytes
                            / 2
                    {
                        return Err(TiffCompactError::Budget);
                    }
                    let child_context = match (context, tag) {
                        (0, 0x8769) => Some(1),
                        (0, 0x8825) => Some(2),
                        (1, 0xa005) => Some(3),
                        _ => None,
                    };
                    if let Some(child_context) = child_context {
                        if !matches!(typ, 4 | 13) || units != 1 {
                            return Err(TiffCompactError::Invalid(
                                "invalid TIFF structural pointer",
                            ));
                        }
                        if typ == 13 {
                            self.type13_pointers.push(entry_offset + 2);
                        }
                        if self.ifd(value_offset as usize, child_context)? != 0 {
                            return Err(TiffCompactError::Invalid("unexpected child TIFF chain"));
                        }
                    }
                }
                Ok(self.endian.u32(self.range(offset + 2 + count * 12, 4)?))
            }
        }
        if bytes.len() as u64 > MAX_EMBEDDED_METADATA_READ_BYTES {
            return Err(TiffCompactError::Budget);
        }
        if bytes.len() < 8 {
            return Err(TiffCompactError::Offset);
        }
        let endian = match &bytes[..2] {
            b"II" => TiffEndian::Little,
            b"MM" => TiffEndian::Big,
            _ => return Err(TiffCompactError::Invalid("invalid TIFF byte order")),
        };
        if endian.u16(&bytes[2..]) != 42 {
            return Err(TiffCompactError::Invalid("unsupported TIFF header"));
        }
        let mut walk =
            Walk { bytes, endian, entries: 0, expanded_bytes: 0, type13_pointers: Vec::new() };
        let mut offset = endian.u32(&bytes[4..]);
        for _ in 0..MAX_TIFF_IFDS {
            if offset == 0 {
                return Ok((endian, walk.type13_pointers));
            }
            offset = walk.ifd(offset as usize, 0)?;
        }
        if offset == 0 {
            Ok((endian, walk.type13_pointers))
        } else {
            Err(TiffCompactError::Budget)
        }
    }
    let (endian, type13_pointers) = admit(&bytes).map_err(|error| {
        if matches!(error, TiffCompactError::Budget) {
            image_resource_policy::record_rejection(OperationClass::MetadataOnly);
        }
        format!("Bounded EXIF expansion failed: {error}")
    })?;
    // Normalize TIFF type-13 (IFD) structural pointers to type-4 (LONG) so
    // kamadak-exif traverses ExifIFD/GPSIFD/InteropIFD cleanly.
    let long_type = match endian {
        TiffEndian::Little => 4u16.to_le_bytes(),
        TiffEndian::Big => 4u16.to_be_bytes(),
    };
    for type_offset in type13_pointers {
        bytes[type_offset..type_offset + 2].copy_from_slice(&long_type);
    }
    parse(bytes)
}

#[cfg(test)]
fn compact_tiff(path: &Path) -> Result<Vec<u8>, String> {
    TiffCompactor::new(path).map(|compactor| compactor.output).map_err(|error| {
        if matches!(error, TiffCompactError::Budget) {
            image_resource_policy::record_rejection(OperationClass::MetadataOnly);
        }
        format!("Bounded TIFF metadata read failed: {error}")
    })
}

fn compact_tiff_payloads_from_source<R: Read + Seek>(
    source: BoundedTiffSource<R>,
    header: &[u8],
) -> Result<Vec<Vec<u8>>, String> {
    let mut compactor = TiffCompactor::from_source(source, Some(header)).map_err(|error| {
        if matches!(error, TiffCompactError::Budget) {
            image_resource_policy::record_rejection(OperationClass::MetadataOnly);
        }
        format!("Bounded TIFF metadata read failed: {error}")
    })?;
    let mut payloads = vec![compactor.output];
    if let Some((start, end)) = compactor.rw2_jpg_from_raw {
        match scan_jpeg_exif_in_range(&mut compactor.source, start, end) {
            Ok(Some(exif)) => payloads.push(exif),
            Ok(None) => {}
            Err(TiffCompactError::Budget) => {
                image_resource_policy::record_rejection(OperationClass::MetadataOnly);
                return Err(format!(
                    "Bounded TIFF metadata read failed: {}",
                    TiffCompactError::Budget
                ));
            }
            Err(_) => {}
        }
    }
    Ok(payloads)
}

fn be_u16(bytes: &[u8]) -> u16 {
    u16::from_be_bytes([bytes[0], bytes[1]])
}

fn be_u32(bytes: &[u8]) -> u32 {
    u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

fn le_u32(bytes: &[u8]) -> u32 {
    u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

fn append_bounded<R: Read + Seek>(
    source: &mut BoundedTiffSource<R>,
    output: &mut Vec<u8>,
    offset: u64,
    length: u64,
) -> Result<(), TiffCompactError> {
    source.check_range(offset, length)?;
    let length = usize::try_from(length).map_err(|_| TiffCompactError::Budget)?;
    let next_len = output.len().checked_add(length).ok_or(TiffCompactError::Budget)?;
    if next_len > usize::try_from(MAX_EMBEDDED_METADATA_READ_BYTES).unwrap() {
        return Err(TiffCompactError::Budget);
    }
    output.extend_from_slice(&source.read_at(offset, length)?);
    Ok(())
}

fn scan_jpeg_exif_in_range<R: Read + Seek>(
    source: &mut BoundedTiffSource<R>,
    start: u64,
    end: u64,
) -> Result<Option<Vec<u8>>, TiffCompactError> {
    if end <= start || end - start < 2 || end > source.file_len() {
        return Ok(None);
    }
    if source.read_at(start, 2)?.as_slice() != b"\xff\xd8" {
        return Ok(None);
    }
    let mut position = start.checked_add(2).ok_or(TiffCompactError::Offset)?;
    while position < end {
        if position.checked_add(2).is_none_or(|p| p > end) {
            return Err(TiffCompactError::Offset);
        }
        let marker_start = position;
        let mut prefix = source.read_at(position, 2)?;
        if prefix[0] != 0xff {
            return Err(TiffCompactError::Invalid("malformed JPEG marker"));
        }
        while prefix[1] == 0xff {
            position = position.checked_add(1).ok_or(TiffCompactError::Offset)?;
            if position.checked_add(2).is_none_or(|p| p > end) {
                return Err(TiffCompactError::Offset);
            }
            prefix = source.read_at(position, 2)?;
        }
        let marker = prefix[1];
        position = position.checked_add(2).ok_or(TiffCompactError::Offset)?;
        if marker == 0xda || marker == 0xd9 {
            break;
        }
        if marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        if position.checked_add(2).is_none_or(|p| p > end) {
            return Err(TiffCompactError::Offset);
        }
        let length_bytes = source.read_at(position, 2)?;
        let segment_length = u64::from(be_u16(&length_bytes));
        if segment_length < 2 {
            return Err(TiffCompactError::Invalid("malformed JPEG segment"));
        }
        let payload_offset = position.checked_add(2).ok_or(TiffCompactError::Offset)?;
        let payload_length = segment_length - 2;
        if payload_offset.checked_add(payload_length).is_none_or(|p| p > end) {
            return Err(TiffCompactError::Offset);
        }
        if marker == 0xe1 && payload_length >= 6 {
            let signature = source.read_at(payload_offset, 6)?;
            if signature.as_slice() == b"Exif\0\0" {
                let mut exif = Vec::new();
                append_bounded(
                    source,
                    &mut exif,
                    payload_offset.checked_add(6).ok_or(TiffCompactError::Offset)?,
                    payload_length - 6,
                )?;
                return Ok(Some(exif));
            }
        }
        position = payload_offset.checked_add(payload_length).ok_or(TiffCompactError::Offset)?;
        if position <= marker_start {
            return Err(TiffCompactError::Invalid("malformed JPEG segment range"));
        }
    }
    Ok(None)
}

fn scan_jpeg_exif_from_source<R: Read + Seek>(
    source: &mut BoundedTiffSource<R>,
) -> Result<Option<Vec<u8>>, TiffCompactError> {
    let end = source.file_len();
    scan_jpeg_exif_in_range(source, 0, end)
}

fn scan_raf_exif_from_source<R: Read + Seek>(
    source: &mut BoundedTiffSource<R>,
) -> Result<Option<Vec<u8>>, TiffCompactError> {
    if source.file_len() < 0x5c || source.read_at(0, 16)?.as_slice() != b"FUJIFILMCCD-RAW " {
        return Ok(None);
    }
    let table = source.read_at(0x54, 8)?;
    let jpeg_offset = u64::from(be_u32(&table[0..4]));
    let jpeg_length = u64::from(be_u32(&table[4..8]));
    if jpeg_length < 4 {
        return Ok(None);
    }
    source.check_range(jpeg_offset, jpeg_length)?;
    let jpeg_end = jpeg_offset.checked_add(jpeg_length).ok_or(TiffCompactError::Offset)?;
    scan_jpeg_exif_in_range(source, jpeg_offset, jpeg_end)
}

fn wrap_cr3_child_ifd(mut bytes: Vec<u8>, pointer_tag: u16) -> Option<Vec<u8>> {
    if bytes.len() < 8 {
        return None;
    }
    let endian = match &bytes[..2] {
        b"II" => TiffEndian::Little,
        b"MM" => TiffEndian::Big,
        _ => return None,
    };
    if endian.u16(&bytes[2..4]) != 42 {
        return None;
    }
    let orig_ifd_offset = endian.u32(&bytes[4..8]);
    let orig_ifd_usize = usize::try_from(orig_ifd_offset).ok()?;
    if orig_ifd_offset < 8 || orig_ifd_usize.checked_add(2)? > bytes.len() {
        return None;
    }
    let count = usize::from(endian.u16(&bytes[orig_ifd_usize..orig_ifd_usize + 2]));
    let next_ptr_offset = orig_ifd_usize.checked_add(2)?.checked_add(count.checked_mul(12)?)?;
    if next_ptr_offset.checked_add(4)? > bytes.len() {
        return None;
    }
    // Child IFDs in Exif/GPS contexts must terminate with next_ifd == 0.
    bytes[next_ptr_offset..next_ptr_offset + 4].copy_from_slice(&[0; 4]);

    let new_ifd0_offset = u32::try_from(bytes.len()).ok()?;
    if bytes.len().checked_add(18)? > usize::try_from(MAX_EMBEDDED_METADATA_READ_BYTES).ok()? {
        return None;
    }
    let encode_u16 = |v: u16| match endian {
        TiffEndian::Little => v.to_le_bytes(),
        TiffEndian::Big => v.to_be_bytes(),
    };
    let encode_u32 = |v: u32| match endian {
        TiffEndian::Little => v.to_le_bytes(),
        TiffEndian::Big => v.to_be_bytes(),
    };
    bytes.extend_from_slice(&encode_u16(1));
    bytes.extend_from_slice(&encode_u16(pointer_tag));
    bytes.extend_from_slice(&encode_u16(4)); // LONG
    bytes.extend_from_slice(&encode_u32(1));
    bytes.extend_from_slice(&encode_u32(orig_ifd_offset));
    bytes.extend_from_slice(&encode_u32(0));
    endian.put_u32(&mut bytes[4..8], new_ifd0_offset);
    Some(bytes)
}

fn scan_cr3_exif_from_source<R: Read + Seek>(
    source: &mut BoundedTiffSource<R>,
) -> Result<Vec<Vec<u8>>, TiffCompactError> {
    let file_len = source.file_len();
    let mut position = 0_u64;
    let mut ftyp_ok = false;
    let mut box_count = 0usize;
    let mut payloads = Vec::new();
    let mut preview_jpeg: Option<(u64, u64)> = None;

    while let Some((box_info, next)) = read_iso_box_header(source, position, file_len)? {
        box_count += 1;
        if box_count > MAX_ISO_BOXES {
            return Err(TiffCompactError::Budget);
        }
        if &box_info.kind == b"ftyp" {
            let length =
                usize::try_from(box_info.body_length).map_err(|_| TiffCompactError::Budget)?;
            if length > 64 * 1024 {
                return Err(TiffCompactError::Budget);
            }
            let body = source.read_at(box_info.body_offset, length)?;
            if body.len() >= 8
                && (&body[..4] == b"crx "
                    || body[8..].as_chunks::<4>().0.iter().any(|chunk| chunk == b"crx "))
            {
                ftyp_ok = true;
            }
        } else if &box_info.kind == b"moov" {
            if !ftyp_ok {
                return Ok(Vec::new());
            }
            let moov_end = box_info
                .body_offset
                .checked_add(box_info.body_length)
                .ok_or(TiffCompactError::Offset)?;
            let mut moov_pos = box_info.body_offset;
            while let Some((child, child_next)) = read_iso_box_header(source, moov_pos, moov_end)? {
                box_count += 1;
                if box_count > MAX_ISO_BOXES {
                    return Err(TiffCompactError::Budget);
                }
                if &child.kind == b"uuid" && child.body_length >= 16 {
                    let uuid = source.read_at(child.body_offset, 16)?;
                    if uuid.as_slice() == CANON_CR3_META_UUID {
                        let meta_start =
                            child.body_offset.checked_add(16).ok_or(TiffCompactError::Offset)?;
                        let meta_end = child
                            .body_offset
                            .checked_add(child.body_length)
                            .ok_or(TiffCompactError::Offset)?;
                        let mut meta_pos = meta_start;
                        while let Some((meta_box, meta_next)) =
                            read_iso_box_header(source, meta_pos, meta_end)?
                        {
                            box_count += 1;
                            if box_count > MAX_ISO_BOXES {
                                return Err(TiffCompactError::Budget);
                            }
                            if matches!(&meta_box.kind, b"CMT1" | b"CMT2" | b"CMT4") {
                                let mut raw = Vec::new();
                                append_bounded(
                                    source,
                                    &mut raw,
                                    meta_box.body_offset,
                                    meta_box.body_length,
                                )?;
                                match &meta_box.kind {
                                    b"CMT1" => payloads.push(raw),
                                    b"CMT2" => {
                                        if let Some(wrapped) = wrap_cr3_child_ifd(raw, 0x8769) {
                                            payloads.push(wrapped);
                                        }
                                    }
                                    b"CMT4" => {
                                        if let Some(wrapped) = wrap_cr3_child_ifd(raw, 0x8825) {
                                            payloads.push(wrapped);
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            meta_pos = meta_next;
                        }
                    }
                }
                moov_pos = child_next;
            }
        } else if &box_info.kind == b"uuid" && box_info.body_length >= 16 && payloads.is_empty() {
            let uuid = source.read_at(box_info.body_offset, 16)?;
            if uuid.as_slice() == CANON_CR3_PREVIEW_UUID {
                let prvw_start =
                    box_info.body_offset.checked_add(16).ok_or(TiffCompactError::Offset)?;
                let prvw_end = box_info
                    .body_offset
                    .checked_add(box_info.body_length)
                    .ok_or(TiffCompactError::Offset)?;
                // Canon preview uuid has an 8-byte header before the PRVW box in some versions,
                // or PRVW directly at +16. Scan child boxes starting at +16 or +24.
                let mut prvw_pos = prvw_start;
                if prvw_end.saturating_sub(prvw_pos) >= 8 {
                    let probe = source.read_at(prvw_pos, 8)?;
                    if &probe[4..8] != b"PRVW" && prvw_end.saturating_sub(prvw_pos) >= 16 {
                        let probe2 = source.read_at(prvw_pos + 8, 8)?;
                        if &probe2[4..8] == b"PRVW" {
                            prvw_pos += 8;
                        }
                    }
                }
                if let Ok(Some((prvw_box, _))) = read_iso_box_header(source, prvw_pos, prvw_end) {
                    if &prvw_box.kind == b"PRVW" && prvw_box.body_length > 16 {
                        let jpeg_start =
                            prvw_box.body_offset.checked_add(16).ok_or(TiffCompactError::Offset)?;
                        let jpeg_end = prvw_box
                            .body_offset
                            .checked_add(prvw_box.body_length)
                            .ok_or(TiffCompactError::Offset)?;
                        preview_jpeg = Some((jpeg_start, jpeg_end));
                    }
                }
            }
        }
        position = next;
    }

    if payloads.is_empty() {
        if let Some((jpeg_start, jpeg_end)) = preview_jpeg {
            if let Some(exif) = scan_jpeg_exif_in_range(source, jpeg_start, jpeg_end)? {
                payloads.push(exif);
            }
        }
    }
    Ok(payloads)
}

fn scan_png_exif_from_source<R: Read + Seek>(
    source: &mut BoundedTiffSource<R>,
) -> Result<Option<Vec<u8>>, TiffCompactError> {
    if source.read_at(0, 8)?.as_slice() != b"\x89PNG\r\n\x1a\n" {
        return Ok(None);
    }
    let mut position = 8_u64;
    let mut legacy_chunk: Option<([u8; 4], u64, u64)> = None;
    while position < source.file_len() {
        let chunk_header = source.read_at(position, 8)?;
        let length = u64::from(be_u32(&chunk_header[..4]));
        let chunk_type = &chunk_header[4..8];
        let data_offset = position.checked_add(8).ok_or(TiffCompactError::Offset)?;
        let chunk_end = data_offset
            .checked_add(length)
            .and_then(|value| value.checked_add(4))
            .ok_or(TiffCompactError::Offset)?;
        source.check_range(data_offset, length.checked_add(4).ok_or(TiffCompactError::Offset)?)?;
        if chunk_type == b"eXIf" {
            let mut exif = Vec::new();
            append_bounded(source, &mut exif, data_offset, length)?;
            return Ok(Some(exif));
        }
        if matches!(chunk_type, b"tEXt" | b"zTXt" | b"iTXt") && legacy_chunk.is_none() && length > 0
        {
            let prefix_len =
                usize::try_from(length.min(80)).map_err(|_| TiffCompactError::Budget)?;
            let prefix = source.read_at(data_offset, prefix_len)?;
            if let Ok((keyword, _)) = split_nul(&prefix) {
                if keyword == b"Raw profile type exif" {
                    legacy_chunk = Some((chunk_type.try_into().unwrap(), data_offset, length));
                }
            }
        }
        position = chunk_end;
        if chunk_type == b"IEND" {
            break;
        }
    }
    if let Some((chunk_type, data_offset, length)) = legacy_chunk {
        let mut data = Vec::new();
        append_bounded(source, &mut data, data_offset, length)?;
        let remaining_budget = source.limit.saturating_sub(source.bytes_read);
        let (_, text) = png_text(&data, &chunk_type, remaining_budget)?;
        source.bytes_read = source.bytes_read.saturating_add(text.len() as u64);
        if let Ok(decoded) = decode_png_raw_profile(&text) {
            return Ok(Some(decoded));
        }
    }
    Ok(None)
}

fn scan_webp_exif_from_source<R: Read + Seek>(
    source: &mut BoundedTiffSource<R>,
) -> Result<Option<Vec<u8>>, TiffCompactError> {
    let header = source.read_at(0, 12)?;
    if &header[..4] != b"RIFF" || &header[8..12] != b"WEBP" {
        return Ok(None);
    }
    let riff_size = u64::from(le_u32(&header[4..8]));
    let riff_end = 8_u64.checked_add(riff_size).ok_or(TiffCompactError::Offset)?;
    if riff_end > source.file_len() {
        return Err(TiffCompactError::Offset);
    }
    let mut position = 12_u64;
    while position < riff_end {
        let chunk_header = source.read_at(position, 8)?;
        let length = u64::from(le_u32(&chunk_header[4..8]));
        let data_offset = position.checked_add(8).ok_or(TiffCompactError::Offset)?;
        let data_end = data_offset.checked_add(length).ok_or(TiffCompactError::Offset)?;
        let padded_end = data_end.checked_add(length & 1).ok_or(TiffCompactError::Offset)?;
        if padded_end > riff_end {
            return Err(TiffCompactError::Offset);
        }
        if &chunk_header[..4] == b"EXIF" {
            let mut exif = Vec::new();
            append_bounded(source, &mut exif, data_offset, length)?;
            if exif.starts_with(b"Exif\0\0") {
                exif.drain(..6);
            }
            return Ok(Some(exif));
        }
        position = padded_end;
    }
    Ok(None)
}

#[derive(Clone, Copy)]
struct IsoBox {
    body_offset: u64,
    body_length: u64,
    kind: [u8; 4],
}

fn read_iso_box_header<R: Read + Seek>(
    source: &mut BoundedTiffSource<R>,
    offset: u64,
    limit: u64,
) -> Result<Option<(IsoBox, u64)>, TiffCompactError> {
    if offset >= limit {
        return Ok(None);
    }
    if limit - offset < 8 {
        return Err(TiffCompactError::Invalid("truncated ISO box header"));
    }
    let header = source.read_at(offset, 8)?;
    let short_size = be_u32(&header[..4]);
    let mut header_size = 8_u64;
    let size = match short_size {
        0 => limit.checked_sub(offset).ok_or(TiffCompactError::Offset)?,
        1 => {
            let large = source.read_at(offset + 8, 8)?;
            header_size = 16;
            u64::from_be_bytes(large.try_into().map_err(|_| TiffCompactError::Offset)?)
        }
        value => u64::from(value),
    };
    if size < header_size {
        return Err(TiffCompactError::Invalid("invalid ISO box size"));
    }
    let end = offset.checked_add(size).ok_or(TiffCompactError::Offset)?;
    if end > limit {
        return Err(TiffCompactError::Offset);
    }
    Ok(Some((
        IsoBox {
            body_offset: offset + header_size,
            body_length: size - header_size,
            kind: header[4..8].try_into().unwrap(),
        },
        end,
    )))
}

fn iso_uint(bytes: &[u8], position: &mut usize, width: usize) -> Result<u64, TiffCompactError> {
    if width == 0 {
        return Ok(0);
    }
    let end = position.checked_add(width).ok_or(TiffCompactError::Budget)?;
    let value = bytes.get(*position..end).ok_or(TiffCompactError::Offset)?;
    *position = end;
    match width {
        1 => Ok(u64::from(value[0])),
        2 => Ok(u64::from(be_u16(value))),
        4 => Ok(u64::from(be_u32(value))),
        8 => Ok(u64::from_be_bytes(value.try_into().map_err(|_| TiffCompactError::Offset)?)),
        _ => Err(TiffCompactError::Invalid("unsupported ISO integer width")),
    }
}

#[derive(Clone)]
struct IsoExtent {
    offset: u64,
    length: u64,
}

#[derive(Clone)]
struct IsoLocation {
    construction_method: u8,
    base_offset: u64,
    extents: Vec<IsoExtent>,
}

fn parse_heif_iinf(bytes: &[u8]) -> Result<Option<u32>, TiffCompactError> {
    if bytes.len() < 6 {
        return Err(TiffCompactError::Invalid("truncated HEIF item info"));
    }
    let version = bytes[0];
    let mut position = 4usize;
    let item_count = if version == 0 {
        let value = usize::from(be_u16(&bytes[position..position + 2]));
        position += 2;
        value
    } else {
        if bytes.len() < 8 {
            return Err(TiffCompactError::Invalid("truncated HEIF item info"));
        }
        let value = usize::try_from(be_u32(&bytes[position..position + 4]))
            .map_err(|_| TiffCompactError::Budget)?;
        position += 4;
        value
    };
    for _ in 0..item_count {
        if position + 8 > bytes.len() {
            return Err(TiffCompactError::Offset);
        }
        let size = usize::try_from(be_u32(&bytes[position..position + 4]))
            .map_err(|_| TiffCompactError::Budget)?;
        if size < 8 || position.checked_add(size).ok_or(TiffCompactError::Budget)? > bytes.len() {
            return Err(TiffCompactError::Offset);
        }
        if &bytes[position + 4..position + 8] == b"infe" {
            let body = &bytes[position + 8..position + size];
            if body.len() >= 12 && body[0] == 2 && &body[8..12] == b"Exif" {
                return Ok(Some(u32::from(be_u16(&body[4..6]))));
            }
            if body.len() >= 14 && body[0] == 3 && &body[10..14] == b"Exif" {
                return Ok(Some(be_u32(&body[4..8])));
            }
        }
        position += size;
    }
    Ok(None)
}

fn parse_heif_iloc(bytes: &[u8], wanted_id: u32) -> Result<Option<IsoLocation>, TiffCompactError> {
    if bytes.len() < 8 {
        return Err(TiffCompactError::Invalid("truncated HEIF item locations"));
    }
    let version = bytes[0];
    let mut position = 4usize;
    if bytes.len() < 6 {
        return Err(TiffCompactError::Invalid("truncated HEIF item locations"));
    }
    let tmp = be_u16(&bytes[position..position + 2]);
    position += 2;
    let offset_size = usize::from(tmp >> 12);
    let length_size = usize::from((tmp >> 8) & 0xf);
    let base_offset_size = usize::from((tmp >> 4) & 0xf);
    let index_size = if version == 1 || version == 2 { usize::from(tmp & 0xf) } else { 0 };
    let item_count = match version {
        0 | 1 => {
            usize::from(be_u16(bytes.get(position..position + 2).ok_or(TiffCompactError::Offset)?))
        }
        2 => usize::try_from(be_u32(
            bytes.get(position..position + 4).ok_or(TiffCompactError::Offset)?,
        ))
        .map_err(|_| TiffCompactError::Budget)?,
        _ => return Err(TiffCompactError::Invalid("unsupported HEIF item location version")),
    };
    position += if version == 2 { 4 } else { 2 };
    if item_count > MAX_TIFF_IFD_ENTRIES {
        return Err(TiffCompactError::Budget);
    }
    let mut total_extents = 0usize;
    for _ in 0..item_count {
        let item_id = if version == 2 {
            iso_uint(bytes, &mut position, 4)?
        } else {
            iso_uint(bytes, &mut position, 2)?
        };
        let construction_method = if version == 0 {
            0
        } else {
            let value = iso_uint(bytes, &mut position, 2)?;
            u8::try_from(value & 0xf).map_err(|_| TiffCompactError::Offset)?
        };
        if iso_uint(bytes, &mut position, 2)? != 0 {
            return Err(TiffCompactError::Invalid("external HEIF metadata reference"));
        }
        let base_offset = iso_uint(bytes, &mut position, base_offset_size)?;
        let extent_count = usize::try_from(iso_uint(bytes, &mut position, 2)?)
            .map_err(|_| TiffCompactError::Budget)?;
        total_extents = total_extents.checked_add(extent_count).ok_or(TiffCompactError::Budget)?;
        if total_extents > MAX_TIFF_IFD_ENTRIES {
            return Err(TiffCompactError::Budget);
        }
        let mut extents = Vec::with_capacity(extent_count.min(32));
        for _ in 0..extent_count {
            let _extent_index = iso_uint(bytes, &mut position, index_size)?;
            let offset = iso_uint(bytes, &mut position, offset_size)?;
            let length = iso_uint(bytes, &mut position, length_size)?;
            extents.push(IsoExtent { offset, length });
        }
        if item_id == u64::from(wanted_id) {
            return Ok(Some(IsoLocation { construction_method, base_offset, extents }));
        }
    }
    Ok(None)
}

fn scan_heif_exif_from_source<R: Read + Seek>(
    source: &mut BoundedTiffSource<R>,
) -> Result<Option<Vec<u8>>, TiffCompactError> {
    let file_len = source.file_len();
    let mut position = 0_u64;
    let mut ftyp_ok = false;
    while let Some((box_info, next)) = read_iso_box_header(source, position, file_len)? {
        if &box_info.kind == b"ftyp" {
            let length =
                usize::try_from(box_info.body_length).map_err(|_| TiffCompactError::Budget)?;
            if length > 64 * 1024 {
                return Err(TiffCompactError::Budget);
            }
            let body = source.read_at(box_info.body_offset, length)?;
            if body.len() >= 8
                && (&body[..4] == b"mif1"
                    || &body[..4] == b"msf1"
                    || body[8..]
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .any(|chunk| chunk == b"mif1" || chunk == b"msf1"))
            {
                ftyp_ok = true;
            }
        } else if &box_info.kind == b"meta" {
            if !ftyp_ok || box_info.body_length < 4 {
                return Err(TiffCompactError::Invalid("invalid HEIF metadata box"));
            }
            let children_start =
                box_info.body_offset.checked_add(4).ok_or(TiffCompactError::Offset)?;
            let children_end = box_info
                .body_offset
                .checked_add(box_info.body_length)
                .ok_or(TiffCompactError::Offset)?;
            let mut child = children_start;
            let mut item_id = None;
            let mut location = None;
            let mut idat = None;
            let mut iloc_bytes = None;
            while let Some((child_info, child_next)) =
                read_iso_box_header(source, child, children_end)?
            {
                let length = usize::try_from(child_info.body_length)
                    .map_err(|_| TiffCompactError::Budget)?;
                if &child_info.kind == b"iinf" {
                    if length > usize::try_from(MAX_EMBEDDED_METADATA_READ_BYTES).unwrap() {
                        return Err(TiffCompactError::Budget);
                    }
                    item_id = parse_heif_iinf(&source.read_at(child_info.body_offset, length)?)?;
                } else if &child_info.kind == b"iloc" {
                    if length > usize::try_from(MAX_EMBEDDED_METADATA_READ_BYTES).unwrap() {
                        return Err(TiffCompactError::Budget);
                    }
                    iloc_bytes = Some(source.read_at(child_info.body_offset, length)?);
                } else if &child_info.kind == b"idat" {
                    idat = Some(child_info);
                }
                child = child_next;
            }
            if let (Some(id), Some(iloc)) = (item_id, iloc_bytes.as_deref()) {
                location = parse_heif_iloc(iloc, id)?;
            }
            let Some(location) = location else { return Ok(None) };
            let mut exif = Vec::new();
            for extent in location.extents {
                let (base, max_len) = if location.construction_method == 1 {
                    let idat = idat.ok_or(TiffCompactError::Invalid("missing HEIF item data"))?;
                    (idat.body_offset, idat.body_length)
                } else if location.construction_method == 0 {
                    (0, source.file_len())
                } else {
                    return Err(TiffCompactError::Invalid("unsupported HEIF construction method"));
                };
                let relative = location
                    .base_offset
                    .checked_add(extent.offset)
                    .ok_or(TiffCompactError::Offset)?;
                if relative > max_len || extent.length > max_len - relative {
                    return Err(TiffCompactError::Offset);
                }
                let offset = base.checked_add(relative).ok_or(TiffCompactError::Offset)?;
                append_bounded(source, &mut exif, offset, extent.length)?;
            }
            if exif.len() < 4 {
                return Err(TiffCompactError::Invalid("HEIF ExifDataBlock too small"));
            }
            let offset =
                usize::try_from(be_u32(&exif[..4])).map_err(|_| TiffCompactError::Offset)?;
            if offset > exif.len() - 4 {
                return Err(TiffCompactError::Offset);
            }
            exif.drain(..4 + offset);
            return Ok(Some(exif));
        }
        position = next;
    }
    Ok(None)
}

#[cfg(test)]
fn extract_container_exif(path: &Path) -> Result<Vec<u8>, String> {
    let source = image_resource_policy::ImageSource::open(path, OperationClass::MetadataOnly)
        .map_err(policy_error)?;
    let mut tiff_source = BoundedTiffSource::from_image_source(&source).map_err(|error| {
        if matches!(error, TiffCompactError::Budget) {
            image_resource_policy::record_rejection(OperationClass::MetadataOnly);
        }
        format!("Bounded embedded metadata read failed: {error}")
    })?;
    let header_len = usize::try_from(tiff_source.file_len().min(16)).unwrap_or(16);
    let header = tiff_source.read_at(0, header_len).map_err(|error| {
        if matches!(error, TiffCompactError::Budget) {
            image_resource_policy::record_rejection(OperationClass::MetadataOnly);
        }
        format!("Bounded embedded metadata read failed: {error}")
    })?;
    extract_container_exif_from_source(&mut tiff_source, &header)
}

fn extract_container_exif_from_source<R: Read + Seek>(
    source: &mut BoundedTiffSource<R>,
    header: &[u8],
) -> Result<Vec<u8>, String> {
    let result = if header.starts_with(b"\xff\xd8") {
        scan_jpeg_exif_from_source(source)
    } else if header.starts_with(b"\x89PNG\r\n\x1a\n") {
        scan_png_exif_from_source(source)
    } else if header.starts_with(b"RIFF") && header.len() >= 12 && &header[8..12] == b"WEBP" {
        scan_webp_exif_from_source(source)
    } else if header.starts_with(b"FUJIFILMCCD-RAW ") {
        scan_raf_exif_from_source(source)
    } else {
        scan_heif_exif_from_source(source)
    };
    result
        .map_err(|error| {
            if matches!(error, TiffCompactError::Budget) {
                image_resource_policy::record_rejection(OperationClass::MetadataOnly);
            }
            format!("Bounded embedded metadata read failed: {error}")
        })?
        .ok_or_else(|| "No EXIF data found".to_string())
}

fn empty_exif_data() -> ExifData {
    ExifData {
        make: None,
        model: None,
        software: None,
        date_time: None,
        f_number: None,
        exposure_time: None,
        iso: None,
        focal_length: None,
        raw: HashMap::new(),
    }
}

fn edit_metadata_error(error: TiffCompactError) -> String {
    if matches!(error, TiffCompactError::Budget) {
        image_resource_policy::record_rejection(OperationClass::MetadataOnly);
    }
    format!("Unable to preserve image metadata safely: {error}")
}

fn split_nul(bytes: &[u8]) -> Result<(&[u8], &[u8]), TiffCompactError> {
    let end = bytes
        .iter()
        .position(|byte| *byte == 0)
        .ok_or(TiffCompactError::Invalid("malformed PNG text"))?;
    Ok((&bytes[..end], &bytes[end + 1..]))
}

fn png_text<'a>(
    bytes: &'a [u8],
    kind: &[u8],
    remaining: u64,
) -> Result<(&'a [u8], Vec<u8>), TiffCompactError> {
    let (keyword, mut data) = split_nul(bytes)?;
    if keyword.is_empty() || keyword.len() > 79 {
        return Err(TiffCompactError::Invalid("invalid PNG text keyword"));
    }
    let compressed = if kind == b"zTXt" {
        if data.first() != Some(&0) {
            return Err(TiffCompactError::Invalid("invalid PNG compression"));
        }
        data = &data[1..];
        true
    } else if kind == b"iTXt" {
        if data.len() < 2 || data[0] > 1 || data[1] != 0 {
            return Err(TiffCompactError::Invalid("invalid PNG text compression"));
        }
        let compressed = data[0] == 1;
        data = split_nul(&data[2..])?.1;
        data = split_nul(data)?.1;
        compressed
    } else {
        false
    };
    let mut output = Vec::new();
    if compressed {
        // A fixed scratch chunk and a checked append bound allocation before
        // every growth, unlike decompress_to_vec_zlib's unbounded output.
        let mut decoder = flate2::read::ZlibDecoder::new(data);
        let mut chunk = [0; 4_096];
        loop {
            let read = decoder.read(&mut chunk).map_err(TiffCompactError::Io)?;
            if read == 0 {
                break;
            }
            if (output.len() as u64).saturating_add(read as u64) > remaining {
                return Err(TiffCompactError::Budget);
            }
            output.extend_from_slice(&chunk[..read]);
        }
    } else {
        if data.len() as u64 > remaining {
            return Err(TiffCompactError::Budget);
        }
        output.extend_from_slice(data);
    }
    Ok((keyword, output))
}

fn decode_png_raw_profile(text: &[u8]) -> Result<Vec<u8>, TiffCompactError> {
    let text = std::str::from_utf8(text)
        .map_err(|_| TiffCompactError::Invalid("invalid EXIF profile text"))?;
    let mut lines = text.trim_start().lines();
    if lines.next() != Some("exif") {
        return Err(TiffCompactError::Invalid("invalid EXIF profile name"));
    }
    let declared: usize = lines
        .next()
        .ok_or(TiffCompactError::Invalid("missing EXIF profile length"))?
        .trim()
        .parse()
        .map_err(|_| TiffCompactError::Invalid("invalid EXIF profile length"))?;
    if declared as u64 > MAX_EMBEDDED_METADATA_READ_BYTES {
        return Err(TiffCompactError::Budget);
    }
    let mut output = Vec::new();
    let mut high = None;
    for byte in lines.flat_map(str::bytes).filter(|byte| !byte.is_ascii_whitespace()) {
        let digit = (byte as char)
            .to_digit(16)
            .ok_or(TiffCompactError::Invalid("invalid EXIF profile hex"))?
            as u8;
        if let Some(first) = high.take() {
            if output.len() >= declared {
                return Err(TiffCompactError::Invalid("EXIF profile length mismatch"));
            }
            output.push(first * 16 + digit);
        } else {
            high = Some(digit);
        }
    }
    if high.is_some() || output.len() != declared {
        return Err(TiffCompactError::Invalid("EXIF profile length mismatch"));
    }
    if output.starts_with(b"Exif\0\0") {
        output.drain(..6);
    }
    Ok(output)
}

pub(crate) fn read_edit_exif(
    source: &image_resource_policy::ImageSource,
) -> Result<Option<Vec<u8>>, String> {
    #[cfg(test)]
    let limit = EDIT_METADATA_TEST_LIMIT.with(|limit| limit.get());
    #[cfg(not(test))]
    let limit = MAX_EMBEDDED_METADATA_READ_BYTES;
    read_edit_exif_with_limit(source, limit)
}

#[cfg(test)]
thread_local! {
    static EDIT_METADATA_TEST_LIMIT: std::cell::Cell<u64> = const { std::cell::Cell::new(MAX_EMBEDDED_METADATA_READ_BYTES) };
}

#[cfg(test)]
pub(crate) fn with_edit_metadata_test_limit<T>(limit: u64, run: impl FnOnce() -> T) -> T {
    struct Restore(u64);
    impl Drop for Restore {
        fn drop(&mut self) {
            EDIT_METADATA_TEST_LIMIT.with(|limit| limit.set(self.0));
        }
    }
    let _restore = Restore(EDIT_METADATA_TEST_LIMIT.with(|current| current.replace(limit)));
    run()
}

fn read_edit_exif_with_limit(
    source: &image_resource_policy::ImageSource,
    limit: u64,
) -> Result<Option<Vec<u8>>, String> {
    let mut input = BoundedTiffSource {
        file: source.reader().map_err(policy_error)?,
        file_len: source.encoded_len(),
        bytes_read: 0,
        limit,
    };
    let payload = (|| -> Result<Option<Vec<u8>>, TiffCompactError> {
        let header = input.read_at(0, usize::try_from(input.file_len.min(12)).unwrap())?;
        let mut selected = None;
        if header.starts_with(b"\xff\xd8") {
            let mut pos = 2;
            while pos < input.file_len {
                let mut marker = input.read_at(pos, 2)?;
                if marker[0] != 0xff {
                    return Err(TiffCompactError::Invalid("invalid JPEG marker"));
                }
                while marker[1] == 0xff {
                    pos += 1;
                    marker = input.read_at(pos, 2)?;
                }
                pos += 2;
                if matches!(marker[1], 0xda | 0xd9) {
                    break;
                }
                if marker[1] == 1 || (0xd0..=0xd7).contains(&marker[1]) {
                    continue;
                }
                let length = u64::from(be_u16(&input.read_at(pos, 2)?));
                if length < 2 {
                    return Err(TiffCompactError::Offset);
                }
                input.check_range(pos, length)?;
                if marker[1] == 0xe1 && length >= 8 && input.read_at(pos + 2, 6)? == b"Exif\0\0" {
                    let value = input.read_at(pos + 8, (length - 8) as usize)?;
                    if selected.replace(value).is_some() {
                        return Err(TiffCompactError::Invalid("duplicate EXIF metadata"));
                    }
                }
                pos += length;
            }
        } else if header.starts_with(b"\x89PNG\r\n\x1a\n") {
            let mut pos = 8;
            let mut exif_chunk: Option<Vec<u8>> = None;
            let mut legacy_chunks: Vec<([u8; 4], u64, u64)> = Vec::new();
            while pos < input.file_len {
                let chunk = input.read_at(pos, 8)?;
                let length = u64::from(be_u32(&chunk));
                let kind = &chunk[4..];
                input.check_range(pos + 8, length + 4)?;
                if kind == b"eXIf" {
                    let data = input.read_at(pos + 8, length as usize)?;
                    let checksum = be_u32(&input.read_at(pos + 8 + length, 4)?);
                    if png_crc(kind, &data) != checksum {
                        return Err(TiffCompactError::Invalid("invalid PNG metadata checksum"));
                    }
                    if exif_chunk.replace(data).is_some() {
                        return Err(TiffCompactError::Invalid("duplicate EXIF metadata"));
                    }
                } else if matches!(kind, b"tEXt" | b"zTXt" | b"iTXt") {
                    let prefix_len =
                        usize::try_from(length.min(80)).map_err(|_| TiffCompactError::Budget)?;
                    let prefix = input.read_at(pos + 8, prefix_len)?;
                    let (keyword, _) = split_nul(&prefix)?;
                    if keyword.is_empty() || keyword.len() > 79 {
                        return Err(TiffCompactError::Invalid("invalid PNG text keyword"));
                    }
                    if keyword == b"Raw profile type exif" {
                        legacy_chunks.push((kind.try_into().unwrap(), pos + 8, length));
                    }
                }
                pos += length + 12;
                if kind == b"IEND" {
                    break;
                }
            }
            if exif_chunk.is_some() && !legacy_chunks.is_empty() {
                crate::logging::warn!(
                    "image_metadata",
                    "PNG contains both eXIf and legacy Raw profile type exif chunks; preferring eXIf"
                );
                selected = exif_chunk;
            } else if !legacy_chunks.is_empty() {
                let mut legacy_exif: Option<Vec<u8>> = None;
                for (kind, data_offset, length) in legacy_chunks {
                    let data = input.read_at(
                        data_offset,
                        usize::try_from(length).map_err(|_| TiffCompactError::Budget)?,
                    )?;
                    let checksum = be_u32(&input.read_at(data_offset + length, 4)?);
                    if png_crc(&kind, &data) != checksum {
                        return Err(TiffCompactError::Invalid("invalid PNG metadata checksum"));
                    }
                    let (_, text) =
                        png_text(&data, &kind, limit.saturating_sub(input.bytes_read))?;
                    input.bytes_read += text.len() as u64;
                    let decoded = decode_png_raw_profile(&text)?;
                    if legacy_exif.replace(decoded).is_some() {
                        return Err(TiffCompactError::Invalid("duplicate EXIF metadata"));
                    }
                }
                selected = legacy_exif;
            } else {
                selected = exif_chunk;
            }
        } else if header.len() == 12 && &header[..4] == b"RIFF" && &header[8..] == b"WEBP" {
            let end = 8 + u64::from(le_u32(&header[4..]));
            input.check_range(0, end)?;
            let mut pos = 12;
            while pos < end {
                let chunk = input.read_at(pos, 8)?;
                let length = u64::from(le_u32(&chunk[4..]));
                if pos + 8 + length + (length & 1) > end {
                    return Err(TiffCompactError::Offset);
                }
                if &chunk[..4] == b"EXIF" {
                    let mut value = input.read_at(pos + 8, length as usize)?;
                    if value.starts_with(b"Exif\0\0") {
                        value.drain(..6);
                    }
                    if selected.replace(value).is_some() {
                        return Err(TiffCompactError::Invalid("duplicate EXIF metadata"));
                    }
                }
                pos += 8 + length + (length & 1);
            }
        }
        Ok(selected)
    })()
    .map_err(edit_metadata_error)?;
    payload
        .map(|bytes| {
            with_admitted_tiff(bytes, |mut bytes| {
                // Only root TIFF Orientation tags control pixel orientation. Child
                // contexts have different tag meanings; preserve their bytes verbatim.
                let endian =
                    if bytes.starts_with(b"II") { TiffEndian::Little } else { TiffEndian::Big };
                let mut offset = endian.u32(&bytes[4..]) as usize;
                while offset != 0 {
                    let count = usize::from(endian.u16(&bytes[offset..]));
                    for index in 0..count {
                        let entry = offset + 2 + 12 * index;
                        if endian.u16(&bytes[entry..]) == 0x112 {
                            if endian.u16(&bytes[entry + 2..]) != 3
                                || endian.u32(&bytes[entry + 4..]) != 1
                            {
                                return Err(
                                    "Unable to preserve malformed Orientation metadata".to_string()
                                );
                            }
                            bytes[entry + 8..entry + 10].copy_from_slice(&match endian {
                                TiffEndian::Little => 1u16.to_le_bytes(),
                                TiffEndian::Big => 1u16.to_be_bytes(),
                            });
                        }
                    }
                    offset = endian.u32(&bytes[offset + 2 + 12 * count..]) as usize;
                }
                Ok(bytes)
            })
        })
        .transpose()
}

fn png_crc(kind: &[u8], bytes: &[u8]) -> u32 {
    let mut crc = !0u32;
    for byte in kind.iter().chain(bytes) {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb88320 & (0u32.wrapping_sub(crc & 1)));
        }
    }
    !crc
}

// The destination is an owned, unpublished edit output. PNG/WebP pixels were
// freshly encoded; JPEG may retain markers after a lossless transform. Rewrite
// chunks as opaque bytes, never asking a metadata writer to decompress text.
pub(crate) fn write_edit_exif(output_path: &Path, exif: &[u8]) -> Result<(), String> {
    let owned_output =
        image_resource_policy::ImageSource::open(output_path, OperationClass::Overwrite)
            .map_err(policy_error)?;
    let rewrite =
        match crate::atomic_file::build_unique_sibling_path(output_path, "lightframe-metadata") {
            Ok(path) => path,
            Err(error) => {
                let _ = owned_output.discard_owned();
                return Err(error);
            }
        };
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.access_mode(0xc001_0000).share_mode(1); // READ | WRITE | DELETE, share READ only
    }
    let mut output = match options.open(&rewrite) {
        Ok(file) => file,
        Err(_) => {
            let _ = owned_output.discard_owned();
            return Err("Unable to create owned metadata output".to_string());
        }
    };
    let result = (|| -> Result<(), String> {
        let length = owned_output.encoded_len();
        let mut input = owned_output.reader().map_err(policy_error)?;
        rewrite_edit_container(&mut input, length, &mut output, exif)
            .map_err(|error| format!("Unable to preserve image metadata: {error}"))?;
        output.sync_all().map_err(|_| "Unable to flush metadata output")?;
        drop(input);
        Ok(())
    })();
    if let Err(error) = result {
        let _ = image_resource_policy::ImageSource::discard_opened(&output, &rewrite);
        let _ = owned_output.discard_owned();
        return Err(error);
    }
    // Retain the output's lease through guarded replacement as well: an owned
    // temporary pathname alone is not authority to overwrite a later collision.
    #[cfg(windows)]
    let published = owned_output.replace_opened(&output, output_path);
    #[cfg(not(windows))]
    let published = owned_output.replace(&rewrite, output_path);
    if let Err(error) = published {
        let _ = image_resource_policy::ImageSource::discard_opened(&output, &rewrite);
        return Err(format!("Unable to finalize owned metadata output: {error}"));
    }
    Ok(())
}

fn rewrite_edit_container(
    input: &mut (impl Read + Seek),
    length: u64,
    output: &mut (impl Write + Seek),
    exif: &[u8],
) -> std::io::Result<()> {
    fn invalid() -> std::io::Error {
        std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid edit container")
    }
    fn at<const N: usize>(input: &mut (impl Read + Seek), offset: u64) -> std::io::Result<[u8; N]> {
        input.seek(SeekFrom::Start(offset))?;
        let mut bytes = [0; N];
        input.read_exact(&mut bytes)?;
        Ok(bytes)
    }
    fn copy(
        input: &mut (impl Read + Seek),
        output: &mut impl Write,
        offset: u64,
        count: u64,
        length: u64,
    ) -> std::io::Result<()> {
        if offset.checked_add(count).is_none_or(|end| end > length) {
            return Err(invalid());
        }
        input.seek(SeekFrom::Start(offset))?;
        if std::io::copy(&mut input.take(count), output)? != count {
            return Err(invalid());
        }
        Ok(())
    }
    let header = at::<2>(input, 0)?;
    if header == [0xff, 0xd8] {
        let segment_len =
            u16::try_from(exif.len().checked_add(8).ok_or_else(invalid)?).map_err(|_| invalid())?;
        let write_exif_app1 = |output: &mut dyn Write| -> std::io::Result<()> {
            output.write_all(&[0xff, 0xe1])?;
            output.write_all(&segment_len.to_be_bytes())?;
            output.write_all(b"Exif\0\0")?;
            output.write_all(exif)
        };
        output.write_all(&[0xff, 0xd8])?;
        let mut exif_written = false;
        let mut pos = 2;
        while pos < length {
            let start = pos;
            let mut marker = at::<2>(input, pos)?;
            if marker[0] != 0xff {
                return Err(invalid());
            }
            while marker[1] == 0xff {
                pos += 1;
                marker = at::<2>(input, pos)?;
            }
            pos += 2;
            if matches!(marker[1], 0xda | 0xd9) {
                if !exif_written {
                    write_exif_app1(output)?;
                }
                return copy(input, output, start, length - start, length);
            }
            if marker[1] == 1 || (0xd0..=0xd7).contains(&marker[1]) {
                if !exif_written {
                    write_exif_app1(output)?;
                    exif_written = true;
                }
                copy(input, output, start, pos - start, length)?;
                continue;
            }
            let size = u64::from(u16::from_be_bytes(at::<2>(input, pos)?));
            if size < 2 || pos + size > length {
                return Err(invalid());
            }
            if !exif_written && start == 2 && marker[1] == 0xe0 {
                copy(input, output, start, pos + size - start, length)?;
                write_exif_app1(output)?;
                exif_written = true;
                pos += size;
                continue;
            }
            if !exif_written {
                write_exif_app1(output)?;
                exif_written = true;
            }
            let old_exif =
                marker[1] == 0xe1 && size >= 8 && at::<6>(input, pos + 2)? == *b"Exif\0\0";
            if !old_exif {
                copy(input, output, start, pos + size - start, length)?;
            }
            pos += size;
        }
        return Err(invalid());
    }
    if at::<8>(input, 0)? == *b"\x89PNG\r\n\x1a\n" {
        output.write_all(b"\x89PNG\r\n\x1a\n")?;
        let mut pos = 8;
        let mut inserted = false;
        while pos < length {
            let chunk = at::<8>(input, pos)?;
            let size = u64::from(be_u32(&chunk));
            if pos + size + 12 > length {
                return Err(invalid());
            }
            if &chunk[4..] != b"eXIf" {
                copy(input, output, pos, size + 12, length)?;
            }
            if &chunk[4..] == b"IHDR" && !inserted {
                output.write_all(&(exif.len() as u32).to_be_bytes())?;
                output.write_all(b"eXIf")?;
                output.write_all(exif)?;
                output.write_all(&png_crc(b"eXIf", exif).to_be_bytes())?;
                inserted = true;
            }
            pos += size + 12;
            if &chunk[4..] == b"IEND" {
                return if inserted { Ok(()) } else { Err(invalid()) };
            }
        }
        return Err(invalid());
    }
    let header = at::<12>(input, 0)?;
    if &header[..4] != b"RIFF" || &header[8..] != b"WEBP" {
        return Err(invalid());
    }
    let end = 8 + u64::from(le_u32(&header[4..]));
    if end > length {
        return Err(invalid());
    }
    let first = at::<8>(input, 12)?;
    output.write_all(b"RIFF\0\0\0\0WEBP")?;
    if &first[..4] != b"VP8X" {
        // Fresh image::WebPEncoder output is VP8L. Also support simple lossy
        // VP8, without loading either encoded pixel payload into memory.
        let (width, height, alpha) = if &first[..4] == b"VP8L" {
            let data = at::<5>(input, 20)?;
            if data[0] != 0x2f {
                return Err(invalid());
            }
            let bits = le_u32(&data[1..]);
            ((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1, (bits >> 28) & 1 != 0)
        } else if &first[..4] == b"VP8 " {
            let data = at::<10>(input, 20)?;
            if data[3..6] != [0x9d, 0x01, 0x2a] {
                return Err(invalid());
            }
            (
                u32::from(u16::from_le_bytes([data[6], data[7]]) & 0x3fff),
                u32::from(u16::from_le_bytes([data[8], data[9]]) & 0x3fff),
                false,
            )
        } else {
            return Err(invalid());
        };
        if width == 0 || height == 0 {
            return Err(invalid());
        }
        output.write_all(b"VP8X\x0a\0\0\0")?;
        output.write_all(&[0x08 | if alpha { 0x10 } else { 0 }, 0, 0, 0])?;
        output.write_all(&(width - 1).to_le_bytes()[..3])?;
        output.write_all(&(height - 1).to_le_bytes()[..3])?;
    }
    let mut pos = 12;
    while pos < end {
        let chunk = at::<8>(input, pos)?;
        let size = u64::from(le_u32(&chunk[4..]));
        let total = 8 + size + (size & 1);
        if pos + total > end {
            return Err(invalid());
        }
        if &chunk[..4] == b"VP8X" {
            if size != 10 {
                return Err(invalid());
            }
            let mut data = at::<10>(input, pos + 8)?;
            data[0] |= 0x08;
            output.write_all(&chunk)?;
            output.write_all(&data)?;
        } else if &chunk[..4] != b"EXIF" {
            copy(input, output, pos, total, end)?;
        }
        pos += total;
    }
    output.write_all(b"EXIF")?;
    output.write_all(&(exif.len() as u32).to_le_bytes())?;
    output.write_all(exif)?;
    if exif.len() & 1 != 0 {
        output.write_all(&[0])?;
    }
    let riff_size = u32::try_from(output.stream_position()?.checked_sub(8).ok_or_else(invalid)?)
        .map_err(|_| invalid())?;
    output.seek(SeekFrom::Start(4))?;
    output.write_all(&riff_size.to_le_bytes())?;
    Ok(())
}

fn bounded_metadata_display(value: impl std::fmt::Display, limit: u64) -> Result<String, String> {
    use std::fmt::Write;
    struct Output {
        value: String,
        limit: u64,
    }
    impl Write for Output {
        fn write_str(&mut self, value: &str) -> std::fmt::Result {
            if (self.value.len() as u64).saturating_add(value.len() as u64) > self.limit {
                return Err(std::fmt::Error);
            }
            self.value.push_str(value);
            Ok(())
        }
    }
    let mut output = Output { value: String::new(), limit };
    write!(&mut output, "{value}").map_err(|_| {
        policy_error(image_resource_policy::ResourcePolicyError::MetadataBytesExceedLimit {
            bytes: limit.saturating_add(1),
            max: limit,
        })
    })?;
    Ok(output.value)
}

fn is_printable_user_comment(text: &str) -> bool {
    text.chars().all(|ch| !ch.is_control() || matches!(ch, '\n' | '\r' | '\t'))
}

fn decode_exif_user_comment(bytes: &[u8], little_endian: bool) -> Option<String> {
    if bytes.len() < 8 {
        return None;
    }
    let (prefix, payload) = bytes.split_at(8);
    match prefix {
        b"ASCII\0\0\0" | b"\0\0\0\0\0\0\0\0" => {
            let trimmed = match payload.iter().rposition(|byte| *byte != 0) {
                Some(last) => &payload[..=last],
                None => &[],
            };
            let text = std::str::from_utf8(trimmed).ok()?;
            is_printable_user_comment(text).then(|| text.to_string())
        }
        b"UNICODE\0" => {
            if payload.len() % 2 != 0 {
                return None;
            }
            let (use_little_endian, utf16_bytes) = if payload.starts_with(&[0xFF, 0xFE]) {
                (true, &payload[2..])
            } else if payload.starts_with(&[0xFE, 0xFF]) {
                (false, &payload[2..])
            } else {
                (little_endian, payload)
            };
            let mut code_units: Vec<u16> = utf16_bytes
                .as_chunks::<2>()
                .0
                .iter()
                .map(|pair| {
                    if use_little_endian {
                        u16::from_le_bytes(*pair)
                    } else {
                        u16::from_be_bytes(*pair)
                    }
                })
                .collect();
            while code_units.last() == Some(&0) {
                code_units.pop();
            }
            let text = String::from_utf16(&code_units).ok()?;
            is_printable_user_comment(&text).then_some(text)
        }
        _ => None,
    }
}

pub(crate) fn read_jpeg_exif_user_comment(path: &Path, max_bytes: usize) -> Option<String> {
    let source = image_resource_policy::ImageSource::open(path, OperationClass::MetadataOnly)
        .map_err(policy_error)
        .ok()?;
    let mut tiff_source = BoundedTiffSource::from_image_source(&source).ok()?;
    let bytes = match scan_jpeg_exif_from_source(&mut tiff_source) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return None,
        Err(error) => {
            if matches!(error, TiffCompactError::Budget) {
                image_resource_policy::record_rejection(OperationClass::MetadataOnly);
            }
            return None;
        }
    };
    let exifreader = exif::Reader::new();
    let exif = with_admitted_tiff(bytes, |bytes| {
        exifreader.read_raw(bytes).map_err(|_| "No EXIF data found".to_string())
    })
    .ok()?;
    for field in exif.fields() {
        if field.tag == exif::Tag::UserComment {
            if let exif::Value::Undefined(ref bytes, _) = field.value {
                let decoded = decode_exif_user_comment(bytes, exif.little_endian())?;
                if decoded.len() > max_bytes {
                    image_resource_policy::record_rejection(OperationClass::MetadataOnly);
                    return None;
                }
                image_resource_policy::validate_metadata_bytes(
                    decoded.len() as u64,
                    &image_resource_policy::PolicyLimits::for_operation(
                        OperationClass::MetadataOnly,
                    ),
                )
                .map_err(policy_error)
                .ok()?;
                return Some(decoded);
            }
        }
    }
    None
}

fn is_tiff_based_header(header: &[u8]) -> bool {
    header.starts_with(b"II*\0")
        || header.starts_with(b"MM\0*")
        || header.starts_with(b"IIRO")
        || header.starts_with(b"IIRS")
        || header.starts_with(b"II\x55\0")
}

fn is_cr3_header(header: &[u8]) -> bool {
    if header.len() < 12 || &header[4..8] != b"ftyp" {
        return false;
    }
    let box_len = usize::try_from(be_u32(&header[0..4])).unwrap_or(0).min(header.len());
    if box_len < 12 {
        return false;
    }
    if &header[8..12] == b"crx " {
        return true;
    }
    box_len >= 16 && header[16..box_len].as_chunks::<4>().0.iter().any(|brand| brand == b"crx ")
}

#[cfg(test)]
fn read_embedded_exif_metadata(path: &Path) -> Result<ExifData, String> {
    let source = image_resource_policy::ImageSource::open(path, OperationClass::MetadataOnly)
        .map_err(policy_error)?;
    read_embedded_exif_metadata_from_source(&source)
}

fn read_embedded_exif_metadata_from_source(
    source: &image_resource_policy::ImageSource,
) -> Result<ExifData, String> {
    let mut tiff_source = BoundedTiffSource::from_image_source(source).map_err(|error| {
        if matches!(error, TiffCompactError::Budget) {
            image_resource_policy::record_rejection(OperationClass::MetadataOnly);
        }
        format!("Bounded embedded metadata read failed: {error}")
    })?;
    let header_len = usize::try_from(tiff_source.file_len().min(64)).unwrap_or(64);
    let header = tiff_source.read_at(0, header_len).map_err(|error| {
        if matches!(error, TiffCompactError::Budget) {
            image_resource_policy::record_rejection(OperationClass::MetadataOnly);
        }
        format!("Bounded embedded metadata read failed: {error}")
    })?;
    let payloads = if is_tiff_based_header(&header) {
        compact_tiff_payloads_from_source(tiff_source, &header)?
    } else if is_cr3_header(&header) {
        let cr3_payloads = scan_cr3_exif_from_source(&mut tiff_source).map_err(|error| {
            if matches!(error, TiffCompactError::Budget) {
                image_resource_policy::record_rejection(OperationClass::MetadataOnly);
            }
            format!("Bounded embedded metadata read failed: {error}")
        })?;
        if cr3_payloads.is_empty() {
            return Err("No EXIF data found".to_string());
        }
        cr3_payloads
    } else {
        vec![extract_container_exif_from_source(&mut tiff_source, &header)?]
    };
    let exifreader = exif::Reader::new();
    let mut data = empty_exif_data();
    let mut expanded_bytes = 0u64;
    let mut date_time_priority: u8 = 0;
    let mut parsed_any = false;
    let mut first_error: Option<String> = None;

    for bytes in payloads {
        let exif = match with_admitted_tiff(bytes, |bytes| {
            exifreader.read_raw(bytes).map_err(|_| "No EXIF data found".to_string())
        }) {
            Ok(exif) => {
                parsed_any = true;
                exif
            }
            Err(error) => {
                if error.contains("safe read budget") || error.contains("safe limit") {
                    return Err(error);
                }
                first_error.get_or_insert(error);
                continue;
            }
        };

        for field in exif.fields() {
            let tag = format!("{}", field.tag);
            let remaining = MAX_EMBEDDED_METADATA_READ_BYTES
                .saturating_sub(expanded_bytes)
                .saturating_sub(tag.len() as u64);
            let value = match (field.tag, &field.value) {
                (exif::Tag::UserComment, exif::Value::Undefined(ref bytes, _)) => {
                    match decode_exif_user_comment(bytes, exif.little_endian()) {
                        Some(decoded) => bounded_metadata_display(decoded, remaining)?,
                        None => bounded_metadata_display(
                            field.display_value().with_unit(&exif),
                            remaining,
                        )?,
                    }
                }
                _ => bounded_metadata_display(field.display_value().with_unit(&exif), remaining)?,
            };
            expanded_bytes =
                expanded_bytes.saturating_add(value.len() as u64).saturating_add(tag.len() as u64);
            image_resource_policy::validate_metadata_bytes(
                expanded_bytes,
                &image_resource_policy::PolicyLimits::for_operation(OperationClass::MetadataOnly),
            )
            .map_err(policy_error)?;
            data.raw.insert(tag, value.clone());
            match field.tag {
                exif::Tag::Make => data.make = Some(value.trim_matches('"').to_string()),
                exif::Tag::Model => data.model = Some(value.trim_matches('"').to_string()),
                exif::Tag::Software => data.software = Some(value.trim_matches('"').to_string()),
                exif::Tag::DateTimeOriginal => {
                    if date_time_priority < 3 {
                        data.date_time = Some(value);
                        date_time_priority = 3;
                    }
                }
                exif::Tag::DateTimeDigitized => {
                    if date_time_priority < 2 {
                        data.date_time = Some(value);
                        date_time_priority = 2;
                    }
                }
                exif::Tag::DateTime => {
                    if date_time_priority < 1 {
                        data.date_time = Some(value);
                        date_time_priority = 1;
                    }
                }
                exif::Tag::FNumber => {
                    if let exif::Value::Rational(ref values) = field.value {
                        if let Some(value) = values.first() {
                            data.f_number = Some(value.to_f64());
                        }
                    }
                }
                exif::Tag::ExposureTime => data.exposure_time = Some(value),
                exif::Tag::PhotographicSensitivity | exif::Tag::ISOSpeed => {
                    if let Some(iso) = field.value.get_uint(0) {
                        data.iso = Some(iso);
                    }
                }
                exif::Tag::FocalLength => data.focal_length = Some(value),
                _ => {}
            }
        }
    }

    if !parsed_any {
        return Err(first_error.unwrap_or_else(|| "No EXIF data found".to_string()));
    }

    Ok(data)
}

pub fn get_exif_metadata_blocking(file_path: String) -> Result<ExifData, String> {
    let path = Path::new(&file_path);
    let source = image_resource_policy::ImageSource::open(path, OperationClass::MetadataOnly)
        .map_err(policy_error)?;
    let embedded = read_embedded_exif_metadata_from_source(&source);
    let sidecar = read_xmp_sidecar_metadata(path);

    match (embedded, sidecar) {
        (Ok(mut data), Ok(Some(sidecar_data))) => {
            merge_sidecar_metadata(&mut data, sidecar_data);
            Ok(data)
        }
        (Ok(data), Ok(None)) | (Ok(data), Err(_)) => Ok(data),
        (Err(_), Ok(Some(sidecar_data))) => Ok(sidecar_data),
        (Err(embedded_error), Ok(None)) => Err(embedded_error),
        (Err(_), Err(sidecar_error)) => Err(sidecar_error),
    }
}

fn read_xmp_sidecar_metadata(image_path: &Path) -> Result<Option<ExifData>, String> {
    let Some(sidecar_path) = crate::xmp_sidecar::resolve_existing_sidecar_for_read(image_path)?
    else {
        return Ok(None);
    };
    let sidecar_metadata = fs::metadata(&sidecar_path)
        .map_err(|error| format!("Failed to read XMP sidecar metadata: {error}"))?;
    image_resource_policy::validate_metadata_bytes(
        sidecar_metadata.len(),
        &image_resource_policy::PolicyLimits::for_operation(OperationClass::MetadataOnly),
    )
    .map_err(policy_error)?;
    if sidecar_metadata.len() > MAX_XMP_SIDECAR_BYTES {
        return Err("XMP sidecar is too large to read safely".to_string());
    }

    let xmp = read_bounded_text(&sidecar_path, MAX_XMP_SIDECAR_BYTES)?;
    let mut data = empty_exif_data();
    if let Some(file_name) = sidecar_path.file_name().and_then(|value| value.to_str()) {
        data.raw.insert("XMP Sidecar".to_string(), file_name.to_string());
    }

    apply_xmp_text_field(&xmp, "tiff:Make", "XMP Make", &mut data.raw, &mut data.make);
    apply_xmp_text_field(&xmp, "tiff:Model", "XMP Model", &mut data.raw, &mut data.model);
    apply_xmp_text_field(
        &xmp,
        "xmp:CreatorTool",
        "XMP Creator Tool",
        &mut data.raw,
        &mut data.software,
    );
    apply_xmp_text_field(
        &xmp,
        "xmp:CreateDate",
        "XMP Create Date",
        &mut data.raw,
        &mut data.date_time,
    );
    if data.date_time.is_none() {
        apply_xmp_text_field(
            &xmp,
            "photoshop:DateCreated",
            "XMP Date Created",
            &mut data.raw,
            &mut data.date_time,
        );
    }

    if let Some(value) = extract_xmp_value(&xmp, "exif:FNumber") {
        data.raw.insert("XMP FNumber".to_string(), value.clone());
        data.f_number = parse_xmp_f64(&value);
    }
    if let Some(value) = extract_xmp_value(&xmp, "exif:ExposureTime") {
        data.raw.insert("XMP ExposureTime".to_string(), value.clone());
        data.exposure_time = Some(value);
    }
    if let Some(value) = extract_xmp_value(&xmp, "exif:ISOSpeedRatings")
        .or_else(|| extract_xmp_value(&xmp, "exif:PhotographicSensitivity"))
    {
        data.raw.insert("XMP ISO".to_string(), value.clone());
        data.iso = parse_xmp_u32(&value);
    }
    if let Some(value) = extract_xmp_value(&xmp, "exif:FocalLength") {
        data.raw.insert("XMP FocalLength".to_string(), value.clone());
        data.focal_length = Some(value);
    }

    Ok(Some(data))
}

fn merge_sidecar_metadata(data: &mut ExifData, sidecar_data: ExifData) {
    if data.make.is_none() {
        data.make = sidecar_data.make;
    }
    if data.model.is_none() {
        data.model = sidecar_data.model;
    }
    if data.software.is_none() {
        data.software = sidecar_data.software;
    }
    if data.date_time.is_none() {
        data.date_time = sidecar_data.date_time;
    }
    if data.f_number.is_none() {
        data.f_number = sidecar_data.f_number;
    }
    if data.exposure_time.is_none() {
        data.exposure_time = sidecar_data.exposure_time;
    }
    if data.iso.is_none() {
        data.iso = sidecar_data.iso;
    }
    if data.focal_length.is_none() {
        data.focal_length = sidecar_data.focal_length;
    }
    for (key, value) in sidecar_data.raw {
        data.raw.entry(key).or_insert(value);
    }
}

fn apply_xmp_text_field(
    xmp: &str,
    tag: &str,
    raw_label: &str,
    raw: &mut HashMap<String, String>,
    target: &mut Option<String>,
) {
    if let Some(value) = extract_xmp_value(xmp, tag) {
        raw.insert(raw_label.to_string(), value.clone());
        if target.is_none() {
            *target = Some(value);
        }
    }
}

fn extract_xmp_value(xmp: &str, tag: &str) -> Option<String> {
    extract_xmp_attribute_value(xmp, tag)
        .or_else(|| extract_xmp_element_value(xmp, tag))
        .map(|value| clean_xmp_value(&value))
        .filter(|value| !value.is_empty())
}

fn extract_xmp_attribute_value(xmp: &str, tag: &str) -> Option<String> {
    extract_xmp_attribute_value_with_quote(xmp, tag, '"')
        .or_else(|| extract_xmp_attribute_value_with_quote(xmp, tag, '\''))
}

fn extract_xmp_attribute_value_with_quote(xmp: &str, tag: &str, quote: char) -> Option<String> {
    let start_pattern = format!("{tag}={quote}");
    let value_start = xmp.find(&start_pattern)? + start_pattern.len();
    let value_end = xmp[value_start..].find(quote)? + value_start;
    Some(xmp[value_start..value_end].to_string())
}

fn extract_xmp_element_value(xmp: &str, tag: &str) -> Option<String> {
    let open_start = xmp.find(&format!("<{tag}"))?;
    let content_start = xmp[open_start..].find('>')? + open_start + 1;
    let close_start = xmp[content_start..].find(&format!("</{tag}>"))? + content_start;
    Some(strip_xml_tags(&xmp[content_start..close_start]))
}

fn strip_xml_tags(value: &str) -> String {
    let mut output = String::new();
    let mut inside_tag = false;
    for character in value.chars() {
        match character {
            '<' => inside_tag = true,
            '>' => inside_tag = false,
            _ if !inside_tag => output.push(character),
            _ => {}
        }
    }
    output
}

fn clean_xmp_value(value: &str) -> String {
    value
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn parse_xmp_f64(value: &str) -> Option<f64> {
    if let Some((numerator, denominator)) = value.split_once('/') {
        let numerator = numerator.trim().parse::<f64>().ok()?;
        let denominator = denominator.trim().parse::<f64>().ok()?;
        if denominator == 0.0 {
            return None;
        }
        return Some(numerator / denominator);
    }
    value.trim().parse::<f64>().ok()
}

fn parse_xmp_u32(value: &str) -> Option<u32> {
    let digits: String =
        value.trim().chars().take_while(|character| character.is_ascii_digit()).collect();
    digits.parse::<u32>().ok()
}

#[cfg(test)]
pub(crate) mod tests {
    pub(crate) fn edit_exif_fixture() -> Vec<u8> {
        let mut bytes = b"II*\0\x08\0\0\0".to_vec();
        push_u16(&mut bytes, 2, false);
        push_u16(&mut bytes, 0x10f, false);
        push_u16(&mut bytes, 2, false);
        push_u32(&mut bytes, 4, false);
        bytes.extend_from_slice(b"CAM\0");
        push_u16(&mut bytes, 0x112, false);
        push_u16(&mut bytes, 3, false);
        push_u32(&mut bytes, 1, false);
        push_u32(&mut bytes, 6, false);
        push_u32(&mut bytes, 0, false);
        bytes
    }

    pub(crate) fn insert_png_text(path: &Path, kind: &[u8], data: &[u8]) {
        let bytes = fs::read(path).unwrap();
        let mut chunk = (data.len() as u32).to_be_bytes().to_vec();
        chunk.extend_from_slice(kind);
        chunk.extend_from_slice(data);
        chunk.extend_from_slice(&png_crc(kind, data).to_be_bytes());
        let mut updated = bytes[..33].to_vec(); // after the encoder's IHDR
        updated.extend_from_slice(&chunk);
        updated.extend_from_slice(&bytes[33..]);
        fs::write(path, updated).unwrap();
    }

    pub(crate) fn compressed_png_text(text: &[u8], keyword: &[u8]) -> Vec<u8> {
        let mut encoder =
            flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(text).unwrap();
        let mut chunk = keyword.to_vec();
        chunk.extend_from_slice(&[0, 0]);
        chunk.extend_from_slice(&encoder.finish().unwrap());
        chunk
    }

    #[test]
    fn edit_metadata_preserves_camera_and_normalizes_orientation_in_all_outputs() {
        let dir = tempdir().unwrap();
        for extension in ["jpg", "png", "webp"] {
            let source_path = dir.path().join(format!("source.{extension}"));
            let output_path = dir.path().join(format!("output.{extension}"));
            image::RgbImage::new(16, 12).save(&source_path).unwrap();
            image::RgbImage::new(8, 6).save(&output_path).unwrap();
            write_edit_exif(&source_path, &edit_exif_fixture()).unwrap();
            let source =
                image_resource_policy::ImageSource::open(&source_path, OperationClass::Overwrite)
                    .unwrap();
            let metadata = read_edit_exif(&source).unwrap().unwrap();
            write_edit_exif(&output_path, &metadata).unwrap();
            let mut file = std::io::BufReader::new(fs::File::open(&output_path).unwrap());
            let parsed = exif::Reader::new().read_from_container(&mut file).unwrap();
            assert_eq!(
                parsed
                    .get_field(exif::Tag::Orientation, exif::In::PRIMARY)
                    .unwrap()
                    .value
                    .get_uint(0),
                Some(1)
            );
            assert_eq!(
                parsed
                    .get_field(exif::Tag::Make, exif::In::PRIMARY)
                    .unwrap()
                    .display_value()
                    .to_string(),
                "\"CAM\""
            );
            assert_eq!(image::open(&output_path).unwrap().dimensions(), (8, 6));
        }
    }

    #[test]
    fn compressed_png_profile_is_preserved_with_bounded_inflation() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("profile.png");
        image::RgbImage::new(2, 2).save(&path).unwrap();
        let mut raw = b"Exif\0\0".to_vec();
        raw.extend(edit_exif_fixture());
        let hex: String = raw.iter().map(|byte| format!("{byte:02x}")).collect();
        let profile = format!("\nexif\n{}\n{hex}\n", raw.len());
        insert_png_text(
            &path,
            b"zTXt",
            &compressed_png_text(profile.as_bytes(), b"Raw profile type exif"),
        );
        let source =
            image_resource_policy::ImageSource::open(&path, OperationClass::Overwrite).unwrap();
        let metadata = read_edit_exif(&source).unwrap().unwrap();
        let parsed = exif::Reader::new().read_raw(metadata).unwrap();
        assert_eq!(
            parsed.get_field(exif::Tag::Orientation, exif::In::PRIMARY).unwrap().value.get_uint(0),
            Some(1)
        );
        assert!(read_edit_exif_with_limit(&source, 128).unwrap_err().contains("safe read budget"));
    }

    #[test]
    fn malformed_png_metadata_is_a_controlled_error() {
        for data in [b"missing nul".as_slice(), b"Raw profile type exif\0\0not zlib".as_slice()] {
            let dir = tempdir().unwrap();
            let path = dir.path().join("malformed.png");
            image::RgbImage::new(2, 2).save(&path).unwrap();
            insert_png_text(&path, b"zTXt", data);
            let source =
                image_resource_policy::ImageSource::open(&path, OperationClass::Overwrite).unwrap();
            assert!(read_edit_exif(&source)
                .unwrap_err()
                .contains("preserve image metadata safely"));
        }
    }

    #[cfg(windows)]
    #[test]
    fn metadata_publication_collision_preserves_concurrent_file_and_recovery() {
        use image_resource_policy::PublicationStage;
        let dir = tempdir().unwrap();
        let path = dir.path().join("owned-output.png");
        image::RgbImage::new(2, 2).save(&path).unwrap();
        let original = fs::read(&path).unwrap();
        let recovery = std::rc::Rc::new(std::cell::RefCell::new(None));
        let recorded = recovery.clone();
        image_resource_policy::set_publication_hook(move |stage, destination, backup| {
            if stage == PublicationStage::OriginalMoved {
                fs::write(destination, b"concurrent file").unwrap();
                *recorded.borrow_mut() = Some(backup.to_path_buf());
            }
            false
        });
        let result = write_edit_exif(&path, &edit_exif_fixture());
        image_resource_policy::clear_publication_hook();
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"concurrent file");
        assert_eq!(fs::read(recovery.borrow().as_ref().unwrap()).unwrap(), original);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn failed_metadata_writer_discards_only_owned_outputs() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("owned-output.png");
        let unrelated = dir.path().join("unrelated.png");
        fs::write(&path, b"not an image").unwrap();
        fs::write(&unrelated, b"keep").unwrap();
        assert!(write_edit_exif(&path, &edit_exif_fixture()).is_err());
        assert_eq!(fs::read(&unrelated).unwrap(), b"keep");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn metadata_display_stops_at_budget_before_consuming_more_output() {
        struct Chunks<'a>(&'a std::cell::Cell<usize>);
        impl std::fmt::Display for Chunks<'_> {
            fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                for _ in 0..100 {
                    self.0.set(self.0.get() + 1);
                    formatter.write_str("abcd")?;
                }
                Ok(())
            }
        }
        let writes = std::cell::Cell::new(0);
        let rejections = image_resource_policy::rejection_count();
        assert!(bounded_metadata_display(Chunks(&writes), 8).unwrap_err().contains("safe limit"));
        assert!(image_resource_policy::rejection_count() > rejections);
        assert_eq!(writes.get(), 3);
        assert_eq!(bounded_metadata_display("camera", 6).unwrap(), "camera");
    }

    fn shared_ifd_fixture(count: u16, big_endian: bool) -> Vec<u8> {
        let mut bytes = if big_endian { b"MM".to_vec() } else { b"II".to_vec() };
        push_u16(&mut bytes, 42, big_endian);
        push_u32(&mut bytes, 8, big_endian);
        let block = 6 + 12 * u32::from(count);
        for level in 0..3 {
            push_u16(&mut bytes, count, big_endian);
            for _ in 0..count {
                push_u16(&mut bytes, [0x8769, 0xa005, 0x100][level], big_endian);
                push_u16(&mut bytes, if level == 2 { 3 } else { 4 }, big_endian);
                push_u32(&mut bytes, 1, big_endian);
                push_u32(
                    &mut bytes,
                    if level == 2 { 0 } else { 8 + block * (level as u32 + 1) },
                    big_endian,
                );
            }
            push_u32(&mut bytes, 0, big_endian);
        }
        bytes
    }

    #[test]
    fn expanded_shared_ifds_are_rejected_before_parser_for_tiff_and_embedded_exif() {
        let dir = tempdir().unwrap();
        for big_endian in [false, true] {
            let bytes = shared_ifd_fixture(32, big_endian);
            assert!(bytes.len() < 2_000);
            let path = dir.path().join("shared.tif");
            fs::write(&path, &bytes).unwrap();
            let compact = compact_tiff(&path).unwrap();
            let mut jpeg = vec![0xff, 0xd8, 0xff, 0xe1];
            jpeg.extend_from_slice(&((bytes.len() + 8) as u16).to_be_bytes());
            jpeg.extend_from_slice(b"Exif\0\0");
            jpeg.extend_from_slice(&bytes);
            jpeg.extend_from_slice(&[0xff, 0xd9]);
            let jpeg_path = dir.path().join("shared.jpg");
            fs::write(&jpeg_path, jpeg).unwrap();
            let embedded = extract_container_exif(&jpeg_path).unwrap();
            let mut payloads = vec![bytes.clone(), compact, embedded];
            for (name, writer) in [
                ("shared.png", write_png_with_far_exif as fn(&Path, &[u8])),
                ("shared.webp", write_webp_with_far_exif),
                ("shared.heif", write_heif_with_far_exif),
            ] {
                let path = dir.path().join(name);
                writer(&path, &bytes);
                payloads.push(extract_container_exif(&path).unwrap());
            }
            for payload in payloads {
                let mut called = false;
                let rejections = image_resource_policy::rejection_count();
                let result = with_admitted_tiff(payload, |_| {
                    called = true;
                    Ok(())
                });
                assert!(result.unwrap_err().contains("safe read budget"));
                assert!(!called);
                assert!(image_resource_policy::rejection_count() > rejections);
            }
        }
    }

    #[test]
    fn small_shared_ifds_remain_supported_in_both_byte_orders() {
        for big_endian in [false, true] {
            let parsed = with_admitted_tiff(shared_ifd_fixture(1, big_endian), |bytes| {
                exif::Reader::new().read_raw(bytes).map_err(|error| error.to_string())
            })
            .unwrap();
            assert_eq!(parsed.fields().count(), 1);

            // kamadak-exif 0.6.2 rejects duplicate IFD offsets directly; confirm our pre-parser
            // budget still admits small shared IFDs in both byte orders before delegating.
            let mut reached_parser = false;
            let error = with_admitted_tiff(shared_ifd_fixture(2, big_endian), |bytes| {
                reached_parser = true;
                exif::Reader::new().read_raw(bytes).map(|_| ()).map_err(|error| error.to_string())
            })
            .unwrap_err();
            assert!(reached_parser);
            assert!(error.contains("Already visited IFD detected"));
        }
    }

    #[test]
    fn aliased_ascii_values_are_charged_before_parser() {
        let count = 2_048u16;
        let value_offset = 8 + 6 + 12 * u32::from(count);
        let mut bytes = b"II*\0\x08\0\0\0".to_vec();
        push_u16(&mut bytes, count, false);
        for _ in 0..count {
            push_u16(&mut bytes, 0x10f, false);
            push_u16(&mut bytes, 2, false);
            push_u32(&mut bytes, 1_024, false);
            push_u32(&mut bytes, value_offset, false);
        }
        push_u32(&mut bytes, 0, false);
        bytes.extend_from_slice(&[0; 1_024]);
        assert!(bytes.len() < 26_000);
        let result = with_admitted_tiff(bytes, |_| -> Result<(), String> {
            panic!("overbudget value expansion reached parser")
        });
        assert!(result.unwrap_err().contains("safe read budget"));
    }

    #[test]
    fn ordinary_large_undefined_maker_note_uses_flat_value_budget() {
        let length = 256 * 1_024;
        let mut bytes = b"II*\0\x08\0\0\0".to_vec();
        push_u16(&mut bytes, 1, false);
        push_u16(&mut bytes, 0x8769, false);
        push_u16(&mut bytes, 4, false);
        push_u32(&mut bytes, 1, false);
        push_u32(&mut bytes, 26, false);
        push_u32(&mut bytes, 0, false);
        push_u16(&mut bytes, 1, false);
        push_u16(&mut bytes, 0x927c, false);
        push_u16(&mut bytes, 7, false);
        push_u32(&mut bytes, length, false);
        push_u32(&mut bytes, 44, false);
        push_u32(&mut bytes, 0, false);
        bytes.resize(44 + length as usize, 1);
        let parsed = with_admitted_tiff(bytes, |bytes| {
            exif::Reader::new().read_raw(bytes).map_err(|error| error.to_string())
        })
        .unwrap();
        let field = parsed.get_field(exif::Tag::MakerNote, exif::In::PRIMARY).unwrap();
        assert!(
            matches!(&field.value, exif::Value::Undefined(value, _) if value.len() == length as usize)
        );
    }

    use super::*;
    use image::GenericImageView;
    use std::io::Write;
    use tempfile::tempdir;

    fn write_sparse_tiff(path: &Path, tag: u16, typ: u16, count: u32, value_offset: u32) {
        let mut file = fs::File::create(path).unwrap();
        file.write_all(b"II*\0\x08\0\0\0").unwrap();
        file.write_all(&1_u16.to_le_bytes()).unwrap();
        file.write_all(&tag.to_le_bytes()).unwrap();
        file.write_all(&typ.to_le_bytes()).unwrap();
        file.write_all(&count.to_le_bytes()).unwrap();
        file.write_all(&value_offset.to_le_bytes()).unwrap();
        file.write_all(&0_u32.to_le_bytes()).unwrap();
    }

    fn minimal_tiff() -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"II*\0\x08\0\0\0");
        bytes.extend_from_slice(&1_u16.to_le_bytes());
        bytes.extend_from_slice(&0x010f_u16.to_le_bytes());
        bytes.extend_from_slice(&2_u16.to_le_bytes());
        bytes.extend_from_slice(&6_u32.to_le_bytes());
        bytes.extend_from_slice(&26_u32.to_le_bytes());
        bytes.extend_from_slice(&0_u32.to_le_bytes());
        bytes.extend_from_slice(b"Canon\0");
        bytes
    }

    fn push_u16(bytes: &mut Vec<u8>, value: u16, big_endian: bool) {
        let encoded = if big_endian { value.to_be_bytes() } else { value.to_le_bytes() };
        bytes.extend_from_slice(&encoded);
    }

    fn push_u32(bytes: &mut Vec<u8>, value: u32, big_endian: bool) {
        let encoded = if big_endian { value.to_be_bytes() } else { value.to_le_bytes() };
        bytes.extend_from_slice(&encoded);
    }

    fn write_float_tiff(
        path: &Path,
        big_endian: bool,
        count: u32,
        value_offset: u32,
        values: &[f32],
    ) {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(if big_endian { b"MM\0*\0\0\0\x08" } else { b"II*\0\x08\0\0\0" });
        push_u16(&mut bytes, 2, big_endian);
        push_u16(&mut bytes, 0x010f, big_endian);
        push_u16(&mut bytes, 2, big_endian);
        push_u32(&mut bytes, 6, big_endian);
        push_u32(&mut bytes, 38, big_endian);
        push_u16(&mut bytes, 0xc001, big_endian);
        push_u16(&mut bytes, 11, big_endian);
        push_u32(&mut bytes, count, big_endian);
        if count == 1 {
            let value = values[0].to_bits();
            push_u32(&mut bytes, value, big_endian);
        } else {
            push_u32(&mut bytes, value_offset, big_endian);
        }
        push_u32(&mut bytes, 0, big_endian);
        bytes.extend_from_slice(b"Canon\0");
        let mut file = fs::File::create(path).unwrap();
        file.write_all(&bytes).unwrap();
        if count > 1 {
            file.set_len(u64::from(value_offset) + u64::try_from(values.len() * 4).unwrap())
                .unwrap();
            file.seek(SeekFrom::Start(u64::from(value_offset))).unwrap();
            for value in values {
                push_u32(&mut bytes, value.to_bits(), big_endian);
            }
            file.write_all(&bytes[38 + 6..]).unwrap();
        }
    }

    fn write_png_with_far_exif(path: &Path, exif: &[u8]) {
        let mut file = fs::File::create(path).unwrap();
        file.write_all(b"\x89PNG\r\n\x1a\n").unwrap();
        let idat_len = 9 * 1024 * 1024_u32;
        file.write_all(&idat_len.to_be_bytes()).unwrap();
        file.write_all(b"IDAT").unwrap();
        let idat_crc = 16_u64 + u64::from(idat_len);
        file.set_len(idat_crc + 4).unwrap();
        file.seek(SeekFrom::Start(idat_crc)).unwrap();
        file.write_all(&0_u32.to_be_bytes()).unwrap();
        let exif_start = idat_crc + 4;
        file.seek(SeekFrom::Start(exif_start)).unwrap();
        file.write_all(&(u32::try_from(exif.len()).unwrap()).to_be_bytes()).unwrap();
        file.write_all(b"eXIf").unwrap();
        file.write_all(exif).unwrap();
        file.write_all(&0_u32.to_be_bytes()).unwrap();
    }

    pub(crate) fn write_jpeg_with_exif(path: &Path, exif: &[u8]) {
        let mut file = fs::File::create(path).unwrap();
        file.write_all(b"\xff\xd8").unwrap();
        file.write_all(b"\xff\xe0").unwrap();
        file.write_all(&4_u16.to_be_bytes()).unwrap();
        file.write_all(&[0, 0]).unwrap();
        file.write_all(b"\xff\xe1").unwrap();
        file.write_all(&(u16::try_from(2 + 6 + exif.len()).unwrap()).to_be_bytes()).unwrap();
        file.write_all(b"Exif\0\0").unwrap();
        file.write_all(exif).unwrap();
        file.write_all(b"\xff\xd9").unwrap();
    }

    fn write_webp_with_far_exif(path: &Path, exif: &[u8]) {
        let mut file = fs::File::create(path).unwrap();
        let vp8_len = 9 * 1024 * 1024_u32;
        let exif_chunk_size = 8_u32 + u32::try_from(exif.len()).unwrap();
        let riff_size = 4_u32 + 8 + vp8_len + 8 + u32::try_from(exif.len()).unwrap();
        file.write_all(b"RIFF").unwrap();
        file.write_all(&riff_size.to_le_bytes()).unwrap();
        file.write_all(b"WEBP").unwrap();
        file.write_all(b"VP8 ").unwrap();
        file.write_all(&vp8_len.to_le_bytes()).unwrap();
        file.set_len(12 + u64::from(vp8_len) + 8).unwrap();
        let exif_start = 12_u64 + u64::from(vp8_len) + 8;
        file.seek(SeekFrom::Start(exif_start)).unwrap();
        file.write_all(b"EXIF").unwrap();
        file.write_all(&u32::try_from(exif.len()).unwrap().to_le_bytes()).unwrap();
        file.write_all(exif).unwrap();
        if exif_chunk_size & 1 != 0 {
            file.write_all(&[0]).unwrap();
        }
    }

    fn write_heif_with_far_exif(path: &Path, exif: &[u8]) {
        let mut iinf_body = Vec::new();
        iinf_body.extend_from_slice(&[0, 0, 0, 0]);
        iinf_body.extend_from_slice(&1_u16.to_be_bytes());
        iinf_body.extend_from_slice(&20_u32.to_be_bytes());
        iinf_body.extend_from_slice(b"infe");
        iinf_body.extend_from_slice(&[2, 0, 0, 0]);
        iinf_body.extend_from_slice(&1_u16.to_be_bytes());
        iinf_body.extend_from_slice(&0_u16.to_be_bytes());
        iinf_body.extend_from_slice(b"Exif");
        let mut iinf = Vec::new();
        iinf.extend_from_slice(&(u32::try_from(8 + iinf_body.len()).unwrap()).to_be_bytes());
        iinf.extend_from_slice(b"iinf");
        iinf.extend_from_slice(&iinf_body);

        let data_offset = 10 * 1024 * 1024_u64;
        let mut iloc_body = Vec::new();
        iloc_body.extend_from_slice(&[0, 0, 0, 0]);
        iloc_body.extend_from_slice(&0x8400_u16.to_be_bytes());
        iloc_body.extend_from_slice(&1_u16.to_be_bytes());
        iloc_body.extend_from_slice(&1_u16.to_be_bytes());
        iloc_body.extend_from_slice(&0_u16.to_be_bytes());
        iloc_body.extend_from_slice(&1_u16.to_be_bytes());
        iloc_body.extend_from_slice(&data_offset.to_be_bytes());
        iloc_body.extend_from_slice(&u32::try_from(exif.len() + 4).unwrap().to_be_bytes());
        let mut iloc = Vec::new();
        iloc.extend_from_slice(&(u32::try_from(8 + iloc_body.len()).unwrap()).to_be_bytes());
        iloc.extend_from_slice(b"iloc");
        iloc.extend_from_slice(&iloc_body);

        let mut meta_body = Vec::new();
        meta_body.extend_from_slice(&[0, 0, 0, 0]);
        meta_body.extend_from_slice(&iinf);
        meta_body.extend_from_slice(&iloc);
        let mut file = fs::File::create(path).unwrap();
        file.write_all(&20_u32.to_be_bytes()).unwrap();
        file.write_all(b"ftyp").unwrap();
        file.write_all(b"mif1").unwrap();
        file.write_all(&0_u32.to_be_bytes()).unwrap();
        file.write_all(b"mif1").unwrap();
        file.write_all(&(u32::try_from(8 + meta_body.len()).unwrap()).to_be_bytes()).unwrap();
        file.write_all(b"meta").unwrap();
        file.write_all(&meta_body).unwrap();
        file.set_len(data_offset + 4 + u64::try_from(exif.len()).unwrap()).unwrap();
        file.seek(SeekFrom::Start(data_offset)).unwrap();
        file.write_all(&0_u32.to_be_bytes()).unwrap();
        file.write_all(exif).unwrap();
    }

    #[test]
    fn embedded_metadata_reads_are_bounded_to_the_prefix() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("large.jpg");
        fs::write(&path, b"0123456789abcdef").unwrap();

        assert_eq!(read_bounded_prefix(&path, 8).unwrap(), b"01234567");
    }

    #[test]
    fn sparse_tiff_reads_ifd_value_beyond_prefix_within_budget() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("far-offset.tif");
        let value_offset = 9 * 1024 * 1024;
        write_sparse_tiff(&path, 0x010f, 2, 6, value_offset);
        let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(u64::from(value_offset) + 6).unwrap();
        drop(file);
        let mut file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.seek(SeekFrom::Start(u64::from(value_offset))).unwrap();
        file.write_all(b"Canon\0").unwrap();
        drop(file);

        let metadata = read_embedded_exif_metadata(&path).unwrap();
        assert_eq!(metadata.make.as_deref(), Some("Canon"));
    }

    #[test]
    fn tiff_float_type_is_four_bytes_for_little_and_big_endian_inline_values() {
        let dir = tempdir().unwrap();
        for big_endian in [false, true] {
            let path = dir.path().join(if big_endian { "float-be.tif" } else { "float-le.tif" });
            write_float_tiff(&path, big_endian, 1, 0, &[1.5]);
            let compact = compact_tiff(&path).unwrap();
            let expected = if big_endian {
                1.5f32.to_bits().to_be_bytes()
            } else {
                1.5f32.to_bits().to_le_bytes()
            };
            assert!(compact.windows(expected.len()).any(|window| window == expected.as_slice()));
            assert_eq!(read_embedded_exif_metadata(&path).unwrap().make.as_deref(), Some("Canon"));
        }
    }

    #[test]
    fn tiff_out_of_line_multi_float_value_uses_four_byte_elements() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("float-array.tif");
        let value_offset = 9 * 1024 * 1024;
        write_float_tiff(&path, false, 2, value_offset, &[1.0, 2.0]);
        let compact = compact_tiff(&path).unwrap();
        let expected = [1.0f32.to_bits().to_le_bytes(), 2.0f32.to_bits().to_le_bytes()].concat();
        assert!(compact.windows(expected.len()).any(|window| window == expected.as_slice()));
        assert_eq!(read_embedded_exif_metadata(&path).unwrap().make.as_deref(), Some("Canon"));
    }

    #[test]
    fn sparse_tiff_rejects_overbudget_value_without_allocating_it() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("overbudget.tif");
        let value_offset = 9 * 1024 * 1024;
        write_sparse_tiff(
            &path,
            0x010f,
            7,
            (MAX_EMBEDDED_METADATA_READ_BYTES + 1) as u32,
            value_offset,
        );
        let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(u64::from(value_offset) + MAX_EMBEDDED_METADATA_READ_BYTES + 1).unwrap();
        drop(file);

        let error = read_embedded_exif_metadata(&path).unwrap_err();
        assert!(error.contains("safe read budget"), "{error}");
    }

    #[test]
    fn metadata_ranges_enforce_a_cumulative_read_budget() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("ranges.bin");
        fs::write(&path, vec![0u8; 256 * 1024]).unwrap();
        let mut source = BoundedTiffSource::open(&path).unwrap();
        for _ in 0..32 {
            source.read_at(0, 256 * 1024).unwrap();
        }
        assert!(matches!(source.read_at(0, 1), Err(TiffCompactError::Budget)));
    }

    #[test]
    fn sparse_tiff_rejects_malformed_and_cyclic_offsets() {
        let dir = tempdir().unwrap();
        let malformed = dir.path().join("malformed.tif");
        write_sparse_tiff(&malformed, 0x010f, 2, 6, u32::MAX);
        assert!(read_embedded_exif_metadata(&malformed).is_err());

        let cyclic = dir.path().join("cyclic.tif");
        write_sparse_tiff(&cyclic, 0x8769, 4, 1, 8);
        assert!(read_embedded_exif_metadata(&cyclic)
            .unwrap_err()
            .contains("cyclic TIFF IFD pointer"));
    }

    #[test]
    fn sparse_png_and_webp_find_exif_after_encoded_payload() {
        let dir = tempdir().unwrap();
        let exif = minimal_tiff();
        let png = dir.path().join("far.png");
        write_png_with_far_exif(&png, &exif);
        assert_eq!(read_embedded_exif_metadata(&png).unwrap().make.as_deref(), Some("Canon"));

        let webp = dir.path().join("far.webp");
        write_webp_with_far_exif(&webp, &exif);
        assert_eq!(read_embedded_exif_metadata(&webp).unwrap().make.as_deref(), Some("Canon"));
    }

    #[test]
    fn jpeg_app1_exif_is_extracted_without_decoding_pixels() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("metadata.jpg");
        write_jpeg_with_exif(&path, &minimal_tiff());
        assert_eq!(read_embedded_exif_metadata(&path).unwrap().make.as_deref(), Some("Canon"));
    }

    #[test]
    fn sparse_heif_finds_exif_extent_far_from_metadata_boxes() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("far.heic");
        write_heif_with_far_exif(&path, &minimal_tiff());
        assert_eq!(read_embedded_exif_metadata(&path).unwrap().make.as_deref(), Some("Canon"));
    }

    #[test]
    fn malformed_or_overbudget_png_chunks_are_rejected_before_read() {
        let dir = tempdir().unwrap();
        let malformed = dir.path().join("malformed.png");
        let mut file = fs::File::create(&malformed).unwrap();
        file.write_all(b"\x89PNG\r\n\x1a\n").unwrap();
        file.write_all(&u32::MAX.to_be_bytes()).unwrap();
        file.write_all(b"eXIf").unwrap();
        assert!(read_embedded_exif_metadata(&malformed).is_err());

        let overbudget = dir.path().join("overbudget.png");
        let mut file = fs::File::create(&overbudget).unwrap();
        file.write_all(b"\x89PNG\r\n\x1a\n").unwrap();
        file.write_all(
            &(u32::try_from(MAX_EMBEDDED_METADATA_READ_BYTES + 1).unwrap()).to_be_bytes(),
        )
        .unwrap();
        file.write_all(b"eXIf").unwrap();
        file.set_len(8 + 8 + MAX_EMBEDDED_METADATA_READ_BYTES + 1 + 4).unwrap();
        assert!(read_embedded_exif_metadata(&overbudget).is_err());
    }

    #[test]
    fn webp_exif_strips_optional_prefix_and_reads_long_iso_speed() {
        let dir = tempdir().unwrap();
        let mut prefixed = b"Exif\0\0".to_vec();
        prefixed.extend_from_slice(&minimal_tiff());
        let webp = dir.path().join("prefixed.webp");
        write_webp_with_far_exif(&webp, &prefixed);
        assert_eq!(read_embedded_exif_metadata(&webp).unwrap().make.as_deref(), Some("Canon"));

        // Minimal little-endian TIFF with Exif IFD containing Tag::ISOSpeed (0x8833) LONG = 102400.
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II");
        tiff.extend_from_slice(&42u16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes());
        // IFD0 at offset 8: 1 entry (ExifIFDPointer = 0x8769 -> offset 26)
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x8769u16.to_le_bytes());
        tiff.extend_from_slice(&4u16.to_le_bytes()); // LONG
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&26u32.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes()); // next IFD

        // Exif IFD at offset 26: 1 entry (ISOSpeed = 0x8833, LONG = 102400)
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x8833u16.to_le_bytes());
        tiff.extend_from_slice(&4u16.to_le_bytes()); // LONG
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&102_400u32.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());

        let high_iso = dir.path().join("high-iso.jpg");
        write_jpeg_with_exif(&high_iso, &tiff);
        assert_eq!(read_embedded_exif_metadata(&high_iso).unwrap().iso, Some(102_400));
    }

    pub(crate) fn build_tiff_with_user_comment(payload: &[u8], big_endian: bool) -> Vec<u8> {
        let mut tiff = Vec::new();
        tiff.extend_from_slice(if big_endian { b"MM" } else { b"II" });
        push_u16(&mut tiff, 42, big_endian);
        push_u32(&mut tiff, 8, big_endian);

        // IFD0 at offset 8: 1 entry (ExifIFDPointer = 0x8769 -> offset 26)
        push_u16(&mut tiff, 1, big_endian);
        push_u16(&mut tiff, 0x8769, big_endian);
        push_u16(&mut tiff, 4, big_endian); // LONG
        push_u32(&mut tiff, 1, big_endian);
        push_u32(&mut tiff, 26, big_endian);
        push_u32(&mut tiff, 0, big_endian); // next IFD

        // Exif IFD at offset 26: 1 entry (UserComment = 0x9286, UNDEFINED = 7)
        push_u16(&mut tiff, 1, big_endian);
        push_u16(&mut tiff, 0x9286, big_endian);
        push_u16(&mut tiff, 7, big_endian); // UNDEFINED
        push_u32(&mut tiff, u32::try_from(payload.len()).unwrap(), big_endian);
        if payload.len() <= 4 {
            let mut inline = [0u8; 4];
            inline[..payload.len()].copy_from_slice(payload);
            tiff.extend_from_slice(&inline);
            push_u32(&mut tiff, 0, big_endian);
        } else {
            let value_offset = 26 + 2 + 12 + 4;
            push_u32(&mut tiff, value_offset, big_endian);
            push_u32(&mut tiff, 0, big_endian);
            tiff.extend_from_slice(payload);
        }
        tiff
    }

    #[test]
    fn user_comment_decodes_ascii_unicode_and_unspecified_utf8() {
        let dir = tempdir().unwrap();

        // ASCII prefix with trailing NULs
        let mut ascii_payload = b"ASCII\0\0\0".to_vec();
        ascii_payload.extend_from_slice(b"Hello ComfyUI\0\0");
        let ascii_jpg = dir.path().join("ascii.jpg");
        write_jpeg_with_exif(&ascii_jpg, &build_tiff_with_user_comment(&ascii_payload, false));
        let ascii_exif = read_embedded_exif_metadata(&ascii_jpg).unwrap();
        assert_eq!(ascii_exif.raw.get("UserComment").map(String::as_str), Some("Hello ComfyUI"));

        // UNICODE prefix using TIFF little-endian
        let mut unicode_le = b"UNICODE\0".to_vec();
        for unit in "Café 123\0".encode_utf16() {
            unicode_le.extend_from_slice(&unit.to_le_bytes());
        }
        let unicode_le_jpg = dir.path().join("unicode-le.jpg");
        write_jpeg_with_exif(&unicode_le_jpg, &build_tiff_with_user_comment(&unicode_le, false));
        let unicode_le_exif = read_embedded_exif_metadata(&unicode_le_jpg).unwrap();
        assert_eq!(unicode_le_exif.raw.get("UserComment").map(String::as_str), Some("Café 123"));

        // UNICODE prefix using TIFF big-endian
        let mut unicode_be = b"UNICODE\0".to_vec();
        for unit in "Prompt 日本語".encode_utf16() {
            unicode_be.extend_from_slice(&unit.to_be_bytes());
        }
        let unicode_be_jpg = dir.path().join("unicode-be.jpg");
        write_jpeg_with_exif(&unicode_be_jpg, &build_tiff_with_user_comment(&unicode_be, true));
        let unicode_be_exif = read_embedded_exif_metadata(&unicode_be_jpg).unwrap();
        assert_eq!(
            unicode_be_exif.raw.get("UserComment").map(String::as_str),
            Some("Prompt 日本語")
        );

        // UNICODE prefix with explicit UTF-16BE BOM inside little-endian TIFF
        let mut unicode_bom = b"UNICODE\0".to_vec();
        unicode_bom.extend_from_slice(&[0xFE, 0xFF]);
        for unit in "BOM text".encode_utf16() {
            unicode_bom.extend_from_slice(&unit.to_be_bytes());
        }
        let unicode_bom_jpg = dir.path().join("unicode-bom.jpg");
        write_jpeg_with_exif(&unicode_bom_jpg, &build_tiff_with_user_comment(&unicode_bom, false));
        let unicode_bom_exif = read_embedded_exif_metadata(&unicode_bom_jpg).unwrap();
        assert_eq!(unicode_bom_exif.raw.get("UserComment").map(String::as_str), Some("BOM text"));

        // Unspecified prefix with valid printable UTF-8
        let mut unspec_payload = b"\0\0\0\0\0\0\0\0".to_vec();
        unspec_payload.extend_from_slice("Plain UTF-8 — ok\0".as_bytes());
        let unspec_jpg = dir.path().join("unspec.jpg");
        write_jpeg_with_exif(&unspec_jpg, &build_tiff_with_user_comment(&unspec_payload, false));
        let unspec_exif = read_embedded_exif_metadata(&unspec_jpg).unwrap();
        assert_eq!(
            unspec_exif.raw.get("UserComment").map(String::as_str),
            Some("Plain UTF-8 — ok")
        );
    }

    #[test]
    fn user_comment_falls_back_to_display_for_binary_or_invalid_text() {
        let dir = tempdir().unwrap();

        // Invalid UTF-8 after unspecified prefix
        let invalid_utf8 = [0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xfe, 0xfd, 0x01];
        let invalid_jpg = dir.path().join("invalid-utf8.jpg");
        write_jpeg_with_exif(&invalid_jpg, &build_tiff_with_user_comment(&invalid_utf8, false));
        let invalid_exif = read_embedded_exif_metadata(&invalid_jpg).unwrap();
        let invalid_val = invalid_exif.raw.get("UserComment").unwrap();
        assert!(invalid_val.starts_with("0x"), "expected hex fallback, got: {invalid_val}");

        // Odd-length UNICODE payload falls back cleanly
        let odd_unicode = b"UNICODE\0abc";
        let odd_jpg = dir.path().join("odd-unicode.jpg");
        write_jpeg_with_exif(&odd_jpg, &build_tiff_with_user_comment(odd_unicode, false));
        let odd_exif = read_embedded_exif_metadata(&odd_jpg).unwrap();
        let odd_val = odd_exif.raw.get("UserComment").unwrap();
        assert!(odd_val.starts_with("0x"), "expected hex fallback, got: {odd_val}");

        // Non-printable control byte in ASCII payload falls back cleanly
        let control_ascii = b"ASCII\0\0\0bad\x07byte";
        let control_jpg = dir.path().join("control-ascii.jpg");
        write_jpeg_with_exif(&control_jpg, &build_tiff_with_user_comment(control_ascii, false));
        let control_exif = read_embedded_exif_metadata(&control_jpg).unwrap();
        let control_val = control_exif.raw.get("UserComment").unwrap();
        assert!(control_val.starts_with("0x"), "expected hex fallback, got: {control_val}");
    }

    fn build_tiff_with_dates(
        ifd0_date: Option<&[u8; 20]>,
        exif_original: Option<&[u8; 20]>,
        exif_digitized: Option<&[u8; 20]>,
        exif_pointer_type: u16,
    ) -> Vec<u8> {
        let mut tiff = b"II*\0\x08\0\0\0".to_vec();
        let mut ifd0_entries: Vec<(u16, u16, u32, u32)> = Vec::new();
        let mut exif_entries: Vec<(u16, u16, u32, u32)> = Vec::new();
        let ifd0_count = usize::from(ifd0_date.is_some())
            + usize::from(exif_original.is_some() || exif_digitized.is_some());
        let exif_ifd_offset = 8 + 2 + ifd0_count * 12 + 4;
        let exif_count =
            usize::from(exif_original.is_some()) + usize::from(exif_digitized.is_some());
        let mut data_cursor =
            exif_ifd_offset + if exif_count > 0 { 2 + exif_count * 12 + 4 } else { 0 };
        let mut trailing_data = Vec::new();

        if let Some(dt) = ifd0_date {
            ifd0_entries.push((0x0132, 2, 20, data_cursor as u32));
            trailing_data.extend_from_slice(dt);
            data_cursor += 20;
        }
        if exif_count > 0 {
            ifd0_entries.push((0x8769, exif_pointer_type, 1, exif_ifd_offset as u32));
        }
        if let Some(dt) = exif_original {
            exif_entries.push((0x9003, 2, 20, data_cursor as u32));
            trailing_data.extend_from_slice(dt);
            data_cursor += 20;
        }
        if let Some(dt) = exif_digitized {
            exif_entries.push((0x9004, 2, 20, data_cursor as u32));
            trailing_data.extend_from_slice(dt);
        }

        push_u16(&mut tiff, ifd0_entries.len() as u16, false);
        for (tag, typ, count, val) in ifd0_entries {
            push_u16(&mut tiff, tag, false);
            push_u16(&mut tiff, typ, false);
            push_u32(&mut tiff, count, false);
            push_u32(&mut tiff, val, false);
        }
        push_u32(&mut tiff, 0, false);

        if !exif_entries.is_empty() {
            push_u16(&mut tiff, exif_entries.len() as u16, false);
            for (tag, typ, count, val) in exif_entries {
                push_u16(&mut tiff, tag, false);
                push_u16(&mut tiff, typ, false);
                push_u32(&mut tiff, count, false);
                push_u32(&mut tiff, val, false);
            }
            push_u32(&mut tiff, 0, false);
        }
        tiff.extend_from_slice(&trailing_data);
        tiff
    }

    #[test]
    fn date_time_original_takes_precedence_over_ifd0_date_time() {
        let dir = tempdir().unwrap();
        let tiff = build_tiff_with_dates(
            Some(b"2026:05:01 10:00:00\0"),
            Some(b"2020:06:15 12:34:56\0"),
            Some(b"2021:07:01 00:00:00\0"),
            4,
        );
        let jpg = dir.path().join("dates.jpg");
        write_jpeg_with_exif(&jpg, &tiff);
        let meta = read_embedded_exif_metadata(&jpg).unwrap();
        assert_eq!(meta.date_time.as_deref(), Some("2020-06-15 12:34:56"));

        let tiff_no_orig = build_tiff_with_dates(
            Some(b"2026:05:01 10:00:00\0"),
            None,
            Some(b"2021:07:01 00:00:00\0"),
            4,
        );
        let jpg2 = dir.path().join("dates-digitized.jpg");
        write_jpeg_with_exif(&jpg2, &tiff_no_orig);
        let meta2 = read_embedded_exif_metadata(&jpg2).unwrap();
        assert_eq!(meta2.date_time.as_deref(), Some("2021-07-01 00:00:00"));
    }

    #[test]
    fn tiff_type_13_ifd_pointer_is_admitted_and_parsed() {
        let dir = tempdir().unwrap();
        let tiff = build_tiff_with_dates(
            Some(b"2026:05:01 10:00:00\0"),
            Some(b"2022:08:20 09:15:00\0"),
            None,
            13,
        );
        let path = dir.path().join("type13.tif");
        fs::write(&path, &tiff).unwrap();
        let meta = read_embedded_exif_metadata(&path).unwrap();
        assert_eq!(meta.date_time.as_deref(), Some("2022-08-20 09:15:00"));
    }

    #[test]
    fn raw_exif_supports_orf_rw2_raf_and_cr3_fixtures() {
        let dir = tempdir().unwrap();

        // Synthetic Olympus ORF (IIRO and IIRS) and Panasonic RW2 (II\x55\0)
        for (name, magic) in [
            ("olympus-ro.orf", *b"RO"),
            ("olympus-rs.orf", *b"RS"),
            ("panasonic.rw2", [0x55, 0x00]),
        ] {
            let mut raw_tiff = minimal_tiff();
            raw_tiff[2..4].copy_from_slice(&magic);
            let path = dir.path().join(name);
            fs::write(&path, &raw_tiff).unwrap();
            let meta = read_embedded_exif_metadata(&path).unwrap();
            assert_eq!(meta.make.as_deref(), Some("Canon"), "failed for {name}");
        }

        // Real corpus RAF fixture
        let corpus_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../test-corpus/fixtures");
        let raf_path = corpus_root.join("finepix-s5000-v1.raf");
        if raf_path.is_file() {
            let raf_meta = read_embedded_exif_metadata(&raf_path).unwrap();
            assert_eq!(raf_meta.make.as_deref(), Some("FUJIFILM"));
            assert!(
                raf_meta.model.as_deref().unwrap_or_default().contains("S5000"),
                "unexpected RAF model: {:?}",
                raf_meta.model
            );
        }

        // Real corpus CR3 fixture
        let cr3_path = corpus_root.join("canon-r6-crop-v1.cr3");
        if cr3_path.is_file() {
            let cr3_meta = read_embedded_exif_metadata(&cr3_path).unwrap();
            assert_eq!(cr3_meta.make.as_deref(), Some("Canon"));
            assert!(
                cr3_meta.model.as_deref().unwrap_or_default().contains("EOS R6"),
                "unexpected CR3 model: {:?}",
                cr3_meta.model
            );
            assert_eq!(cr3_meta.iso, Some(100));
            assert!(cr3_meta.date_time.is_some(), "expected CR3 date_time");
            assert!(cr3_meta.exposure_time.is_some(), "expected CR3 exposure_time");
        }
    }

    #[test]
    fn png_edit_exif_skips_unrelated_large_ztxt_and_prefers_exif_over_legacy() {
        let dir = tempdir().unwrap();

        // 1. Large unrelated zTXt chunk (ComfyUI workflow) must not blow a tight EXIF budget.
        let path = dir.path().join("comfy.png");
        image::RgbImage::new(2, 2).save(&path).unwrap();
        let large_workflow = vec![b'A'; 64 * 1024];
        insert_png_text(&path, b"zTXt", &compressed_png_text(&large_workflow, b"workflow"));
        write_edit_exif(&path, &edit_exif_fixture()).unwrap();
        let source =
            image_resource_policy::ImageSource::open(&path, OperationClass::Overwrite).unwrap();
        let metadata = read_edit_exif_with_limit(&source, 4096).unwrap().unwrap();
        let parsed = exif::Reader::new().read_raw(metadata).unwrap();
        assert_eq!(
            parsed
                .get_field(exif::Tag::Make, exif::In::PRIMARY)
                .unwrap()
                .display_value()
                .to_string(),
            "\"CAM\""
        );

        // 2. Dual eXIf + legacy Raw profile type exif in BOTH chunk orders:
        //    [eXIf, zTXt] AND [zTXt, eXIf] must both prefer eXIf cleanly without error.
        let mut legacy_raw = b"Exif\0\0".to_vec();
        legacy_raw.extend(minimal_tiff()); // Make = "Canon"
        let hex: String = legacy_raw.iter().map(|byte| format!("{byte:02x}")).collect();
        let profile = format!("\nexif\n{}\n{hex}\n", legacy_raw.len());
        let legacy_chunk = compressed_png_text(profile.as_bytes(), b"Raw profile type exif");

        for (name, ztxt_before_exif) in
            [("dual-exif-first.png", false), ("dual-ztxt-first.png", true)]
        {
            let dual_path = dir.path().join(name);
            image::RgbImage::new(2, 2).save(&dual_path).unwrap();
            if ztxt_before_exif {
                // write_edit_exif inserts eXIf at byte 33; inserting zTXt after puts zTXt BEFORE eXIf.
                write_edit_exif(&dual_path, &edit_exif_fixture()).unwrap();
                insert_png_text(&dual_path, b"zTXt", &legacy_chunk);
            } else {
                // Inserting zTXt first, then write_edit_exif puts eXIf BEFORE zTXt.
                insert_png_text(&dual_path, b"zTXt", &legacy_chunk);
                write_edit_exif(&dual_path, &edit_exif_fixture()).unwrap();
            }
            let raw_bytes = fs::read(&dual_path).unwrap();
            let exif_pos = raw_bytes.windows(4).position(|w| w == b"eXIf").unwrap();
            let ztxt_pos = raw_bytes.windows(4).position(|w| w == b"zTXt").unwrap();
            assert_eq!(ztxt_pos < exif_pos, ztxt_before_exif, "unexpected chunk order for {name}");

            let dual_source =
                image_resource_policy::ImageSource::open(&dual_path, OperationClass::Overwrite)
                    .unwrap();
            let dual_meta = read_edit_exif(&dual_source).unwrap().unwrap();
            drop(dual_source);
            let dual_parsed = exif::Reader::new().read_raw(dual_meta).unwrap();
            assert_eq!(
                dual_parsed
                    .get_field(exif::Tag::Make, exif::In::PRIMARY)
                    .unwrap()
                    .display_value()
                    .to_string(),
                "\"CAM\"",
                "edit EXIF must prefer eXIf for {name}"
            );
            assert_eq!(
                read_embedded_exif_metadata(&dual_path).unwrap().make.as_deref(),
                Some("CAM"),
                "embedded EXIF must prefer eXIf for {name}"
            );
        }

        // 3. Legacy-only PNG (no eXIf chunk) is also readable by scan_png_exif / read_embedded_exif_metadata.
        let legacy_only = dir.path().join("legacy-only.png");
        image::RgbImage::new(2, 2).save(&legacy_only).unwrap();
        insert_png_text(
            &legacy_only,
            b"zTXt",
            &compressed_png_text(profile.as_bytes(), b"Raw profile type exif"),
        );
        assert_eq!(
            read_embedded_exif_metadata(&legacy_only).unwrap().make.as_deref(),
            Some("Canon")
        );
    }

    #[test]
    fn jpeg_rewrite_places_app1_exif_after_app0_jfif() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("jfif.jpg");
        image::RgbImage::new(8, 8).save(&path).unwrap();
        let original = fs::read(&path).unwrap();
        assert_eq!(&original[0..4], &[0xff, 0xd8, 0xff, 0xe0], "encoder should emit SOI + APP0");
        let app0_len = u16::from_be_bytes([original[4], original[5]]) as usize;

        write_edit_exif(&path, &edit_exif_fixture()).unwrap();
        let rewritten = fs::read(&path).unwrap();
        assert_eq!(
            &rewritten[0..4],
            &[0xff, 0xd8, 0xff, 0xe0],
            "APP0 must remain immediately after SOI"
        );
        let exif_marker_pos = 4 + app0_len;
        assert_eq!(&rewritten[exif_marker_pos..exif_marker_pos + 2], &[0xff, 0xe1]);
        assert_eq!(&rewritten[exif_marker_pos + 4..exif_marker_pos + 10], b"Exif\0\0");
    }

    #[test]
    fn xmp_sidecar_reader_prefers_full_filename_dot_xmp() {
        let dir = tempdir().unwrap();
        let photo = dir.path().join("shot.jpg");
        fs::write(&photo, b"not-a-jpeg").unwrap();
        fs::write(
            dir.path().join("shot.xmp"),
            r#"<x:xmpmeta><rdf:RDF><rdf:Description tiff:Make="StemCam"/></rdf:RDF></x:xmpmeta>"#,
        )
        .unwrap();
        fs::write(
            dir.path().join("shot.jpg.xmp"),
            r#"<x:xmpmeta><rdf:RDF><rdf:Description tiff:Make="FullNameCam"/></rdf:RDF></x:xmpmeta>"#,
        )
        .unwrap();

        let meta = read_xmp_sidecar_metadata(&photo).unwrap().unwrap();
        assert_eq!(meta.make.as_deref(), Some("FullNameCam"));
    }

    #[test]
    fn rw2_large_jpg_from_raw_extracts_ifd0_and_embedded_exif_without_blowing_budget() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("panasonic-large-preview.rw2");

        // Build embedded JPEG EXIF TIFF containing ExifIFD with DateTimeOriginal, FNumber (28/10), ISO (400).
        let mut jpg_exif = b"II*\0\x08\0\0\0".to_vec();
        // IFD0 at 8: 1 entry (ExifIFD = 0x8769 -> offset 26)
        push_u16(&mut jpg_exif, 1, false);
        push_u16(&mut jpg_exif, 0x8769, false);
        push_u16(&mut jpg_exif, 4, false);
        push_u32(&mut jpg_exif, 1, false);
        push_u32(&mut jpg_exif, 26, false);
        push_u32(&mut jpg_exif, 0, false);
        // ExifIFD at 26: 3 entries -> 2 + 3*12 + 4 = 42 bytes -> data starts at 68
        let dt_offset = 68u32;
        let fn_offset = dt_offset + 20;
        push_u16(&mut jpg_exif, 3, false);
        // FNumber (0x829d, RATIONAL = 5, count = 1)
        push_u16(&mut jpg_exif, 0x829d, false);
        push_u16(&mut jpg_exif, 5, false);
        push_u32(&mut jpg_exif, 1, false);
        push_u32(&mut jpg_exif, fn_offset, false);
        // PhotographicSensitivity (0x8827, SHORT = 3, count = 1, inline 400)
        push_u16(&mut jpg_exif, 0x8827, false);
        push_u16(&mut jpg_exif, 3, false);
        push_u32(&mut jpg_exif, 1, false);
        push_u32(&mut jpg_exif, 400, false);
        // DateTimeOriginal (0x9003, ASCII = 2, count = 20)
        push_u16(&mut jpg_exif, 0x9003, false);
        push_u16(&mut jpg_exif, 2, false);
        push_u32(&mut jpg_exif, 20, false);
        push_u32(&mut jpg_exif, dt_offset, false);
        push_u32(&mut jpg_exif, 0, false);
        jpg_exif.extend_from_slice(b"2024:09:10 14:22:33\0");
        push_u32(&mut jpg_exif, 28, false);
        push_u32(&mut jpg_exif, 10, false);

        // Wrap in a JPEG header (SOI + APP1 Exif + SOS) followed by >8 MiB of scan padding + EOI.
        let mut embedded_jpg_head = vec![0xff, 0xd8, 0xff, 0xe1];
        embedded_jpg_head.extend_from_slice(&((2 + 6 + jpg_exif.len()) as u16).to_be_bytes());
        embedded_jpg_head.extend_from_slice(b"Exif\0\0");
        embedded_jpg_head.extend_from_slice(&jpg_exif);
        embedded_jpg_head.extend_from_slice(&[0xff, 0xda, 0x00, 0x08, 0, 0, 0, 0, 0, 0]);
        let jpg_total_len: u32 = 9 * 1024 * 1024;

        // Build RW2 header (II\x55\0) + IFD0 with 3 entries:
        // 0x002e (JpgFromRaw, UNDEFINED, 9 MiB), 0x010f (Make = "Panasonic"), 0x0110 (Model = "DC-S5")
        let mut rw2 = b"II\x55\0\x08\0\0\0".to_vec();
        // IFD0 at 8: 2 + 3*12 + 4 = 42 bytes -> strings at 50
        let make_offset = 50u32;
        let model_offset = make_offset + 10;
        let jpg_offset = 128u32;
        push_u16(&mut rw2, 3, false);
        // 0x002e JpgFromRaw
        push_u16(&mut rw2, 0x002e, false);
        push_u16(&mut rw2, 7, false);
        push_u32(&mut rw2, jpg_total_len, false);
        push_u32(&mut rw2, jpg_offset, false);
        // 0x010f Make
        push_u16(&mut rw2, 0x010f, false);
        push_u16(&mut rw2, 2, false);
        push_u32(&mut rw2, 10, false);
        push_u32(&mut rw2, make_offset, false);
        // 0x0110 Model
        push_u16(&mut rw2, 0x0110, false);
        push_u16(&mut rw2, 2, false);
        push_u32(&mut rw2, 6, false);
        push_u32(&mut rw2, model_offset, false);
        push_u32(&mut rw2, 0, false);
        rw2.extend_from_slice(b"Panasonic\0");
        rw2.extend_from_slice(b"DC-S5\0");
        rw2.resize(jpg_offset as usize, 0);
        rw2.extend_from_slice(&embedded_jpg_head);

        let mut file = fs::File::create(&path).unwrap();
        file.write_all(&rw2).unwrap();
        let final_len = u64::from(jpg_offset) + u64::from(jpg_total_len);
        file.set_len(final_len).unwrap();
        file.seek(SeekFrom::Start(final_len - 2)).unwrap();
        file.write_all(&[0xff, 0xd9]).unwrap();
        drop(file);

        let meta = read_embedded_exif_metadata(&path).unwrap();
        assert_eq!(meta.make.as_deref(), Some("Panasonic"));
        assert_eq!(meta.model.as_deref(), Some("DC-S5"));
        assert_eq!(meta.date_time.as_deref(), Some("2024-09-10 14:22:33"));
        assert_eq!(meta.f_number, Some(2.8));
        assert_eq!(meta.iso, Some(400));
    }

    fn iso_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + body.len());
        out.extend_from_slice(&((8 + body.len()) as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out
    }

    #[test]
    fn cr3_tolerates_corrupt_secondary_cmt4_guards_ifd_offset_and_dispatches_compatible_brand() {
        // 1. wrap_cr3_child_ifd rejects orig_ifd_offset < 8 (cannot overwrite TIFF header).
        let mut bad_cmt = b"II*\0\x04\0\0\0".to_vec();
        bad_cmt.extend_from_slice(&[0u8; 32]);
        assert!(wrap_cr3_child_ifd(bad_cmt, 0x8769).is_none());

        // 2. CR3 with major brand "isom" and compatible brand "crx ", valid CMT1 + corrupt CMT4.
        let dir = tempdir().unwrap();
        let path = dir.path().join("compat-corrupt-cmt4.cr3");
        let mut ftyp_body = Vec::new();
        ftyp_body.extend_from_slice(b"isom"); // major brand != crx
        ftyp_body.extend_from_slice(&0u32.to_be_bytes());
        ftyp_body.extend_from_slice(b"isom");
        ftyp_body.extend_from_slice(b"crx "); // compatible brand == crx
        let ftyp = iso_box(b"ftyp", &ftyp_body);

        let cmt1 = iso_box(b"CMT1", &minimal_tiff());
        // Corrupt CMT4 that has valid TIFF header/IFD0 so wrap_cr3_child_ifd accepts it,
        // but contains an out-of-bounds value offset so with_admitted_tiff fails with Offset.
        let mut corrupt_cmt4_bytes = b"II*\0\x08\0\0\0".to_vec();
        push_u16(&mut corrupt_cmt4_bytes, 1, false);
        push_u16(&mut corrupt_cmt4_bytes, 0x0002, false); // GPSLatitude
        push_u16(&mut corrupt_cmt4_bytes, 5, false); // RATIONAL (8 bytes > 4)
        push_u32(&mut corrupt_cmt4_bytes, 3, false);
        push_u32(&mut corrupt_cmt4_bytes, 999_999, false); // invalid offset
        push_u32(&mut corrupt_cmt4_bytes, 0, false);
        let cmt4 = iso_box(b"CMT4", &corrupt_cmt4_bytes);

        let mut uuid_body = CANON_CR3_META_UUID.to_vec();
        uuid_body.extend_from_slice(&cmt1);
        uuid_body.extend_from_slice(&cmt4);
        let uuid_box = iso_box(b"uuid", &uuid_body);
        let moov = iso_box(b"moov", &uuid_box);

        let mut cr3 = Vec::new();
        cr3.extend_from_slice(&ftyp);
        cr3.extend_from_slice(&moov);
        fs::write(&path, &cr3).unwrap();

        let meta = read_embedded_exif_metadata(&path).unwrap();
        assert_eq!(meta.make.as_deref(), Some("Canon"));
    }

    #[test]
    fn get_exif_metadata_blocking_opens_source_once_across_containers() {
        let dir = tempdir().unwrap();

        // JPEG with EXIF
        let jpg_path = dir.path().join("single-open.jpg");
        let mut jpeg = vec![0xff, 0xd8, 0xff, 0xe1];
        let tiff = minimal_tiff();
        let seg_len = (2 + 6 + tiff.len()) as u16;
        jpeg.extend_from_slice(&seg_len.to_be_bytes());
        jpeg.extend_from_slice(b"Exif\0\0");
        jpeg.extend_from_slice(&tiff);
        jpeg.extend_from_slice(&[0xff, 0xd9]);
        fs::write(&jpg_path, &jpeg).unwrap();

        // TIFF/RAW
        let tiff_path = dir.path().join("single-open.dng");
        fs::write(&tiff_path, &tiff).unwrap();

        // RAF with embedded JPEG EXIF
        let raf_path = dir.path().join("single-open.raf");
        let mut raf = vec![0u8; 0x5c];
        raf[..16].copy_from_slice(b"FUJIFILMCCD-RAW ");
        raf[0x54..0x58].copy_from_slice(&(0x5cu32).to_be_bytes());
        raf[0x58..0x5c].copy_from_slice(&(jpeg.len() as u32).to_be_bytes());
        raf.extend_from_slice(&jpeg);
        fs::write(&raf_path, &raf).unwrap();

        for path in [&jpg_path, &tiff_path, &raf_path] {
            let opens_before = image_resource_policy::SOURCE_OPENS.with(|c| c.get());
            let meta = get_exif_metadata_blocking(path.to_string_lossy().to_string()).unwrap();
            let opens_after = image_resource_policy::SOURCE_OPENS.with(|c| c.get());
            assert_eq!(meta.make.as_deref(), Some("Canon"));
            assert_eq!(
                opens_after - opens_before,
                1,
                "expected single ImageSource::open for {}",
                path.display()
            );
        }
    }

    #[test]
    fn rw2_compactor_handles_ifd0_when_child_ifd_precedes_0x002e_and_ignores_0x002e_in_subifd() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("out-of-order.rw2");

        // Build embedded JPEG EXIF with Make = "Panasonic"
        let mut embedded_jpg = vec![0xff, 0xd8, 0xff, 0xe1];
        let tiff = minimal_tiff(); // Make = "Canon"
        embedded_jpg.extend_from_slice(&((2 + 6 + tiff.len()) as u16).to_be_bytes());
        embedded_jpg.extend_from_slice(b"Exif\0\0");
        embedded_jpg.extend_from_slice(&tiff);
        embedded_jpg.extend_from_slice(&[0xff, 0xda, 0x00, 0x08, 0, 0, 0, 0, 0, 0]);
        let jpg_total_len: u32 = 9 * 1024 * 1024;

        // IFD0 has ExifIFD (0x8769) BEFORE 0x002e so self.ifd_count is already > 1 when 0x002e is visited.
        // ExifIFD has an unrelated 0x002e tag that must NOT be treated as JpgFromRaw.
        let mut rw2 = b"II\x55\0\x08\0\0\0".to_vec();
        let ifd0_entries = 2u16;
        let exif_ifd_offset = 8 + 2 + u32::from(ifd0_entries) * 12 + 4; // 38
        let exif_ifd_entries = 2u16;
        let model_offset = exif_ifd_offset + 2 + u32::from(exif_ifd_entries) * 12 + 4; // 68
        let jpg_offset = 128u32;

        // IFD0
        push_u16(&mut rw2, ifd0_entries, false);
        push_u16(&mut rw2, 0x8769, false);
        push_u16(&mut rw2, 4, false);
        push_u32(&mut rw2, 1, false);
        push_u32(&mut rw2, exif_ifd_offset, false);
        push_u16(&mut rw2, 0x002e, false);
        push_u16(&mut rw2, 7, false);
        push_u32(&mut rw2, jpg_total_len, false);
        push_u32(&mut rw2, jpg_offset, false);
        push_u32(&mut rw2, 0, false);

        // ExifIFD (at 38)
        assert_eq!(rw2.len(), exif_ifd_offset as usize);
        push_u16(&mut rw2, exif_ifd_entries, false);
        push_u16(&mut rw2, 0x002e, false);
        push_u16(&mut rw2, 7, false);
        push_u32(&mut rw2, 6, false);
        push_u32(&mut rw2, model_offset, false);
        push_u16(&mut rw2, 0x8827, false);
        push_u16(&mut rw2, 3, false);
        push_u32(&mut rw2, 1, false);
        push_u32(&mut rw2, 320, false);
        push_u32(&mut rw2, 0, false);
        rw2.extend_from_slice(b"CHILD\0");
        rw2.resize(jpg_offset as usize, 0);
        rw2.extend_from_slice(&embedded_jpg);

        let mut file = fs::File::create(&path).unwrap();
        file.write_all(&rw2).unwrap();
        let final_len = u64::from(jpg_offset) + u64::from(jpg_total_len);
        file.set_len(final_len).unwrap();
        file.seek(SeekFrom::Start(final_len - 2)).unwrap();
        file.write_all(&[0xff, 0xd9]).unwrap();
        drop(file);

        let meta = read_embedded_exif_metadata(&path).unwrap();
        assert_eq!(meta.iso, Some(320));
        assert_eq!(meta.make.as_deref(), Some("Canon"));
    }

    #[test]
    fn png_ignores_corrupt_legacy_exif_when_valid_exif_chunk_appears_later() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("corrupt-legacy-before-exif.png");
        image::RgbImage::new(2, 2).save(&path).unwrap();

        // Insert a zTXt chunk with invalid zlib payload under keyword "Raw profile type exif",
        // then insert a valid eXIf chunk AFTER it.
        let mut corrupt_ztxt = b"Raw profile type exif\0\0".to_vec();
        corrupt_ztxt.extend_from_slice(&[0xff, 0x00, 0xfe, 0x01]); // corrupt deflate stream
        write_edit_exif(&path, &edit_exif_fixture()).unwrap();
        insert_png_text(&path, b"zTXt", &corrupt_ztxt);

        // Verify zTXt precedes eXIf in the file.
        let raw = fs::read(&path).unwrap();
        let ztxt_pos = raw.windows(4).position(|w| w == b"zTXt").unwrap();
        let exif_pos = raw.windows(4).position(|w| w == b"eXIf").unwrap();
        assert!(ztxt_pos < exif_pos);

        // Both scan_png_exif and read_edit_exif_with_limit must ignore the corrupt legacy chunk
        // and succeed using the later eXIf chunk.
        assert_eq!(read_embedded_exif_metadata(&path).unwrap().make.as_deref(), Some("CAM"));

        let source =
            image_resource_policy::ImageSource::open(&path, OperationClass::Overwrite).unwrap();
        let edit_meta = read_edit_exif_with_limit(&source, 4096).unwrap().unwrap();
        let parsed = exif::Reader::new().read_raw(edit_meta).unwrap();
        assert_eq!(
            parsed
                .get_field(exif::Tag::Make, exif::In::PRIMARY)
                .unwrap()
                .display_value()
                .to_string(),
            "\"CAM\""
        );
    }
}
