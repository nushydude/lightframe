//! Bounded embedded-JPEG RAW previews (RAF, NEF, CR2, CR3, ARW, DNG, ORF, RW2); never sensor decode or container fallback.
use crate::image_resource_policy::{self, ImageSource, OperationClass};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const HEADER_BYTES: usize = 92;
pub(crate) const MAX_PREVIEW_BYTES: u64 = 32 * 1024 * 1024;

fn validate_jpeg_metadata(
    bytes: &[u8],
    operation: OperationClass,
    checkpoint: &mut impl FnMut() -> Result<(), String>,
) -> Result<usize, String> {
    let limits = image_resource_policy::PolicyLimits::for_operation(operation);
    let mut position = 2usize;
    let mut metadata_bytes = 0u64;
    let mut header_bytes = 0u64;
    let mut entropy = false;
    let mut icc_count = None;
    let mut icc_seen = [false; 256];
    // Independent preflight prevents oversized APP/ICC metadata reaching codec allocation.
    // Entropy bytes are only skipped, not decoded; metadata between progressive scans is
    // included. No recursive TIFF/profile interpretation or metadata decompression occurs.
    for index in 0..65_536 {
        if index % 256 == 0 {
            checkpoint()?;
        }
        if header_bytes > limits.max_metadata_bytes {
            return Err("RAF JPEG header exceeds the scan budget".into());
        }
        if entropy {
            while position < bytes.len() {
                if position.is_multiple_of(65_536) {
                    checkpoint()?;
                }
                if bytes[position] != 0xff {
                    position += 1;
                    continue;
                }
                match bytes.get(position + 1) {
                    Some(0 | 0xd0..=0xd7) => position += 2,
                    Some(0xff) => position += 1,
                    _ => break,
                }
            }
            entropy = false;
        }
        if bytes.get(position) != Some(&0xff) {
            return Err("Invalid RAF JPEG marker".into());
        }
        let marker_start = position;
        while bytes.get(position) == Some(&0xff) {
            position += 1;
            if position - marker_start > limits.max_metadata_bytes as usize {
                return Err("RAF JPEG marker padding exceeds the scan budget".into());
            }
        }
        let marker = *bytes.get(position).ok_or("Truncated RAF JPEG marker")?;
        position += 1;
        header_bytes = header_bytes
            .checked_add((position - marker_start) as u64)
            .ok_or("RAF JPEG header overflows")?;
        if header_bytes > limits.max_metadata_bytes {
            return Err("RAF JPEG header exceeds the scan budget".into());
        }
        if marker == 0xd9 {
            if let Some(count) = icc_count {
                if !(1..=count).all(|part| icc_seen[usize::from(part)]) {
                    return Err("RAF JPEG ICC chunks are incomplete".into());
                }
            }
            return Ok(position);
        }
        if marker == 0x01 {
            continue;
        }
        if marker == 0 || (0xd0..=0xd8).contains(&marker) {
            return Err("Invalid RAF JPEG header marker".into());
        }
        let pair = bytes.get(position..position + 2).ok_or("Truncated RAF JPEG segment")?;
        let length = usize::from(u16::from_be_bytes([pair[0], pair[1]]));
        if length < 2 {
            return Err("Invalid RAF JPEG segment length".into());
        }
        let end = position.checked_add(length).ok_or("RAF JPEG segment overflows")?;
        if end > bytes.len() {
            return Err("Truncated RAF JPEG segment".into());
        }
        header_bytes =
            header_bytes.checked_add(length as u64).ok_or("RAF JPEG header overflows")?;
        if header_bytes > limits.max_metadata_bytes {
            return Err("RAF JPEG header exceeds the scan budget".into());
        }
        if (0xe0..=0xef).contains(&marker) || marker == 0xfe {
            metadata_bytes =
                metadata_bytes.checked_add(length as u64).ok_or("RAF JPEG metadata overflows")?;
            image_resource_policy::validate_metadata_bytes(metadata_bytes, &limits)
                .map_err(|error| error.to_string())?;
        }
        let payload = &bytes[position + 2..end];
        if marker == 0xe2 && payload.starts_with(b"ICC_PROFILE\0") {
            if payload.len() < 14 {
                return Err("RAF JPEG ICC chunk is truncated".into());
            }
            let part = payload[12];
            let count = payload[13];
            if part == 0
                || count == 0
                || part > count
                || icc_seen[usize::from(part)]
                || icc_count.is_some_and(|expected| expected != count)
            {
                return Err("RAF JPEG ICC chunk sequence is invalid".into());
            }
            icc_seen[usize::from(part)] = true;
            icc_count = Some(count);
        }
        position = end;
        if marker == 0xda {
            entropy = true;
        }
    }
    Err("RAF JPEG header exceeds the marker budget".into())
}

pub(crate) fn is_raf(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("raf"))
}

pub(crate) fn is_cr3(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("cr3"))
}

pub(crate) fn is_bounded_raw(path: &Path) -> bool {
    path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "raf" | "nef" | "cr2" | "cr3" | "arw" | "dng" | "orf" | "rw2"
        )
    })
}

const MAX_IFDS: usize = 32;
const MAX_IFD_DEPTH: usize = 8;
const MAX_ENTRIES: usize = 4096;
const MAX_TIFF_READS: usize = 128;

const TIFF_MAGIC_CLASSIC: u16 = 42;
const TIFF_MAGIC_ORF_RO: u16 = 0x4f52;
const TIFF_MAGIC_ORF_RS: u16 = 0x5253;
const TIFF_MAGIC_RW2: u16 = 0x0055;

const MAX_ISOBMFF_BOXES: usize = 256;
const MAX_ISOBMFF_DEPTH: usize = 8;
const CANON_UUID_META: [u8; 16] = [
    0x85, 0xc0, 0xb6, 0x87, 0x82, 0x0f, 0x11, 0xe0, 0x81, 0x11, 0xf4, 0xce, 0x46, 0x2b, 0x6a, 0x48,
];
const CANON_UUID_PREVIEW: [u8; 16] = [
    0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88, 0xb9, 0xfb, 0xb7, 0xdc, 0x40, 0x6e, 0x4d, 0x16,
];

struct TiffReader<'a, R, C> {
    reader: &'a mut R,
    checkpoint: C,
    file_len: u64,
    reads: usize,
    bytes: u64,
    max_bytes: u64,
    little: bool,
}

impl<R: Read + Seek, C: FnMut() -> Result<(), String>> TiffReader<'_, R, C> {
    fn read(&mut self, offset: u64, length: usize) -> Result<Vec<u8>, String> {
        (self.checkpoint)()?;
        let end = offset.checked_add(length as u64).ok_or("TIFF range overflow")?;
        let total = self.bytes.checked_add(length as u64).ok_or("TIFF budget overflow")?;
        if end > self.file_len || self.reads >= MAX_TIFF_READS || total > self.max_bytes {
            return Err("TIFF metadata read/range budget exceeded".into());
        }
        self.reads += 1;
        self.bytes = total;
        self.reader.seek(SeekFrom::Start(offset)).map_err(|_| "TIFF seek failed")?;
        let mut bytes = vec![0; length];
        self.reader.read_exact(&mut bytes).map_err(|_| "TIFF read truncated or changed")?;
        (self.checkpoint)()?;
        Ok(bytes)
    }

    fn u16(&self, bytes: &[u8]) -> u16 {
        let pair = bytes[..2].try_into().unwrap();
        if self.little {
            u16::from_le_bytes(pair)
        } else {
            u16::from_be_bytes(pair)
        }
    }

    fn u32(&self, bytes: &[u8]) -> u32 {
        let quad = bytes[..4].try_into().unwrap();
        if self.little {
            u32::from_le_bytes(quad)
        } else {
            u32::from_be_bytes(quad)
        }
    }
}

#[cfg(test)]
fn read_tiff_preview<R: Read + Seek>(
    reader: &mut R,
    file_len: u64,
    operation: OperationClass,
    checkpoint: impl FnMut() -> Result<(), String>,
) -> Result<Vec<u8>, String> {
    read_tiff_preview_details(reader, file_len, operation, checkpoint).map(|(bytes, _)| bytes)
}

fn validate_preview_range(start: u64, length: u64, file_len: u64) -> Result<(u64, u64), String> {
    if start < 8
        || !(4..=MAX_PREVIEW_BYTES).contains(&length)
        || start.checked_add(length).is_none_or(|end| end > file_len)
    {
        return Err("TIFF JPEG range exceeds supported bounds".into());
    }
    Ok((start, length))
}

fn read_tiff_preview_details<R: Read + Seek>(
    reader: &mut R,
    file_len: u64,
    operation: OperationClass,
    checkpoint: impl FnMut() -> Result<(), String>,
) -> Result<(Vec<u8>, Option<image::metadata::Orientation>), String> {
    let mut tiff = TiffReader {
        reader,
        checkpoint,
        file_len,
        reads: 0,
        bytes: 0,
        max_bytes: image_resource_policy::PolicyLimits::for_operation(operation).max_metadata_bytes,
        little: false,
    };
    let header = tiff.read(0, 8)?;
    tiff.little = match &header[..2] {
        b"II" => true,
        b"MM" => false,
        _ => return Err("Invalid TIFF byte order".into()),
    };
    let magic = tiff.u16(&header[2..]);
    if !matches!(magic, TIFF_MAGIC_CLASSIC | TIFF_MAGIC_ORF_RO | TIFF_MAGIC_ORF_RS | TIFF_MAGIC_RW2)
    {
        return Err(
            "Only classic TIFF or supported RAW containers (NEF/CR2/ARW/DNG/ORF/RW2) are supported"
                .into(),
        );
    }
    let ifd0_offset = u64::from(tiff.u32(&header[4..]));
    let mut pending = vec![(ifd0_offset, 0usize)];
    let mut visited = std::collections::HashSet::new();
    let mut total_entries = 0usize;
    let mut candidates: Vec<(u64, u64, bool)> = Vec::new();
    let mut container_orientation = None;
    while let Some((offset, depth)) = pending.pop() {
        if offset == 0 {
            continue;
        }
        if offset < 8
            || depth > MAX_IFD_DEPTH
            || visited.len() >= MAX_IFDS
            || !visited.insert(offset)
        {
            return Err("TIFF IFD cycle/depth/count budget exceeded".into());
        }
        let count_bytes = tiff.read(offset, 2)?;
        let count = usize::from(tiff.u16(&count_bytes));
        total_entries = total_entries.checked_add(count).ok_or("TIFF entry overflow")?;
        if total_entries > MAX_ENTRIES {
            return Err("TIFF entry budget exceeded".into());
        }
        let length = count
            .checked_mul(12)
            .and_then(|n| n.checked_add(4))
            .ok_or("TIFF directory overflow")?;
        let entries = tiff.read(offset.checked_add(2).ok_or("TIFF offset overflow")?, length)?;
        let mut jpeg_offset = None;
        let mut jpeg_length = None;
        let mut strip_offset = None;
        let mut strip_length = None;
        let mut compression = None;
        for entry in entries[..count * 12].as_chunks::<12>().0 {
            let tag = tiff.u16(entry);
            if !matches!(tag, 46 | 259 | 273 | 274 | 279 | 330 | 513 | 514) {
                continue;
            }
            let kind = tiff.u16(&entry[2..]);
            let values = tiff.u32(&entry[4..]);
            if tag == 46 {
                // Panasonic RW2 JpgFromRaw (0x002e): UNDEFINED byte array at offset.
                if magic == TIFF_MAGIC_RW2 && kind == 7 && values > 4 {
                    let range = validate_preview_range(
                        u64::from(tiff.u32(&entry[8..])),
                        u64::from(values),
                        file_len,
                    )?;
                    candidates.push((range.0, range.1, true));
                }
                continue;
            }
            if tag == 330 {
                if !matches!(kind, 4 | 13) || values == 0 || values as usize > MAX_IFDS {
                    return Err("Unsupported TIFF SubIFD array".into());
                }
                if pending.len() + values as usize > MAX_IFDS {
                    return Err("TIFF link budget exceeded".into());
                }
                if values == 1 {
                    pending.push((u64::from(tiff.u32(&entry[8..])), depth + 1));
                } else {
                    let links = tiff.read(u64::from(tiff.u32(&entry[8..])), values as usize * 4)?;
                    for link in links.as_chunks::<4>().0 {
                        pending.push((u64::from(tiff.u32(link)), depth + 1));
                    }
                }
                continue;
            }
            if matches!(tag, 273 | 279) {
                // Multi-strip raw sensor IFDs are ignored; only single-strip embedded JPEGs qualify.
                if values == 1 && matches!(kind, 3 | 4) {
                    let value = if kind == 3 {
                        u32::from(tiff.u16(&entry[8..]))
                    } else {
                        tiff.u32(&entry[8..])
                    };
                    if tag == 273 {
                        strip_offset = Some(value);
                    } else {
                        strip_length = Some(value);
                    }
                }
                continue;
            }
            if values != 1 || !matches!(kind, 3 | 4) {
                return Err("Unsupported TIFF JPEG tag type/count".into());
            }
            let value =
                if kind == 3 { u32::from(tiff.u16(&entry[8..])) } else { tiff.u32(&entry[8..]) };
            if tag == 274 {
                // IFD0 describes the camera's display transform. It overrides JPEG EXIF once,
                // even when explicitly 1; sibling IFDs and subIFD sensor orientations never override it.
                if offset == ifd0_offset {
                    if value == 0 {
                        continue;
                    }
                    let orientation = u8::try_from(value)
                        .ok()
                        .and_then(image::metadata::Orientation::from_exif)
                        .ok_or("Invalid TIFF orientation")?;
                    if container_orientation.replace(orientation).is_some() {
                        return Err("Duplicate TIFF orientation".into());
                    }
                }
                continue;
            }
            let target = match tag {
                259 => &mut compression,
                513 => &mut jpeg_offset,
                _ => &mut jpeg_length,
            };
            if target.replace(value).is_some() {
                return Err("Duplicate TIFF JPEG tag".into());
            }
        }
        let next = u64::from(tiff.u32(&entries[count * 12..]));
        if next != 0 {
            if pending.len() >= MAX_IFDS {
                return Err("TIFF link budget exceeded".into());
            }
            pending.push((next, depth));
        }
        if let (Some(start), Some(length)) = (jpeg_offset, jpeg_length) {
            let range = validate_preview_range(u64::from(start), u64::from(length), file_len)?;
            candidates.push((range.0, range.1, true));
        } else if jpeg_offset.is_some() || jpeg_length.is_some() {
            return Err("Incomplete TIFF JPEG range".into());
        }
        if let (Some(start), Some(length)) = (strip_offset, strip_length) {
            if matches!(compression, Some(6 | 7)) {
                if let Ok(range) =
                    validate_preview_range(u64::from(start), u64::from(length), file_len)
                {
                    candidates.push((range.0, range.1, false));
                }
            }
        }
    }
    // Compare actual SOF pixel area, then encoded size, without reading candidate payloads.
    // Directory/sensor dimensions are never presented as embedded dimensions.
    let mut best = None;
    for (offset, length, strict) in candidates {
        match tiff_jpeg_area(&mut tiff, offset, length, operation, !strict) {
            Ok(area) => {
                if best
                    .is_none_or(|(old_area, _, old_length)| (area, length) > (old_area, old_length))
                {
                    best = Some((area, offset, length));
                }
            }
            Err(error) if strict => return Err(error),
            Err(_) => {}
        }
    }
    let (_, offset, length) = best.ok_or("No supported embedded JPEG in RAW container")?;
    image_resource_policy::validate_decoder_input_reservation(length, operation)
        .map_err(|e| e.to_string())?;
    (tiff.checkpoint)()?;
    tiff.reader.seek(SeekFrom::Start(offset)).map_err(|_| "TIFF JPEG seek failed")?;
    let mut bytes = vec![0; usize::try_from(length).map_err(|_| "TIFF JPEG too large")?];
    tiff.reader.read_exact(&mut bytes).map_err(|_| "TIFF JPEG truncated or changed")?;
    (tiff.checkpoint)()?;
    if !bytes.starts_with(&[0xff, 0xd8]) {
        return Err("TIFF preview is not a complete JPEG".into());
    }
    let eoi_end = validate_jpeg_metadata(&bytes, operation, &mut tiff.checkpoint)?;
    bytes.truncate(eoi_end);
    Ok((bytes, container_orientation))
}

fn tiff_jpeg_area<R: Read + Seek, C: FnMut() -> Result<(), String>>(
    tiff: &mut TiffReader<'_, R, C>,
    start: u64,
    length: u64,
    operation: OperationClass,
    reject_lossless_sof: bool,
) -> Result<u64, String> {
    let end = start.checked_add(length).ok_or("TIFF JPEG overflow")?;
    if tiff.read(start, 2)? != [0xff, 0xd8] {
        return Err("Invalid TIFF JPEG signature".into());
    }
    let mut position = start + 2;
    for _ in 0..64 {
        if position.checked_add(2).is_none_or(|n| n > end) || position - start > tiff.max_bytes {
            return Err("TIFF JPEG header range exceeded".into());
        }
        let chunk_len = if end - position >= 4 { 4 } else { 2 };
        let header_chunk = tiff.read(position, chunk_len)?;
        if header_chunk[0] != 0xff {
            return Err("Invalid TIFF JPEG marker".into());
        }
        // Skip any repeated 0xFF fill bytes preceding the marker code.
        let mut idx = 1usize;
        let mut marker_code = header_chunk[idx];
        while marker_code == 0xff {
            idx += 1;
            if idx < header_chunk.len() {
                marker_code = header_chunk[idx];
            } else {
                let fill_pos = position + idx as u64;
                if fill_pos >= end || fill_pos - start > tiff.max_bytes {
                    return Err("TIFF JPEG header range exceeded".into());
                }
                marker_code = tiff.read(fill_pos, 1)?[0];
            }
        }
        let after_marker = position + idx as u64 + 1;
        if marker_code == 0xd9 || marker_code == 0xda {
            return Err("Missing TIFF JPEG dimensions".into());
        }
        if matches!(marker_code, 0x01 | 0xd0..=0xd7) {
            position = after_marker;
            continue;
        }
        if marker_code == 0x00 || marker_code == 0xd8 {
            return Err("Invalid TIFF JPEG marker".into());
        }
        let segment = if idx == 1 && header_chunk.len() == 4 {
            u64::from(u16::from_be_bytes([header_chunk[2], header_chunk[3]]))
        } else {
            if after_marker.checked_add(2).is_none_or(|n| n > end) {
                return Err("Truncated TIFF JPEG header".into());
            }
            let len_bytes = tiff.read(after_marker, 2)?;
            u64::from(u16::from_be_bytes([len_bytes[0], len_bytes[1]]))
        };
        if segment < 2 {
            return Err("Invalid TIFF JPEG segment".into());
        }
        let next = after_marker.checked_add(segment).ok_or("TIFF JPEG segment overflow")?;
        if next > end {
            return Err("Truncated TIFF JPEG header".into());
        }
        if reject_lossless_sof && matches!(marker_code, 0xc3 | 0xc7 | 0xcb | 0xcf) {
            return Err("Lossless JPEG sensor strip is not a preview".into());
        }
        if matches!(marker_code, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
            if segment < 8 {
                return Err("Truncated TIFF JPEG SOF".into());
            }
            let dimensions = tiff.read(after_marker + 2, 5)?;
            let height = u32::from(u16::from_be_bytes([dimensions[1], dimensions[2]]));
            let width = u32::from(u16::from_be_bytes([dimensions[3], dimensions[4]]));
            image_resource_policy::validate_dimensions(
                width,
                height,
                &image_resource_policy::PolicyLimits::for_operation(operation),
            )
            .map_err(|e| e.to_string())?;
            return Ok(u64::from(width) * u64::from(height));
        }
        position = next;
    }
    Err("TIFF JPEG marker budget exceeded".into())
}

struct Cr3Reader<'a, R, C> {
    reader: &'a mut R,
    checkpoint: C,
    file_len: u64,
    boxes_visited: usize,
    bytes: u64,
    max_bytes: u64,
}

impl<R: Read + Seek, C: FnMut() -> Result<(), String>> Cr3Reader<'_, R, C> {
    fn read(&mut self, offset: u64, length: usize) -> Result<Vec<u8>, String> {
        (self.checkpoint)()?;
        let end = offset.checked_add(length as u64).ok_or("CR3 range overflow")?;
        let total = self.bytes.checked_add(length as u64).ok_or("CR3 budget overflow")?;
        if end > self.file_len || total > self.max_bytes {
            return Err("CR3 metadata read/range budget exceeded".into());
        }
        self.bytes = total;
        self.reader.seek(SeekFrom::Start(offset)).map_err(|_| "CR3 seek failed")?;
        let mut bytes = vec![0; length];
        self.reader.read_exact(&mut bytes).map_err(|_| "CR3 read truncated or changed")?;
        (self.checkpoint)()?;
        Ok(bytes)
    }

    fn read_box_header(
        &mut self,
        offset: u64,
        container_end: u64,
    ) -> Result<(u64, [u8; 4], u64), String> {
        if self.boxes_visited >= MAX_ISOBMFF_BOXES {
            return Err("CR3 ISOBMFF box count budget exceeded".into());
        }
        self.boxes_visited += 1;
        if offset.checked_add(8).is_none_or(|end| end > container_end) {
            return Err("Truncated CR3 ISOBMFF box header".into());
        }
        let header = self.read(offset, 8)?;
        let size32 = u32::from_be_bytes(header[..4].try_into().unwrap());
        let box_type: [u8; 4] = header[4..8].try_into().unwrap();
        let (box_size, header_len) = match size32 {
            0 => (container_end - offset, 8u64),
            1 => {
                if offset.checked_add(16).is_none_or(|end| end > container_end) {
                    return Err("Truncated CR3 64-bit box size".into());
                }
                let ext = self.read(offset + 8, 8)?;
                (u64::from_be_bytes(ext[..8].try_into().unwrap()), 16u64)
            }
            n => (u64::from(n), 8u64),
        };
        if box_size < header_len
            || offset.checked_add(box_size).is_none_or(|end| end > container_end)
        {
            return Err("Invalid CR3 ISOBMFF box size".into());
        }
        Ok((box_size, box_type, offset + header_len))
    }

    fn parse_cmt1_orientation(
        &mut self,
        payload_start: u64,
        payload_len: u64,
    ) -> Result<Option<image::metadata::Orientation>, String> {
        if payload_len < 8 {
            return Ok(None);
        }
        let header = self.read(payload_start, 8)?;
        let little = match &header[..2] {
            b"II" => true,
            b"MM" => false,
            _ => return Ok(None),
        };
        let read_u16 = |b: &[u8]| {
            let pair: [u8; 2] = b[..2].try_into().unwrap();
            if little {
                u16::from_le_bytes(pair)
            } else {
                u16::from_be_bytes(pair)
            }
        };
        let read_u32 = |b: &[u8]| {
            let quad: [u8; 4] = b[..4].try_into().unwrap();
            if little {
                u32::from_le_bytes(quad)
            } else {
                u32::from_be_bytes(quad)
            }
        };
        if read_u16(&header[2..4]) != TIFF_MAGIC_CLASSIC {
            return Ok(None);
        }
        let ifd0_rel = u64::from(read_u32(&header[4..8]));
        if ifd0_rel < 8 || ifd0_rel.checked_add(2).is_none_or(|end| end > payload_len) {
            return Ok(None);
        }
        let count_bytes = self.read(payload_start + ifd0_rel, 2)?;
        let count = usize::from(read_u16(&count_bytes));
        if count == 0 || count > MAX_ENTRIES {
            return Ok(None);
        }
        let entries_len = count.checked_mul(12).ok_or("CR3 CMT1 directory overflow")?;
        if ifd0_rel
            .checked_add(2)
            .and_then(|o| o.checked_add(entries_len as u64))
            .is_none_or(|end| end > payload_len)
        {
            return Ok(None);
        }
        let entries = self.read(payload_start + ifd0_rel + 2, entries_len)?;
        for entry in entries.as_chunks::<12>().0 {
            let tag = read_u16(entry);
            if tag != 274 {
                continue;
            }
            let kind = read_u16(&entry[2..4]);
            let values = read_u32(&entry[4..8]);
            if values != 1 || !matches!(kind, 3 | 4) {
                continue;
            }
            let value = if kind == 3 {
                u32::from(read_u16(&entry[8..10]))
            } else {
                read_u32(&entry[8..12])
            };
            if let Some(orientation) =
                u8::try_from(value).ok().and_then(image::metadata::Orientation::from_exif)
            {
                return Ok(Some(orientation));
            }
        }
        Ok(None)
    }

    fn walk_boxes(
        &mut self,
        start: u64,
        end: u64,
        depth: usize,
        in_canon_meta: bool,
        candidates: &mut Vec<(u64, u64)>,
        cmt1_orientation: &mut Option<image::metadata::Orientation>,
    ) -> Result<(), String> {
        if depth > MAX_ISOBMFF_DEPTH {
            return Err("CR3 ISOBMFF box depth budget exceeded".into());
        }
        let mut cursor = start;
        while cursor < end {
            let (box_size, box_type, payload_start) = self.read_box_header(cursor, end)?;
            let box_end = cursor + box_size;
            let payload_len = box_end - payload_start;
            match &box_type {
                b"moov" => {
                    self.walk_boxes(
                        payload_start,
                        box_end,
                        depth + 1,
                        false,
                        candidates,
                        cmt1_orientation,
                    )?;
                }
                b"uuid" if payload_len >= 16 => {
                    let uuid = self.read(payload_start, 16)?;
                    if uuid.as_slice() == CANON_UUID_META {
                        self.walk_boxes(
                            payload_start + 16,
                            box_end,
                            depth + 1,
                            true,
                            candidates,
                            cmt1_orientation,
                        )?;
                    } else if uuid.as_slice() == CANON_UUID_PREVIEW {
                        // Top-level Canon preview UUID has an 8-byte header before PRVW child boxes
                        // (or direct child boxes in minimal containers).
                        let child_start = if payload_len >= 24 {
                            let probe = self.read(payload_start + 16, 8)?;
                            if &probe[4..8] == b"PRVW" || &probe[4..8] == b"THMB" {
                                payload_start + 16
                            } else {
                                payload_start + 24
                            }
                        } else {
                            payload_start + 16
                        };
                        if child_start < box_end {
                            self.walk_boxes(
                                child_start,
                                box_end,
                                depth + 1,
                                false,
                                candidates,
                                cmt1_orientation,
                            )?;
                        }
                    }
                }
                b"CMT1" if in_canon_meta && cmt1_orientation.is_none() => {
                    *cmt1_orientation = self.parse_cmt1_orientation(payload_start, payload_len)?;
                }
                b"PRVW" | b"THMB" if payload_len >= 20 => {
                    let header = self.read(payload_start, 18)?;
                    if header[16..18] == [0xff, 0xd8] {
                        let jpeg_start = payload_start + 16;
                        let declared_len = if &box_type == b"PRVW" {
                            u64::from(u32::from_be_bytes(header[12..16].try_into().unwrap()))
                        } else {
                            u64::from(u32::from_be_bytes(header[8..12].try_into().unwrap()))
                        };
                        let available_len = payload_len - 16;
                        let jpeg_len = if declared_len >= 4 && declared_len <= available_len {
                            declared_len
                        } else {
                            available_len
                        };
                        if (4..=MAX_PREVIEW_BYTES).contains(&jpeg_len) {
                            candidates.push((jpeg_start, jpeg_len));
                        }
                    }
                }
                // Never read sensor `mdat` or unrelated boxes; advance by box_size only.
                _ => {}
            }
            cursor = box_end;
        }
        Ok(())
    }
}

#[cfg(test)]
fn read_cr3_preview<R: Read + Seek>(
    reader: &mut R,
    file_len: u64,
    operation: OperationClass,
    checkpoint: impl FnMut() -> Result<(), String>,
) -> Result<Vec<u8>, String> {
    read_cr3_preview_details(reader, file_len, operation, checkpoint).map(|(bytes, _)| bytes)
}

fn read_cr3_preview_details<R: Read + Seek>(
    reader: &mut R,
    file_len: u64,
    operation: OperationClass,
    checkpoint: impl FnMut() -> Result<(), String>,
) -> Result<(Vec<u8>, Option<image::metadata::Orientation>), String> {
    let limits = image_resource_policy::PolicyLimits::for_operation(operation);
    let mut cr3 = Cr3Reader {
        reader,
        checkpoint,
        file_len,
        boxes_visited: 0,
        bytes: 0,
        max_bytes: limits.max_metadata_bytes,
    };
    let (ftyp_size, ftyp_type, ftyp_payload) = cr3.read_box_header(0, file_len)?;
    if &ftyp_type != b"ftyp" {
        return Err("Invalid CR3 signature: missing ftyp box".into());
    }
    let ftyp_len = ftyp_size.saturating_sub(ftyp_payload);
    if !(8..=256).contains(&ftyp_len) {
        return Err("Invalid CR3 ftyp box length".into());
    }
    let ftyp_body = cr3.read(ftyp_payload, ftyp_len as usize)?;
    let is_crx_major = &ftyp_body[..4] == b"crx ";
    let is_crx_compat = ftyp_body.len() >= 12
        && ftyp_body[8..].as_chunks::<4>().0.iter().any(|brand| brand == b"crx ");
    if !is_crx_major && !is_crx_compat {
        return Err("Invalid CR3 ftyp brand: expected crx".into());
    }

    let mut candidates = Vec::new();
    let mut cmt1_orientation = None;
    cr3.walk_boxes(ftyp_size, file_len, 0, false, &mut candidates, &mut cmt1_orientation)?;
    if candidates.is_empty() {
        return Err("No supported embedded JPEG in CR3 container".into());
    }

    // Prefer largest embedded preview by byte length (PRVW > THMB), validating SOF via TiffReader.
    let mut best = None;
    let mut tiff = TiffReader {
        reader: cr3.reader,
        checkpoint: cr3.checkpoint,
        file_len,
        reads: 0,
        bytes: cr3.bytes,
        max_bytes: limits.max_metadata_bytes,
        little: false,
    };
    for (offset, length) in candidates {
        let area = tiff_jpeg_area(&mut tiff, offset, length, operation, true)?;
        if best.is_none_or(|(old_area, _, old_length)| (area, length) > (old_area, old_length)) {
            best = Some((area, offset, length));
        }
    }
    let (_, offset, length) = best.ok_or("No supported embedded JPEG in CR3 container")?;
    image_resource_policy::validate_decoder_input_reservation(length, operation)
        .map_err(|e| e.to_string())?;
    (tiff.checkpoint)()?;
    tiff.reader.seek(SeekFrom::Start(offset)).map_err(|_| "CR3 JPEG seek failed")?;
    let mut bytes = vec![0; usize::try_from(length).map_err(|_| "CR3 JPEG too large")?];
    tiff.reader.read_exact(&mut bytes).map_err(|_| "CR3 JPEG truncated or changed")?;
    (tiff.checkpoint)()?;
    if !bytes.starts_with(&[0xff, 0xd8]) {
        return Err("CR3 preview is not a complete JPEG".into());
    }
    let eoi_end = validate_jpeg_metadata(&bytes, operation, &mut tiff.checkpoint)?;
    bytes.truncate(eoi_end);
    Ok((bytes, cmt1_orientation))
}

fn checked_range(offset: u64, length: u64, file_len: u64) -> Result<usize, String> {
    if offset < HEADER_BYTES as u64 || !(4..=MAX_PREVIEW_BYTES).contains(&length) {
        return Err("RAF embedded JPEG range exceeds supported bounds".into());
    }
    let end = offset.checked_add(length).ok_or("RAF embedded JPEG range overflows")?;
    if end > file_len {
        return Err("RAF embedded JPEG range is truncated".into());
    }
    usize::try_from(length).map_err(|_| "RAF embedded JPEG is too large for this platform".into())
}

fn read_preview<R: Read + Seek>(
    reader: &mut R,
    file_len: u64,
    operation: OperationClass,
    mut checkpoint: impl FnMut() -> Result<(), String>,
) -> Result<Vec<u8>, String> {
    checkpoint()?;
    let mut header = [0; HEADER_BYTES];
    reader.read_exact(&mut header).map_err(|_| "RAF header is truncated")?;
    if &header[..16] != b"FUJIFILMCCD-RAW " {
        return Err("Invalid RAF signature".into());
    }
    let offset = u64::from(u32::from_be_bytes(header[84..88].try_into().unwrap()));
    let length = u64::from(u32::from_be_bytes(header[88..92].try_into().unwrap()));
    let capacity = checked_range(offset, length, file_len)?;
    image_resource_policy::validate_decoder_input_reservation(length, operation)
        .map_err(|error| error.to_string())?;
    checkpoint()?;
    reader.seek(SeekFrom::Start(offset)).map_err(|_| "Unable to seek RAF preview")?;
    // Exactly one capped range is allocated. No prefix growth, candidate scan, or read-ahead.
    let mut bytes = vec![0; capacity];
    reader.read_exact(&mut bytes).map_err(|_| "RAF embedded JPEG is truncated or changed")?;
    checkpoint()?;
    if !bytes.starts_with(&[0xff, 0xd8]) {
        return Err("RAF preview is not a complete JPEG".into());
    }
    let eoi_end = validate_jpeg_metadata(&bytes, operation, &mut checkpoint)?;
    bytes.truncate(eoi_end);
    Ok(bytes)
}

#[cfg(test)]
pub(crate) fn embedded_jpeg(path: &Path, operation: OperationClass) -> Result<Vec<u8>, String> {
    embedded_preview(path, operation).map(|(bytes, _)| bytes)
}

pub(crate) fn embedded_preview(
    path: &Path,
    operation: OperationClass,
) -> Result<(Vec<u8>, Option<image::metadata::Orientation>), String> {
    if !is_bounded_raw(path) {
        return Err(
            "Bounded RAW preview supports RAF, NEF, CR2, CR3, ARW, DNG, ORF, and RW2 only".into()
        );
    }
    crate::media_executor::checkpoint()?;
    let source = ImageSource::open(path, operation).map_err(|error| error.to_string())?;
    embedded_preview_from_source(path, &source, operation)
}

pub(crate) fn embedded_preview_from_source(
    path: &Path,
    source: &ImageSource,
    operation: OperationClass,
) -> Result<(Vec<u8>, Option<image::metadata::Orientation>), String> {
    if !is_bounded_raw(path) {
        return Err(
            "Bounded RAW preview supports RAF, NEF, CR2, CR3, ARW, DNG, ORF, and RW2 only".into()
        );
    }
    crate::media_executor::checkpoint()?;
    // Bypass BufReader so its read-ahead cannot read bytes outside the admitted ranges.
    let mut reader = source.reader().map_err(|error| error.to_string())?.into_inner();
    // Always run fast cancellation checks at every checkpoint, while throttling OS stat()
    // source-identity checks to avoid hundreds of redundant metadata syscalls per RAW file.
    // The final `source.validate_unchanged()` below always verifies the full snapshot before
    // returning extracted bytes.
    let mut checkpoint_calls: u32 = 0;
    let mut last_validated = std::time::Instant::now();
    let checkpoint = || {
        crate::media_executor::checkpoint()?;
        checkpoint_calls = checkpoint_calls.wrapping_add(1);
        if checkpoint_calls.is_multiple_of(64)
            || last_validated.elapsed() >= std::time::Duration::from_millis(50)
        {
            source.validate_unchanged().map_err(|error| error.to_string())?;
            last_validated = std::time::Instant::now();
        }
        Ok(())
    };
    let result = (if is_raf(path) {
        read_preview(&mut reader, source.encoded_len(), operation, checkpoint)
            .map(|bytes| (bytes, None))
    } else if is_cr3(path) {
        read_cr3_preview_details(&mut reader, source.encoded_len(), operation, checkpoint)
    } else {
        read_tiff_preview_details(&mut reader, source.encoded_len(), operation, checkpoint)
    })
    .and_then(|preview| {
        crate::media_executor::checkpoint()?;
        source.validate_unchanged().map_err(|error| error.to_string())?;
        Ok(preview)
    });
    if let Err(error) = &result {
        image_resource_policy::record_rejection(operation);
        crate::logging::warn!("raw_preview", "Bounded RAW preview rejected: {error}");
    }
    result
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::io::Cursor;

    pub(crate) fn pinned_nef() -> std::path::PathBuf {
        let path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../test-corpus/fixtures/nikon-d70s-v1.nef");
        let bytes = std::fs::read(&path).expect("required tiff-nikon-d70s-v1 must exist");
        assert_eq!(bytes.len(), 5_193_213);
        assert_eq!(
            Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect::<String>(),
            "6c46f9854033e7623ebbb5de8c951df6762ca44f05d45035ccc5cb7e9f4e5692"
        );
        path
    }

    pub(crate) fn tiff_container(jpeg: &[u8], little: bool) -> Vec<u8> {
        let word = |v: u16| if little { v.to_le_bytes() } else { v.to_be_bytes() };
        let long = |v: u32| if little { v.to_le_bytes() } else { v.to_be_bytes() };
        let mut bytes = Vec::from(if little { *b"II" } else { *b"MM" });
        bytes.extend(word(42));
        bytes.extend(long(8));
        bytes.extend(word(3));
        for (tag, value) in [(259, 6), (513, 50), (514, jpeg.len() as u32)] {
            bytes.extend(word(tag));
            bytes.extend(word(4));
            bytes.extend(long(1));
            bytes.extend(long(value));
        }
        bytes.extend(long(0));
        bytes.extend(jpeg);
        bytes
    }

    fn parse_tiff(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
        let length = bytes.len() as u64;
        read_tiff_preview(&mut Cursor::new(bytes), length, OperationClass::Preview, || Ok(()))
    }

    #[test]
    fn tiff_family_bounded_native_exact_range_and_endian() {
        let bytes = std::fs::read(pinned_nef()).unwrap();
        let expected = bytes[131_072..848_660].to_vec();
        let mut traced = TracedReader { inner: Cursor::new(bytes), reads: vec![] };
        assert_eq!(
            read_tiff_preview(&mut traced, 5_193_213, OperationClass::Preview, || Ok(())).unwrap(),
            expected
        );
        assert_eq!(traced.reads.last(), Some(&(131_072, 717_588)));
        assert!(traced.reads.len() <= MAX_TIFF_READS + 1);
        assert!(
            traced.reads[..traced.reads.len() - 1].iter().map(|(_, n)| n).sum::<usize>() < 2048
        );
        for little in [false, true] {
            assert_eq!(parse_tiff(tiff_container(&expected, little)).unwrap(), expected);
        }
    }

    #[test]
    fn tiff_family_bounded_rejects_malformed_and_fixed_seed_extents() {
        let mut output = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(image::RgbImage::new(64, 32))
            .write_to(&mut output, image::ImageFormat::Jpeg)
            .unwrap();
        let jpeg = output.into_inner();
        let good = tiff_container(&jpeg, true);
        assert_eq!(parse_tiff(good.clone()).unwrap(), jpeg);
        for end in 0..good.len() {
            assert!(parse_tiff(good[..end].to_vec()).is_err());
        }
        for (start, bytes, expected_error) in [
            (2, 43u16.to_le_bytes().to_vec(), "Only classic TIFF"), // magic only; IFD offset stays valid
            (4, u32::MAX.to_le_bytes().to_vec(), "metadata read/range budget"),
            (8, u16::MAX.to_le_bytes().to_vec(), "entry budget"),
            (46, 8u32.to_le_bytes().to_vec(), "IFD cycle/depth/count"),
            (30, u32::MAX.to_le_bytes().to_vec(), "JPEG range exceeds"),
            (42, (MAX_PREVIEW_BYTES as u32 + 1).to_le_bytes().to_vec(), "JPEG range exceeds"),
        ] {
            let mut bad = good.clone();
            bad[start..start + bytes.len()].copy_from_slice(&bytes);
            let mut traced = TracedReader { inner: Cursor::new(bad), reads: vec![] };
            let error =
                read_tiff_preview(&mut traced, good.len() as u64, OperationClass::Preview, || {
                    Ok(())
                })
                .unwrap_err();
            assert!(error.contains(expected_error), "offset {start}: {error}");
            assert!(traced.reads.iter().all(|(_, n)| *n <= 40));
        }
        assert!(parse_tiff(tiff_container(b"not JPEG", false))
            .unwrap_err()
            .contains("Invalid TIFF JPEG signature"));
        let mut seed = 0x69f1_2345u32;
        for _ in 0..1024 {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let mut bad = good.clone();
            bad[30..34].copy_from_slice(&seed.to_le_bytes());
            bad[42..46].copy_from_slice(&seed.rotate_left(13).to_le_bytes());
            let mut traced = TracedReader { inner: Cursor::new(bad), reads: vec![] };
            let error =
                read_tiff_preview(&mut traced, good.len() as u64, OperationClass::Preview, || {
                    Ok(())
                })
                .unwrap_err();
            assert!(error.contains("JPEG range exceeds"), "seed {seed}: {error}");
            assert!(traced.reads.iter().all(|(_, n)| *n <= 40));
        }
    }

    #[test]
    fn tiff_family_bounded_cancellation_and_unsupported_families() {
        let mut output = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(image::RgbImage::new(320, 160))
            .write_to(&mut output, image::ImageFormat::Jpeg)
            .unwrap();
        let jpeg = output.into_inner();
        let bytes = tiff_container(&jpeg, false);
        let mut baseline = TracedReader { inner: Cursor::new(bytes.clone()), reads: vec![] };
        let mut checkpoint_count = 0;
        assert_eq!(
            read_tiff_preview(&mut baseline, bytes.len() as u64, OperationClass::Preview, || {
                checkpoint_count += 1;
                Ok(())
            })
            .unwrap(),
            jpeg
        );
        assert_eq!(baseline.reads.last(), Some(&(50, jpeg.len())));
        assert!(baseline.reads.len() <= MAX_TIFF_READS + 1);
        // A successful baseline proves every injected failure belongs to a reachable checkpoint,
        // including the selected payload read and the subsequent JPEG metadata preflight.
        for sentinel in ["injected cancellation", "injected source change"] {
            for stop in 0..checkpoint_count {
                let mut calls = 0;
                let mut traced = TracedReader { inner: Cursor::new(bytes.clone()), reads: vec![] };
                let result = read_tiff_preview(
                    &mut traced,
                    bytes.len() as u64,
                    OperationClass::Preview,
                    || {
                        calls += 1;
                        if calls > stop {
                            Err(sentinel.into())
                        } else {
                            Ok(())
                        }
                    },
                );
                assert_eq!(result.unwrap_err(), sentinel, "checkpoint {stop}");
                assert_eq!(calls, stop + 1);
                assert!(traced.reads.len() <= baseline.reads.len());
                assert_eq!(traced.reads, baseline.reads[..traced.reads.len()]);
                if stop == checkpoint_count - 1 {
                    assert_eq!(traced.reads.last(), Some(&(50, jpeg.len())));
                }
            }
        }
        for ext in ["nrw", "srf", "sr2", "pef", "srw", "tiff", "jpg"] {
            let path = std::path::PathBuf::from(format!("fixture.{ext}"));
            assert!(!is_bounded_raw(&path));
            assert!(embedded_jpeg(&path, OperationClass::Preview)
                .unwrap_err()
                .contains("Bounded RAW preview supports"));
        }
        for ext in ["raf", "nef", "cr2", "cr3", "arw", "dng", "orf", "rw2"] {
            let path = std::path::PathBuf::from(format!("fixture.{ext}"));
            assert!(is_bounded_raw(&path), "expected {ext} to be bounded RAW");
        }
    }

    #[test]
    fn tiff_family_bounded_directory_and_read_budgets_before_allocation() {
        // A flat next-IFD chain exceeding MAX_IFDS fails the count budget without reading image data.
        let mut chain = b"II\x2a\x00\x08\x00\x00\x00".to_vec();
        for n in 0..=(MAX_IFDS as u32) {
            chain.extend(0u16.to_le_bytes());
            chain.extend(if n == MAX_IFDS as u32 { 0 } else { 8 + (n + 1) * 6 }.to_le_bytes());
        }
        assert!(parse_tiff(chain).unwrap_err().contains("cycle/depth/count"));
        // A nested SubIFD chain exceeding MAX_IFD_DEPTH fails the depth cap.
        let mut nested = b"II\x2a\x00\x08\x00\x00\x00".to_vec();
        for n in 0..=(MAX_IFD_DEPTH as u32 + 1) {
            let next_offset = 8 + (n + 1) * 18;
            nested.extend(1u16.to_le_bytes());
            nested.extend(330u16.to_le_bytes());
            nested.extend(13u16.to_le_bytes()); // Type 13 (IFD)
            nested.extend(1u32.to_le_bytes());
            nested
                .extend(if n == MAX_IFD_DEPTH as u32 + 1 { 0 } else { next_offset }.to_le_bytes());
            nested.extend(0u32.to_le_bytes());
        }
        assert!(parse_tiff(nested).unwrap_err().contains("depth"));
        let mut array = tiff_container(&[0xff, 0xd8, 0xff, 0xd9], true);
        array[10..12].copy_from_slice(&330u16.to_le_bytes());
        array[14..18].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(parse_tiff(array).unwrap_err().contains("SubIFD"));
        let mut source = TracedReader { inner: Cursor::new(vec![0; 8]), reads: vec![] };
        let mut tiff = TiffReader {
            reader: &mut source,
            checkpoint: || Ok(()),
            file_len: 8,
            reads: 0,
            bytes: 0,
            max_bytes: 8,
            little: true,
        };
        assert!(tiff.read(u64::MAX, 8).is_err());
        assert!(tiff.read(0, 9).is_err());
        assert!(tiff.read(0, usize::MAX).is_err());
        assert!(tiff.read(0, 8).is_ok());
        assert!(tiff.read(0, 1).is_err());
        tiff.bytes = 0;
        tiff.reads = MAX_TIFF_READS;
        assert!(tiff.read(0, 1).is_err());
        assert_eq!(source.reads, [(0, 8)]);
    }

    #[test]
    fn tiff_family_bounded_missing_duplicate_profile_and_source_admission() {
        let mut missing = tiff_container(&[0xff, 0xd8, 0xff, 0xd9], true);
        missing[18..22].copy_from_slice(&1u32.to_le_bytes()); // uncompressed strip is never a JPEG candidate
        missing[22..24].copy_from_slice(&273u16.to_le_bytes());
        missing[34..36].copy_from_slice(&279u16.to_le_bytes());
        assert!(parse_tiff(missing).unwrap_err().contains("No supported embedded JPEG"));
        let mut duplicate = tiff_container(&[0xff, 0xd8, 0xff, 0xd9], true);
        duplicate[34..36].copy_from_slice(&513u16.to_le_bytes());
        assert!(parse_tiff(duplicate).unwrap_err().contains("Duplicate"));
        // Unsupported outer ICC extents are ignored, not allocated or used for output colour.
        let mut bytes = std::fs::read(pinned_nef()).unwrap();
        bytes[10..12].copy_from_slice(&34675u16.to_be_bytes());
        bytes[12..14].copy_from_slice(&7u16.to_be_bytes());
        bytes[14..18].copy_from_slice(&u32::MAX.to_be_bytes());
        bytes[18..22].copy_from_slice(&u32::MAX.to_be_bytes());
        assert_eq!(parse_tiff(bytes).unwrap().len(), 717_588);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("huge.nef");
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(
            image_resource_policy::PolicyLimits::for_operation(OperationClass::Preview)
                .max_input_bytes
                + 1,
        )
        .unwrap();
        drop(file);
        assert!(embedded_jpeg(&path, OperationClass::Preview).is_err());
    }

    #[test]
    fn tiff_family_bounded_candidate_selection_uses_pixels_before_encoded_size() {
        fn jpeg(width: u32, height: u32) -> Vec<u8> {
            let mut output = Cursor::new(Vec::new());
            image::DynamicImage::ImageRgb8(image::RgbImage::new(width, height))
                .write_to(&mut output, image::ImageFormat::Jpeg)
                .unwrap();
            output.into_inner()
        }
        let large = jpeg(64, 32);
        let mut small = jpeg(2, 2);
        // A small image has a much larger COM segment; encoded size must not win.
        small.splice(2..2, [vec![0xff, 0xfe, 0x10, 0x02], vec![0; 4096]].concat());
        assert!(small.len() > large.len());
        let mut bytes = tiff_container(&small, true);
        let next = bytes.len() as u32;
        bytes[46..50].copy_from_slice(&next.to_le_bytes());
        let mut second = tiff_container(&large, true);
        second[30..34].copy_from_slice(&(next + 42).to_le_bytes());
        bytes.extend_from_slice(&second[8..]);
        assert_eq!(parse_tiff(bytes).unwrap(), large);
    }

    pub(crate) fn pinned_raf() -> std::path::PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../test-corpus/fixtures/finepix-s5000-v1.raf");
        let bytes = std::fs::read(&path).expect("required raf-finepix-s5000-v1 must exist");
        assert_eq!(bytes.len(), 6_851_240);
        assert_eq!(
            Sha256::digest(&bytes).iter().map(|byte| format!("{byte:02x}")).collect::<String>(),
            "dabd5e74521a6980156be9fd4b88d0c37b0fe4d0e0e6f5c12db8cffff1b76297"
        );
        path
    }

    pub(crate) fn container(jpeg: &[u8]) -> Vec<u8> {
        let mut bytes = vec![0; HEADER_BYTES];
        bytes[..16].copy_from_slice(b"FUJIFILMCCD-RAW ");
        bytes[84..88].copy_from_slice(&(HEADER_BYTES as u32).to_be_bytes());
        bytes[88..92].copy_from_slice(&(jpeg.len() as u32).to_be_bytes());
        bytes.extend_from_slice(jpeg);
        bytes
    }

    struct TracedReader {
        inner: Cursor<Vec<u8>>,
        reads: Vec<(u64, usize)>,
    }
    impl Read for TracedReader {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            self.reads.push((self.inner.position(), buffer.len()));
            self.inner.read(buffer)
        }
    }
    impl Seek for TracedReader {
        fn seek(&mut self, position: SeekFrom) -> std::io::Result<u64> {
            self.inner.seek(position)
        }
    }

    #[test]
    fn raf_bounded_pinned_preview_exact_ranges() {
        let path = pinned_raf();
        let bytes = std::fs::read(path).unwrap();
        let offset = u32::from_be_bytes(bytes[84..88].try_into().unwrap()) as u64;
        let length = u32::from_be_bytes(bytes[88..92].try_into().unwrap()) as usize;
        let mut source = TracedReader { inner: Cursor::new(bytes), reads: vec![] };
        let preview =
            read_preview(&mut source, 6_851_240, OperationClass::Preview, || Ok(())).unwrap();
        assert_eq!(source.reads, [(0, HEADER_BYTES), (offset, length)]);
        assert_eq!(
            image::load_from_memory_with_format(&preview, image::ImageFormat::Jpeg)
                .unwrap()
                .width(),
            1280
        );
    }

    #[test]
    fn raf_bounded_generated_offset_length_pairs_never_allocate_declared_extents() {
        let values = [0, 1, 91, 92, 93, 96, 128, MAX_PREVIEW_BYTES, u32::MAX as u64, u64::MAX];
        for offset in values {
            for length in values {
                let admitted = checked_range(offset, length, 1024).is_ok();
                let expected = offset >= 92
                    && (4..=MAX_PREVIEW_BYTES).contains(&length)
                    && offset.checked_add(length).is_some_and(|end| end <= 1024);
                assert_eq!(admitted, expected, "{offset}/{length}");
            }
        }
        for (offset, length) in [(u32::MAX, u32::MAX), (92, u32::MAX), (0, 4), (92, 0), (92, 5)] {
            let mut bytes = container(&[0xff, 0xd8, 0xff, 0xd9]);
            bytes[84..88].copy_from_slice(&offset.to_be_bytes());
            bytes[88..92].copy_from_slice(&length.to_be_bytes());
            let mut source = TracedReader { inner: Cursor::new(bytes), reads: vec![] };
            assert!(read_preview(&mut source, 96, OperationClass::Preview, || Ok(())).is_err());
            assert_eq!(source.reads, [(0, HEADER_BYTES)]);
        }
    }

    #[test]
    fn raf_bounded_cancel_before_header_or_allocation_and_changed_source() {
        for fail_at in 0..3 {
            let mut source = TracedReader {
                inner: Cursor::new(container(&[0xff, 0xd8, 0xff, 0xd9])),
                reads: vec![],
            };
            let mut stage = 0;
            let result = read_preview(&mut source, 96, OperationClass::Preview, || {
                let current = stage;
                stage += 1;
                if current == fail_at {
                    Err("injected cancel/source changed".into())
                } else {
                    Ok(())
                }
            });
            assert!(result.is_err());
            assert_eq!(source.reads.len(), fail_at);
        }
    }

    #[test]
    fn raf_bounded_rejects_bad_missing_truncated_and_ignores_other_candidates() {
        let good = [0xff, 0xd8, 0xff, 0xd9];
        for bytes in [
            vec![],
            vec![0; 92],
            container(&[]),
            container(b"not JPEG"),
            container(&[0xff, 0xd8, 0, 0]),
        ] {
            let len = bytes.len() as u64;
            assert!(read_preview(&mut Cursor::new(bytes), len, OperationClass::Preview, || Ok(()))
                .is_err());
        }
        let mut bytes = container(&good);
        bytes.extend_from_slice(&good); // A decoy is never scanned or selected.
        bytes.extend_from_slice(b"FUJIFILMCCD-RAW \0");
        let mut source = TracedReader { inner: Cursor::new(bytes), reads: vec![] };
        assert_eq!(
            read_preview(&mut source, 116, OperationClass::Preview, || Ok(())).unwrap(),
            good
        );
        assert_eq!(source.reads, [(0, 92), (92, 4)]);
        let mut truncated = container(&good);
        truncated.pop();
        assert!(read_preview(&mut Cursor::new(truncated), 96, OperationClass::Preview, || Ok(()))
            .is_err());
    }

    #[test]
    fn raf_bounded_wrong_extension_and_file_limit_and_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let wrong = dir.path().join("wrong.nef");
        std::fs::write(&wrong, container(&[0xff, 0xd8, 0xff, 0xd9])).unwrap();
        assert!(embedded_jpeg(&wrong, OperationClass::Preview).is_err());
        let path = dir.path().join("huge.raf");
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(
            image_resource_policy::PolicyLimits::for_operation(OperationClass::Preview)
                .max_input_bytes
                + 1,
        )
        .unwrap();
        drop(file);
        assert!(embedded_jpeg(&path, OperationClass::Preview).is_err());
        let source = ImageSource::open(&wrong, OperationClass::Preview).unwrap();
        #[cfg(windows)]
        assert!(std::fs::write(&wrong, b"changed").is_err());
        drop(source);
        // The admitted source's path vanishing or being replaced is rejected deterministically.
        std::fs::write(&wrong, b"changed").unwrap();
        let source = ImageSource::open(&wrong, OperationClass::Preview).unwrap();
        #[cfg(not(windows))]
        {
            std::fs::write(&wrong, b"changed source length").unwrap();
            assert!(source.validate_unchanged().is_err());
        }
        #[cfg(windows)]
        assert!(source.validate_unchanged().is_ok());
    }

    #[test]
    fn raf_bounded_metadata_caps_malformed_icc_and_progressive_interscan_segments() {
        fn segment(bytes: &mut Vec<u8>, marker: u8, payload: &[u8]) {
            bytes.extend_from_slice(&[0xff, marker]);
            bytes.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
            bytes.extend_from_slice(payload);
        }
        for payload in [
            b"ICC_PROFILE\0".as_slice(),
            b"ICC_PROFILE\0\x00\x01data",
            b"ICC_PROFILE\0\x01\x02data",
        ] {
            let mut jpeg = vec![0xff, 0xd8];
            segment(&mut jpeg, 0xe2, payload);
            jpeg.extend_from_slice(&[0xff, 0xd9]);
            assert!(validate_jpeg_metadata(&jpeg, OperationClass::Preview, &mut || Ok(())).is_err());
        }
        let mut jpeg = vec![0xff, 0xd8];
        segment(&mut jpeg, 0xda, &[1, 1, 0, 0, 63, 0]);
        jpeg.extend_from_slice(&[0x11, 0xff, 0, 0x22, 0xff, 0xd0]);
        segment(&mut jpeg, 0xe2, b"ICC_PROFILE\0\x01\x02missing chunk");
        jpeg.extend_from_slice(&[0xff, 0xd9]);
        assert!(validate_jpeg_metadata(&jpeg, OperationClass::Preview, &mut || Ok(())).is_err());
        let payload = vec![0; 65_533];
        let mut jpeg = vec![0xff, 0xd8];
        for _ in 0..129 {
            segment(&mut jpeg, 0xe1, &payload);
        }
        jpeg.extend_from_slice(&[0xff, 0xd9]);
        assert!(validate_jpeg_metadata(&jpeg, OperationClass::Preview, &mut || Ok(())).is_err());
        assert!(validate_jpeg_metadata(
            &[0xff, 0xd8, 0xff, 0xe1, 0, 1, 0xff, 0xd9],
            OperationClass::Preview,
            &mut || Ok(())
        )
        .is_err());
    }

    fn make_test_jpeg(width: u32, height: u32) -> Vec<u8> {
        let mut output = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(image::RgbImage::new(width, height))
            .write_to(&mut output, image::ImageFormat::Jpeg)
            .unwrap();
        output.into_inner()
    }

    fn make_strip_tiff_container(jpeg: &[u8], compression: u32, magic: u16) -> Vec<u8> {
        let mut bytes = Vec::from(*b"II");
        bytes.extend(magic.to_le_bytes());
        bytes.extend(8u32.to_le_bytes());
        bytes.extend(3u16.to_le_bytes());
        for (tag, value) in [(259u16, compression), (273, 50), (279, jpeg.len() as u32)] {
            bytes.extend(tag.to_le_bytes());
            bytes.extend(4u16.to_le_bytes());
            bytes.extend(1u32.to_le_bytes());
            bytes.extend(value.to_le_bytes());
        }
        bytes.extend(0u32.to_le_bytes());
        bytes.extend(jpeg);
        bytes
    }

    fn make_rw2_container(jpeg: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::from(*b"II");
        bytes.extend(TIFF_MAGIC_RW2.to_le_bytes());
        bytes.extend(8u32.to_le_bytes());
        bytes.extend(1u16.to_le_bytes());
        // Tag 0x002e (46), UNDEFINED (7), count = jpeg.len(), offset = 26
        bytes.extend(46u16.to_le_bytes());
        bytes.extend(7u16.to_le_bytes());
        bytes.extend((jpeg.len() as u32).to_le_bytes());
        bytes.extend(26u32.to_le_bytes());
        bytes.extend(0u32.to_le_bytes());
        bytes.extend(jpeg);
        bytes
    }

    fn make_box(box_type: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend(((8 + payload.len()) as u32).to_be_bytes());
        out.extend(box_type);
        out.extend(payload);
        out
    }

    fn make_cr3_container(prvw_jpeg: Option<&[u8]>, thmb_jpeg: Option<&[u8]>) -> Vec<u8> {
        let mut ftyp_payload = Vec::new();
        ftyp_payload.extend(b"crx ");
        ftyp_payload.extend(1u32.to_be_bytes());
        ftyp_payload.extend(b"crx isom");
        let mut out = make_box(b"ftyp", &ftyp_payload);

        let mut moov_children = Vec::new();
        if let Some(thmb) = thmb_jpeg {
            let mut thmb_payload = vec![0u8; 16];
            thmb_payload[8..12].copy_from_slice(&(thmb.len() as u32).to_be_bytes());
            thmb_payload.extend(thmb);
            let thmb_box = make_box(b"THMB", &thmb_payload);
            let mut uuid_payload = CANON_UUID_META.to_vec();
            uuid_payload.extend(thmb_box);
            moov_children.extend(make_box(b"uuid", &uuid_payload));
        }
        if let Some(prvw) = prvw_jpeg {
            let mut prvw_payload = vec![0u8; 16];
            prvw_payload[12..16].copy_from_slice(&(prvw.len() as u32).to_be_bytes());
            prvw_payload.extend(prvw);
            let prvw_box = make_box(b"PRVW", &prvw_payload);
            let mut uuid_payload = CANON_UUID_PREVIEW.to_vec();
            uuid_payload.extend([0u8; 8]);
            uuid_payload.extend(prvw_box);
            out.extend(make_box(b"uuid", &uuid_payload));
        }
        out.extend(make_box(b"moov", &moov_children));
        // Large sensor mdat box that must be skipped without reading its payload.
        out.extend(make_box(b"mdat", &vec![0xaa; 4096]));
        out
    }

    #[test]
    fn expanded_raw_cr2_dng_arw_orf_rw2_bounded_extraction() {
        let dir = tempfile::tempdir().unwrap();
        let jpeg = make_test_jpeg(80, 60);

        // CR2 / DNG / ARW via single-strip JPEG compression 6 and 7
        for (ext, compression) in [("cr2", 6u32), ("dng", 7u32), ("arw", 6u32)] {
            let bytes = make_strip_tiff_container(&jpeg, compression, TIFF_MAGIC_CLASSIC);
            let path = dir.path().join(format!("sample.{ext}"));
            std::fs::write(&path, &bytes).unwrap();
            assert_eq!(embedded_jpeg(&path, OperationClass::Preview).unwrap(), jpeg);
        }

        // Olympus ORF ("RO" and "RS" magic)
        for (idx, magic) in [TIFF_MAGIC_ORF_RO, TIFF_MAGIC_ORF_RS].into_iter().enumerate() {
            let bytes = make_strip_tiff_container(&jpeg, 6, magic);
            let path = dir.path().join(format!("olympus_{idx}.orf"));
            std::fs::write(&path, &bytes).unwrap();
            assert_eq!(embedded_jpeg(&path, OperationClass::Preview).unwrap(), jpeg);
        }

        // Panasonic RW2 (magic 0x0055 + tag 0x002e JpgFromRaw)
        let rw2_bytes = make_rw2_container(&jpeg);
        let rw2_path = dir.path().join("panasonic.rw2");
        std::fs::write(&rw2_path, &rw2_bytes).unwrap();
        assert_eq!(embedded_jpeg(&rw2_path, OperationClass::Preview).unwrap(), jpeg);
    }

    #[test]
    fn expanded_raw_cr3_bounded_extraction_skips_mdat_and_enforces_budgets() {
        let dir = tempfile::tempdir().unwrap();
        let small = make_test_jpeg(32, 24);
        let large = make_test_jpeg(96, 64);

        let cr3_bytes = make_cr3_container(Some(&large), Some(&small));
        let cr3_path = dir.path().join("canon.cr3");
        std::fs::write(&cr3_path, &cr3_bytes).unwrap();
        // Selects larger PRVW over THMB
        assert_eq!(embedded_jpeg(&cr3_path, OperationClass::Preview).unwrap(), large);

        // Verify mdat payload is never read
        let mut traced = TracedReader { inner: Cursor::new(cr3_bytes.clone()), reads: vec![] };
        let extracted =
            read_cr3_preview(&mut traced, cr3_bytes.len() as u64, OperationClass::Preview, || {
                Ok(())
            })
            .unwrap();
        assert_eq!(extracted, large);
        let mdat_start = (cr3_bytes.len() - 4096) as u64;
        assert!(traced.reads.iter().all(|(pos, len)| *pos + *len as u64 <= mdat_start));

        // Falls back to THMB when PRVW is absent
        let thmb_only = make_cr3_container(None, Some(&small));
        assert_eq!(
            read_cr3_preview(
                &mut Cursor::new(thmb_only.clone()),
                thmb_only.len() as u64,
                OperationClass::Preview,
                || Ok(())
            )
            .unwrap(),
            small
        );

        // Rejects non-CR3 ftyp brand
        let bad_brand = make_box(b"ftyp", b"mp42\0\0\0\0isom");
        assert!(read_cr3_preview(
            &mut Cursor::new(bad_brand.clone()),
            bad_brand.len() as u64,
            OperationClass::Preview,
            || Ok(())
        )
        .unwrap_err()
        .contains("expected crx"));

        // Rejects box count budget overflow
        let mut too_many = make_box(b"ftyp", b"crx \0\0\0\x01crx ");
        for _ in 0..=MAX_ISOBMFF_BOXES {
            too_many.extend(make_box(b"free", &[]));
        }
        assert!(read_cr3_preview(
            &mut Cursor::new(too_many.clone()),
            too_many.len() as u64,
            OperationClass::Preview,
            || Ok(())
        )
        .unwrap_err()
        .contains("box count budget"));
    }

    #[test]
    fn tiff_accepts_type_13_subifd_pointers() {
        let jpeg = make_test_jpeg(64, 48);
        // IFD0 has a single tag 330 (SubIFDs) with TIFF type 13 (IFD) pointing to SubIFD at offset 26.
        let mut bytes = Vec::from(*b"II\x2a\x00");
        bytes.extend(8u32.to_le_bytes()); // IFD0 offset
        bytes.extend(1u16.to_le_bytes()); // IFD0 entry count
        bytes.extend(330u16.to_le_bytes()); // Tag: SubIFDs
        bytes.extend(13u16.to_le_bytes()); // Type: IFD (13)
        bytes.extend(1u32.to_le_bytes()); // Count: 1
        bytes.extend(26u32.to_le_bytes()); // SubIFD offset
        bytes.extend(0u32.to_le_bytes()); // Next IFD = 0

        // SubIFD at offset 26 with compression=6, JpegInterchangeFormat, JpegInterchangeFormatLength
        let jpeg_offset = 26u32 + 2 + 3 * 12 + 4;
        bytes.extend(3u16.to_le_bytes());
        for (tag, value) in [(259u16, 6u32), (513, jpeg_offset), (514, jpeg.len() as u32)] {
            bytes.extend(tag.to_le_bytes());
            bytes.extend(4u16.to_le_bytes());
            bytes.extend(1u32.to_le_bytes());
            bytes.extend(value.to_le_bytes());
        }
        bytes.extend(0u32.to_le_bytes());
        bytes.extend(&jpeg);

        assert_eq!(parse_tiff(bytes).unwrap(), jpeg);
    }

    #[test]
    fn trailing_padding_after_eoi_is_trimmed_for_tiff_cr3_and_raf() {
        let jpeg = make_test_jpeg(48, 32);
        let mut padded_jpeg = jpeg.clone();
        padded_jpeg.extend_from_slice(&[0x00, 0x00, 0xff, 0x00, 0xaa, 0xbb]);

        // TIFF container with padded JPEG
        let tiff_bytes = tiff_container(&padded_jpeg, true);
        assert_eq!(parse_tiff(tiff_bytes).unwrap(), jpeg);

        // CR3 container with padded PRVW JPEG
        let cr3_bytes = make_cr3_container(Some(&padded_jpeg), None);
        let cr3_extracted = read_cr3_preview(
            &mut Cursor::new(cr3_bytes.clone()),
            cr3_bytes.len() as u64,
            OperationClass::Preview,
            || Ok(()),
        )
        .unwrap();
        assert_eq!(cr3_extracted, jpeg);

        // RAF container with padded JPEG
        let raf_bytes = container(&padded_jpeg);
        let raf_extracted = read_preview(
            &mut Cursor::new(raf_bytes.clone()),
            raf_bytes.len() as u64,
            OperationClass::Preview,
            || Ok(()),
        )
        .unwrap();
        assert_eq!(raf_extracted, jpeg);

        // Truncated JPEG (missing EOI) is still rejected
        let truncated = &jpeg[..jpeg.len() - 2];
        assert!(parse_tiff(tiff_container(truncated, true)).is_err());
    }

    #[test]
    fn tiff_jpeg_area_skips_ff_fill_bytes_and_standalone_markers() {
        let mut jpeg = make_test_jpeg(72, 48);
        // Inject repeated 0xFF fill bytes and standalone TEM (0x01) marker right after SOI.
        jpeg.splice(2..2, [0xff, 0x01, 0xff, 0xff, 0xff, 0xff, 0xfe, 0x00, 0x04, 0x41, 0x42]);
        let bytes = tiff_container(&jpeg, true);
        assert_eq!(parse_tiff(bytes).unwrap(), jpeg);
    }

    #[test]
    fn tiff_flat_sibling_ifd_chain_beyond_depth_limit_succeeds_and_keeps_ifd0_orientation() {
        let jpeg = make_test_jpeg(40, 30);
        // Build 11 sibling IFDs (IFD0..IFD10, > MAX_IFD_DEPTH=8 but <= MAX_IFDS=32).
        // IFD0 has Orientation=6; IFD1 has Orientation=3 (must not clobber IFD0); IFD10 holds the JPEG.
        let mut bytes = Vec::from(*b"II\x2a\x00");
        bytes.extend(8u32.to_le_bytes()); // IFD0 offset

        // IFD0 (1 entry = 18 bytes, offsets 8..26) -> next = 26
        bytes.extend(1u16.to_le_bytes());
        bytes.extend(274u16.to_le_bytes());
        bytes.extend(3u16.to_le_bytes());
        bytes.extend(1u32.to_le_bytes());
        bytes.extend(6u16.to_le_bytes());
        bytes.extend(0u16.to_le_bytes());
        bytes.extend(26u32.to_le_bytes());

        // IFD1 (1 entry = 18 bytes, offsets 26..44) with Orientation=3 -> next = 44
        bytes.extend(1u16.to_le_bytes());
        bytes.extend(274u16.to_le_bytes());
        bytes.extend(3u16.to_le_bytes());
        bytes.extend(1u32.to_le_bytes());
        bytes.extend(3u16.to_le_bytes());
        bytes.extend(0u16.to_le_bytes());
        bytes.extend(44u32.to_le_bytes());

        // IFD2..IFD9 (8 empty IFDs, 6 bytes each: offsets 44..92)
        for i in 0..8u32 {
            let next = 44 + (i + 1) * 6;
            bytes.extend(0u16.to_le_bytes());
            bytes.extend(next.to_le_bytes());
        }
        assert_eq!(bytes.len(), 92);

        // IFD10 at offset 92 with preview JPEG
        let jpeg_offset = 92u32 + 2 + 3 * 12 + 4;
        bytes.extend(3u16.to_le_bytes());
        for (tag, value) in [(259u16, 6u32), (513, jpeg_offset), (514, jpeg.len() as u32)] {
            bytes.extend(tag.to_le_bytes());
            bytes.extend(4u16.to_le_bytes());
            bytes.extend(1u32.to_le_bytes());
            bytes.extend(value.to_le_bytes());
        }
        bytes.extend(0u32.to_le_bytes());
        bytes.extend(&jpeg);

        let len = bytes.len() as u64;
        let (extracted, orientation) = read_tiff_preview_details(
            &mut Cursor::new(bytes),
            len,
            OperationClass::Preview,
            || Ok(()),
        )
        .unwrap();
        assert_eq!(extracted, jpeg);
        assert_eq!(orientation, Some(image::metadata::Orientation::Rotate90));
    }

    #[test]
    fn cr3_parses_cmt1_orientation_and_supports_pinned_fixture() {
        let jpeg = make_test_jpeg(64, 48);
        // Build CMT1 TIFF payload with IFD0 Orientation = 8 (Rotate270)
        let mut cmt1 = Vec::from(*b"II\x2a\x00");
        cmt1.extend(8u32.to_le_bytes());
        cmt1.extend(1u16.to_le_bytes());
        cmt1.extend(274u16.to_le_bytes());
        cmt1.extend(3u16.to_le_bytes());
        cmt1.extend(1u32.to_le_bytes());
        cmt1.extend(8u16.to_le_bytes());
        cmt1.extend(0u16.to_le_bytes());
        cmt1.extend(0u32.to_le_bytes());

        let mut ftyp_payload = Vec::new();
        ftyp_payload.extend(b"crx ");
        ftyp_payload.extend(1u32.to_be_bytes());
        ftyp_payload.extend(b"crx isom");
        let mut cr3 = make_box(b"ftyp", &ftyp_payload);

        let mut meta_uuid = CANON_UUID_META.to_vec();
        meta_uuid.extend(make_box(b"CMT1", &cmt1));
        let moov_children = make_box(b"uuid", &meta_uuid);
        cr3.extend(make_box(b"moov", &moov_children));

        let mut prvw_payload = vec![0u8; 16];
        prvw_payload[12..16].copy_from_slice(&(jpeg.len() as u32).to_be_bytes());
        prvw_payload.extend(&jpeg);
        let mut prvw_uuid = CANON_UUID_PREVIEW.to_vec();
        prvw_uuid.extend([0u8; 8]);
        prvw_uuid.extend(make_box(b"PRVW", &prvw_payload));
        cr3.extend(make_box(b"uuid", &prvw_uuid));

        let len = cr3.len() as u64;
        let (extracted, orientation) = read_cr3_preview_details(
            &mut Cursor::new(cr3),
            len,
            OperationClass::Preview,
            || Ok(()),
        )
        .unwrap();
        assert_eq!(extracted, jpeg);
        assert_eq!(orientation, Some(image::metadata::Orientation::Rotate270));

        // Also verify the committed Canon R6 CR3 fixture extracts cleanly with CMT1 orientation.
        let fixture_path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../test-corpus/fixtures/canon-r6-crop-v1.cr3");
        let (fixture_bytes, fixture_orientation) =
            embedded_preview(&fixture_path, OperationClass::Preview).unwrap();
        assert!(fixture_bytes.starts_with(&[0xff, 0xd8]));
        assert!(fixture_bytes.ends_with(&[0xff, 0xd9]));
        assert!(fixture_orientation.is_some());
    }

    #[test]
    fn embedded_preview_throttles_validate_unchanged_and_reuses_source() {
        let nef = pinned_nef();
        let opens_before = image_resource_policy::SOURCE_OPENS.with(|c| c.get());
        let stats_before = image_resource_policy::SOURCE_VALIDATE_UNCHANGED_CALLS.with(|c| c.get());
        let (bytes, _) = embedded_preview(&nef, OperationClass::Preview).unwrap();
        assert!(bytes.starts_with(&[0xff, 0xd8]));
        let opens_after = image_resource_policy::SOURCE_OPENS.with(|c| c.get()) - opens_before;
        let stats_after =
            image_resource_policy::SOURCE_VALIDATE_UNCHANGED_CALLS.with(|c| c.get()) - stats_before;
        assert_eq!(opens_after, 1);
        assert!(
            stats_after <= 4,
            "expected throttled validate_unchanged calls on NEF, got {stats_after}"
        );

        // Reusing an already-opened ImageSource opens the file 0 additional times.
        let source = ImageSource::open(&nef, OperationClass::Preview).unwrap();
        let opens_before_reuse = image_resource_policy::SOURCE_OPENS.with(|c| c.get());
        let (reused_bytes, _) =
            embedded_preview_from_source(&nef, &source, OperationClass::Preview).unwrap();
        assert_eq!(reused_bytes, bytes);
        assert_eq!(image_resource_policy::SOURCE_OPENS.with(|c| c.get()), opens_before_reuse);
    }

    #[test]
    fn tiff_preview_treats_ifd0_orientation_zero_as_unspecified_and_allows_non_jpeg_compression_with_513_514(
    ) {
        let jpeg = make_test_jpeg(64, 48);
        // Build IFD0 with:
        // - Compression (259) = 1 (uncompressed main raw)
        // - Orientation (274) = 0 (unspecified)
        // - JPEGInterchangeFormat (513) -> embedded JPEG
        // - JPEGInterchangeFormatLength (514) -> jpeg.len()
        let entry_count = 4u16;
        let ifd0_offset = 8u32;
        let jpeg_offset = ifd0_offset + 2 + u32::from(entry_count) * 12 + 4;
        let mut tiff = Vec::from(*b"II\x2a\x00");
        tiff.extend(ifd0_offset.to_le_bytes());
        tiff.extend(entry_count.to_le_bytes());

        for (tag, typ, count, val) in [
            (259u16, 3u16, 1u32, 1u32),
            (274u16, 3u16, 1u32, 0u32),
            (513u16, 4u16, 1u32, jpeg_offset),
            (514u16, 4u16, 1u32, jpeg.len() as u32),
        ] {
            tiff.extend(tag.to_le_bytes());
            tiff.extend(typ.to_le_bytes());
            tiff.extend(count.to_le_bytes());
            tiff.extend(val.to_le_bytes());
        }
        tiff.extend(0u32.to_le_bytes());
        tiff.extend(&jpeg);

        let len = tiff.len() as u64;
        let (extracted, orientation) =
            read_tiff_preview_details(&mut Cursor::new(tiff), len, OperationClass::Preview, || {
                Ok(())
            })
            .expect("IFD0 Orientation=0 and Compression=1 with 513/514 preview should succeed");
        assert_eq!(extracted, jpeg);
        assert_eq!(orientation, None);
    }
}
