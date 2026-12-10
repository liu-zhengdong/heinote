use bytes::Bytes;
use cab::Cabinet;
use onenote_parser::contents::{
    Content, EmbeddedFile, Image, Ink, InkStroke, List, MathObjectType, NoteTag, Outline,
    OutlineItem, ParagraphStyling, Picture, RichText, Table,
};
use onenote_parser::fs::file_source::CachedFileSource;
use onenote_parser::fs::{FileSource, FileSystem};
use onenote_parser::page::{Page, PageContent};
use onenote_parser::property::common::{Color, ColorRef};
use onenote_parser::property::embedded_file::FileType;
use onenote_parser::property::rich_text::ParagraphAlignment;
use onenote_parser::section::Section;
use onenote_parser::Parser;
use serde::Serialize;
use std::alloc::{self, Layout};
use std::collections::HashSet;
use std::io::{self, Read, Seek, SeekFrom};
use std::slice;
use std::sync::{Arc, Mutex};
use typed_path::{TypedPath, TypedPathBuf};

const MAX_ONEPKG_ENTRIES: usize = 2000;
const MAX_ONEPKG_SINGLE_FILE: u64 = 512 * 1024 * 1024;
const MAX_ONEPKG_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const STREAM_CHUNK_SIZE: usize = 64 * 1024;
const DUMP_MAX_BYTES: u64 = 16 * 1024 * 1024;

static LAST_RESULT: Mutex<Vec<u8>> = Mutex::new(Vec::new());

fn set_last_result(bytes: Vec<u8>) {
    if let Ok(mut guard) = LAST_RESULT.lock() {
        *guard = bytes;
    }
}

fn finish_json<T: Serialize>(value: &T, ok: bool) -> i32 {
    match serde_json::to_vec(value) {
        Ok(bytes) => {
            set_last_result(bytes);
            if ok { 0 } else { 1 }
        }
        Err(err) => {
            let fallback = format!(
                "{{\"ok\":false,\"error\":{}}}",
                serde_json::to_string(&err.to_string()).unwrap_or_else(|_| "\"json error\"".into())
            );
            set_last_result(fallback.into_bytes());
            1
        }
    }
}

#[cfg(target_arch = "wasm32")]
mod host {
    #[link(wasm_import_module = "env")]
    unsafe extern "C" {
        pub fn host_file_len() -> f64;
        pub fn host_read_at(offset_lo: u32, offset_hi: u32, dst_ptr: *mut u8, len: u32) -> i32;
        pub fn host_entry_begin(
            idx: u32,
            name_ptr: *const u8,
            name_len: u32,
            declared_size: f64,
        ) -> i32;
        pub fn host_entry_chunk(idx: u32, ptr: *const u8, len: u32) -> i32;
        pub fn host_entry_end(idx: u32) -> i32;
        pub fn host_blob_begin(
            blob_id: u32,
            kind_code: u32,
            name_ptr: *const u8,
            name_len: u32,
            ext_ptr: *const u8,
            ext_len: u32,
            declared_size: f64,
        ) -> i32;
        pub fn host_blob_chunk(blob_id: u32, ptr: *const u8, len: u32) -> i32;
        pub fn host_blob_end(blob_id: u32) -> i32;
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod host {
    pub unsafe fn host_file_len() -> f64 {
        0.0
    }
    pub unsafe fn host_read_at(
        _offset_lo: u32,
        _offset_hi: u32,
        _dst_ptr: *mut u8,
        _len: u32,
    ) -> i32 {
        -1
    }
    pub unsafe fn host_entry_begin(
        _idx: u32,
        _name_ptr: *const u8,
        _name_len: u32,
        _declared_size: f64,
    ) -> i32 {
        -1
    }
    pub unsafe fn host_entry_chunk(_idx: u32, _ptr: *const u8, _len: u32) -> i32 {
        -1
    }
    pub unsafe fn host_entry_end(_idx: u32) -> i32 {
        -1
    }
    pub unsafe fn host_blob_begin(
        _blob_id: u32,
        _kind_code: u32,
        _name_ptr: *const u8,
        _name_len: u32,
        _ext_ptr: *const u8,
        _ext_len: u32,
        _declared_size: f64,
    ) -> i32 {
        -1
    }
    pub unsafe fn host_blob_chunk(_blob_id: u32, _ptr: *const u8, _len: u32) -> i32 {
        -1
    }
    pub unsafe fn host_blob_end(_blob_id: u32) -> i32 {
        -1
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(size: usize) -> *mut u8 {
    let layout = match Layout::from_size_align(size.max(1), 1) {
        Ok(l) => l,
        Err(_) => return std::ptr::null_mut(),
    };
    unsafe { alloc::alloc(layout) }
}

#[unsafe(no_mangle)]
pub extern "C" fn dealloc(ptr: *mut u8, size: usize) {
    if ptr.is_null() {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(size.max(1), 1) {
        unsafe { alloc::dealloc(ptr, layout) };
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn last_result_ptr() -> *const u8 {
    LAST_RESULT
        .lock()
        .map(|g| g.as_ptr())
        .unwrap_or(std::ptr::null())
}

#[unsafe(no_mangle)]
pub extern "C" fn last_result_len() -> usize {
    LAST_RESULT.lock().map(|g| g.len()).unwrap_or(0)
}

/* ── Host-backed FileSource & Read+Seek ─────────────────────────────────── */

struct HostFileSource {
    len: u64,
}

impl HostFileSource {
    fn from_host() -> io::Result<Self> {
        let raw_len = unsafe { host::host_file_len() };
        if !raw_len.is_finite() || raw_len < 0.0 {
            return Err(io::Error::other("invalid host_file_len"));
        }
        Ok(Self {
            len: raw_len as u64,
        })
    }
}

impl FileSource for HostFileSource {
    fn byte_length(&self) -> u64 {
        self.len
    }

    fn read_at(&self, offset: u64, len: usize) -> io::Result<Bytes> {
        if len == 0 {
            return Ok(Bytes::new());
        }
        let end = offset.checked_add(len as u64).ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "read_at offset overflow")
        })?;
        if end > self.len {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                format!(
                    "read_at out of bounds: offset={offset} len={len} file_len={}",
                    self.len
                ),
            ));
        }

        let mut buf = vec![0u8; len];
        let mut filled = 0usize;
        while filled < len {
            let cur_off = offset + filled as u64;
            let req = (len - filled).min(u32::MAX as usize) as u32;
            let lo = (cur_off & 0xffff_ffff) as u32;
            let hi = (cur_off >> 32) as u32;
            let n = unsafe {
                host::host_read_at(lo, hi, buf[filled..].as_mut_ptr(), req)
            };
            if n < 0 {
                return Err(io::Error::other(format!("host_read_at error: {n}")));
            }
            if n == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "host_read_at returned EOF",
                ));
            }
            filled += n as usize;
        }
        Ok(Bytes::from(buf))
    }
}

struct SourceSeekReader {
    source: Arc<dyn FileSource>,
    pos: u64,
    len: u64,
}

impl SourceSeekReader {
    fn new(source: Arc<dyn FileSource>) -> Self {
        let len = source.byte_length();
        Self {
            source,
            pos: 0,
            len,
        }
    }
}

impl Read for SourceSeekReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.pos >= self.len || buf.is_empty() {
            return Ok(0);
        }
        let avail = (self.len - self.pos).min(buf.len() as u64) as usize;
        let bytes = self.source.read_at(self.pos, avail)?;
        let n = bytes.len().min(avail);
        buf[..n].copy_from_slice(&bytes[..n]);
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for SourceSeekReader {
    fn seek(&mut self, style: SeekFrom) -> io::Result<u64> {
        let next = match style {
            SeekFrom::Start(p) => i128::from(p),
            SeekFrom::End(d) => i128::from(self.len) + i128::from(d),
            SeekFrom::Current(d) => i128::from(self.pos) + i128::from(d),
        };
        if next < 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "seek before start of stream",
            ));
        }
        self.pos = u64::try_from(next).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidInput, "seek position overflow")
        })?;
        Ok(self.pos)
    }
}

/* ── Path Sanitization ──────────────────────────────────────────────────── */

fn is_windows_reserved_stem(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM0"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT0"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub fn sanitize_relative_path(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("archive entry has empty path".into());
    }
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(format!("archive entry contains control character: {raw:?}"));
    }
    let bytes = raw.as_bytes();
    if bytes.starts_with(b"/")
        || bytes.starts_with(b"\\")
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
    {
        return Err(format!("archive entry uses absolute path: {raw:?}"));
    }

    let mut clean = Vec::new();
    for part in raw.split(['/', '\\']) {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(format!("archive entry contains parent traversal: {raw:?}"));
        }
        let stem = part.split('.').next().unwrap_or(part);
        if is_windows_reserved_stem(stem) {
            return Err(format!("archive entry uses reserved device name: {raw:?}"));
        }
        if part.ends_with('.') || part.ends_with(' ') {
            return Err(format!("archive entry has trailing dot or space: {raw:?}"));
        }
        clean.push(part);
    }
    if clean.is_empty() {
        return Err(format!("archive entry resolves to empty path: {raw:?}"));
    }
    Ok(clean.join("/"))
}

/* ── 1. .onepkg (MS-CAB) Extraction ────────────────────────────────────── */

#[derive(Serialize)]
struct OnepkgEntryOut {
    index: u32,
    name: String,
    raw_name: String,
    size: u64,
}

#[derive(Serialize)]
struct OnepkgExtractOut {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    entries: Vec<OnepkgEntryOut>,
}

fn extract_onepkg_impl() -> Result<Vec<OnepkgEntryOut>, String> {
    let raw_source = HostFileSource::from_host().map_err(|e| e.to_string())?;
    let cached: Arc<dyn FileSource> = Arc::new(CachedFileSource::new(raw_source));
    let mut cabinet =
        Cabinet::new(SourceSeekReader::new(cached)).map_err(|e| format!("invalid cabinet: {e}"))?;

    struct PlannedEntry {
        raw_name: String,
        safe_name: String,
        declared_size: u64,
    }

    let mut planned = Vec::new();
    let mut seen_lower = HashSet::new();
    let mut declared_total = 0u64;

    for folder in cabinet.folder_entries() {
        for file in folder.file_entries() {
            if planned.len() >= MAX_ONEPKG_ENTRIES {
                return Err(format!(
                    "cabinet exceeds maximum entry count ({MAX_ONEPKG_ENTRIES})"
                ));
            }
            let raw_name = file.name().to_string();
            let safe_name = sanitize_relative_path(&raw_name)?;
            let lower = safe_name.to_ascii_lowercase();
            if !seen_lower.insert(lower) {
                return Err(format!("duplicate cabinet entry path: {safe_name}"));
            }
            let declared_size = u64::from(file.uncompressed_size());
            if declared_size > MAX_ONEPKG_SINGLE_FILE {
                return Err(format!(
                    "cabinet entry {safe_name} exceeds single-file limit"
                ));
            }
            declared_total = declared_total
                .checked_add(declared_size)
                .ok_or_else(|| "cabinet total size overflow".to_string())?;
            if declared_total > MAX_ONEPKG_TOTAL_BYTES {
                return Err("cabinet exceeds total extracted size limit".into());
            }
            planned.push(PlannedEntry {
                raw_name,
                safe_name,
                declared_size,
            });
        }
    }

    let mut out = Vec::with_capacity(planned.len());
    let mut buf = vec![0u8; STREAM_CHUNK_SIZE];
    let mut actual_total = 0u64;

    for (idx_usize, entry) in planned.into_iter().enumerate() {
        let idx = idx_usize as u32;
        let name_bytes = entry.safe_name.as_bytes();
        let begin_rc = unsafe {
            host::host_entry_begin(
                idx,
                name_bytes.as_ptr(),
                name_bytes.len() as u32,
                entry.declared_size as f64,
            )
        };
        if begin_rc < 0 {
            return Err(format!(
                "host_entry_begin rejected {}: code {begin_rc}",
                entry.safe_name
            ));
        }

        let mut reader = cabinet
            .read_file(&entry.raw_name)
            .map_err(|e| format!("failed to read cabinet entry {}: {e}", entry.safe_name))?;
        let mut entry_written = 0u64;
        loop {
            let n = reader
                .read(&mut buf)
                .map_err(|e| format!("failed reading {}: {e}", entry.safe_name))?;
            if n == 0 {
                break;
            }
            entry_written = entry_written
                .checked_add(n as u64)
                .ok_or_else(|| "entry size overflow".to_string())?;
            if entry_written > MAX_ONEPKG_SINGLE_FILE {
                return Err(format!(
                    "cabinet entry {} exceeded single-file limit during decompression",
                    entry.safe_name
                ));
            }
            actual_total = actual_total
                .checked_add(n as u64)
                .ok_or_else(|| "total size overflow".to_string())?;
            if actual_total > MAX_ONEPKG_TOTAL_BYTES {
                return Err("cabinet exceeded total size limit during decompression".into());
            }
            let chunk_rc = unsafe { host::host_entry_chunk(idx, buf.as_ptr(), n as u32) };
            if chunk_rc < 0 {
                return Err(format!(
                    "host_entry_chunk failed for {}: code {chunk_rc}",
                    entry.safe_name
                ));
            }
        }

        let end_rc = unsafe { host::host_entry_end(idx) };
        if end_rc < 0 {
            return Err(format!(
                "host_entry_end failed for {}: code {end_rc}",
                entry.safe_name
            ));
        }

        out.push(OnepkgEntryOut {
            index: idx,
            name: entry.safe_name,
            raw_name: entry.raw_name,
            size: entry_written,
        });
    }

    Ok(out)
}

#[unsafe(no_mangle)]
pub extern "C" fn extract_onepkg() -> i32 {
    match extract_onepkg_impl() {
        Ok(entries) => finish_json(
            &OnepkgExtractOut {
                ok: true,
                error: None,
                entries,
            },
            true,
        ),
        Err(error) => finish_json(
            &OnepkgExtractOut {
                ok: false,
                error: Some(error),
                entries: Vec::new(),
            },
            false,
        ),
    }
}

/* ── 2. .onetoc2 TOC Parsing via TocProbeFs ─────────────────────────────── */

struct TocProbeState {
    toc_source: Arc<dyn FileSource>,
    entries: Mutex<Vec<String>>,
}

#[derive(Clone, Copy)]
struct TocProbeFs<'a> {
    state: &'a TocProbeState,
}

impl FileSystem for TocProbeFs<'_> {
    fn is_directory(&self, path: TypedPath) -> io::Result<bool> {
        if let Some(name) = path.file_name() {
            let leaf = String::from_utf8_lossy(name).into_owned();
            if let Ok(mut guard) = self.state.entries.lock() {
                guard.push(leaf);
            }
        }
        // Returning false makes Parser::parse_notebook call parse_section -> our open_file
        // immediately returns NotFound (error), which Parser::parse_notebook skips cleanly while
        // preserving exact deduplicated, OneNote_RecycleBin-filtered TOC ordering!
        Ok(false)
    }

    fn read_dir(&self, _path: TypedPath) -> io::Result<Vec<TypedPathBuf>> {
        Ok(Vec::new())
    }

    fn read_file(&self, _path: TypedPath) -> io::Result<Vec<u8>> {
        Err(io::Error::new(
            io::ErrorKind::NotFound,
            "not materialized in TocProbeFs",
        ))
    }

    fn write_file(&self, _path: TypedPath, _data: &[u8]) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::ReadOnlyFilesystem, "read-only"))
    }

    fn stream_to_file(&self, _path: TypedPath, _reader: &mut dyn Read) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::ReadOnlyFilesystem, "read-only"))
    }

    fn make_dir(&self, _path: TypedPath) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::ReadOnlyFilesystem, "read-only"))
    }

    fn canonicalize(&self, path: TypedPath) -> io::Result<TypedPathBuf> {
        Ok(path.to_path_buf())
    }

    fn exists(&self, path: TypedPath) -> io::Result<bool> {
        let s = path.to_string_lossy();
        Ok(s != "/toc.onetoc2" || !s.is_empty())
    }

    fn open_file(&self, path: TypedPath) -> io::Result<Arc<dyn FileSource>> {
        if path == TypedPath::unix("/toc.onetoc2") {
            Ok(Arc::clone(&self.state.toc_source))
        } else {
            Err(io::Error::new(
                io::ErrorKind::NotFound,
                "probe sentinel to record TOC ordering only",
            ))
        }
    }
}

#[derive(Serialize)]
struct TocOut {
    ok: bool,
    encrypted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    entries: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    color: Option<String>,
    warnings: Vec<String>,
}

fn color_to_hex(color: Color) -> String {
    format!("#{:02x}{:02x}{:02x}", color.r(), color.g(), color.b())
}

fn color_ref_to_hex(color: ColorRef) -> Option<String> {
    match color {
        ColorRef::Auto => None,
        ColorRef::Manual { r, g, b } => Some(format!("#{r:02x}{g:02x}{b:02x}")),
    }
}

fn is_encrypted_section_error(
    err_msg: &str,
    parser: &Parser<impl FileSystem>,
    source: &Arc<dyn FileSource>,
) -> bool {
    let lower = err_msg.to_ascii_lowercase();
    if lower.contains("invalid root role: 3")
        || lower.contains("encryptionkey")
        || lower.contains("encrypted")
    {
        return true;
    }
    let len = source.byte_length();
    if len > 0 && len <= DUMP_MAX_BYTES {
        if let Ok(bytes) = source.read_at(0, len as usize) {
            if let Ok(dump) = parser.dump_onestore(&bytes) {
                if dump.contains("ObjectDataEncryptionKey") || dump.contains("EncryptionKey") {
                    return true;
                }
            }
        }
    }
    false
}

#[unsafe(no_mangle)]
pub extern "C" fn parse_onetoc2() -> i32 {
    let raw_source = match HostFileSource::from_host() {
        Ok(s) => s,
        Err(err) => {
            return finish_json(
                &TocOut {
                    ok: false,
                    encrypted: false,
                    error: Some(err.to_string()),
                    entries: Vec::new(),
                    color: None,
                    warnings: Vec::new(),
                },
                false,
            );
        }
    };
    let source: Arc<dyn FileSource> = Arc::new(CachedFileSource::new(raw_source));
    let state = TocProbeState {
        toc_source: Arc::clone(&source),
        entries: Mutex::new(Vec::new()),
    };
    let fs = TocProbeFs { state: &state };
    let parser = Parser::new_with_fs(fs);

    match parser.parse_notebook(TypedPath::unix("/toc.onetoc2")) {
        Ok(notebook) => {
            let entries = state.entries.lock().map(|g| g.clone()).unwrap_or_default();
            // Filter out sentinel section-probe warnings created by our TocProbeFs intentionally
            // returning NotFound for section files while probing the TOC order.
            let warnings = notebook
                .report()
                .warnings()
                .iter()
                .filter(|w| !w.message().contains("probe sentinel to record TOC ordering only"))
                .map(|w| w.message().to_string())
                .collect();
            finish_json(
                &TocOut {
                    ok: true,
                    encrypted: false,
                    error: None,
                    entries,
                    color: notebook.color().map(color_to_hex),
                    warnings,
                },
                true,
            )
        }
        Err(err) => {
            let msg = err.to_string();
            let encrypted = is_encrypted_section_error(&msg, &parser, &source);
            finish_json(
                &TocOut {
                    ok: false,
                    encrypted,
                    error: Some(msg),
                    entries: Vec::new(),
                    color: None,
                    warnings: Vec::new(),
                },
                false,
            )
        }
    }
}

/* ── 3. .one Section Parsing + Streamed Blobs ────────────────────────────── */

struct SingleSectionState {
    target_path: String,
    source: Arc<dyn FileSource>,
}

#[derive(Clone, Copy)]
struct SingleSectionFs<'a> {
    state: &'a SingleSectionState,
}

impl FileSystem for SingleSectionFs<'_> {
    fn is_directory(&self, _path: TypedPath) -> io::Result<bool> {
        Ok(false)
    }

    fn read_dir(&self, _path: TypedPath) -> io::Result<Vec<TypedPathBuf>> {
        Ok(Vec::new())
    }

    fn read_file(&self, _path: TypedPath) -> io::Result<Vec<u8>> {
        Err(io::Error::new(
            io::ErrorKind::NotFound,
            "use open_file streaming source",
        ))
    }

    fn write_file(&self, _path: TypedPath, _data: &[u8]) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::ReadOnlyFilesystem, "read-only"))
    }

    fn stream_to_file(&self, _path: TypedPath, _reader: &mut dyn Read) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::ReadOnlyFilesystem, "read-only"))
    }

    fn make_dir(&self, _path: TypedPath) -> io::Result<()> {
        Err(io::Error::new(io::ErrorKind::ReadOnlyFilesystem, "read-only"))
    }

    fn canonicalize(&self, path: TypedPath) -> io::Result<TypedPathBuf> {
        Ok(path.to_path_buf())
    }

    fn exists(&self, path: TypedPath) -> io::Result<bool> {
        Ok(path.to_string_lossy() == self.state.target_path)
    }

    fn open_file(&self, path: TypedPath) -> io::Result<Arc<dyn FileSource>> {
        if path.to_string_lossy() == self.state.target_path {
            Ok(Arc::clone(&self.state.source))
        } else {
            Err(io::Error::new(io::ErrorKind::NotFound, "section not found"))
        }
    }
}

struct BlobStreamer {
    next_id: u32,
    warnings: Vec<String>,
}

impl BlobStreamer {
    fn new() -> Self {
        Self {
            next_id: 1,
            warnings: Vec::new(),
        }
    }

    fn stream_blob(
        &mut self,
        kind_code: u32,
        name: Option<&str>,
        ext: Option<&str>,
        declared_size: u64,
        mut reader: Box<dyn Read>,
    ) -> Option<u32> {
        let blob_id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);

        let name_str = name.unwrap_or("");
        let ext_str = ext.unwrap_or("");
        let rc = unsafe {
            host::host_blob_begin(
                blob_id,
                kind_code,
                name_str.as_ptr(),
                name_str.len() as u32,
                ext_str.as_ptr(),
                ext_str.len() as u32,
                declared_size as f64,
            )
        };
        if rc == 1 {
            // Host explicitly skipped (e.g. exceeds attachment size limit)
            return None;
        }
        if rc < 0 {
            self.warnings.push(format!(
                "failed to begin blob stream ({name_str}): code {rc}"
            ));
            return None;
        }

        let mut buf = vec![0u8; STREAM_CHUNK_SIZE];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let crc = unsafe { host::host_blob_chunk(blob_id, buf.as_ptr(), n as u32) };
                    if crc < 0 {
                        self.warnings.push(format!(
                            "failed while streaming blob ({name_str}): code {crc}"
                        ));
                        let _ = unsafe { host::host_blob_end(blob_id) };
                        return None;
                    }
                }
                Err(err) => {
                    self.warnings
                        .push(format!("failed reading blob ({name_str}): {err}"));
                    let _ = unsafe { host::host_blob_end(blob_id) };
                    return None;
                }
            }
        }

        let end_rc = unsafe { host::host_blob_end(blob_id) };
        if end_rc < 0 {
            self.warnings.push(format!(
                "failed finalizing blob ({name_str}): code {end_rc}"
            ));
            return None;
        }
        Some(blob_id)
    }

    fn stream_picture(&mut self, kind_code: u32, name: Option<&str>, pic: &Picture) -> Option<u32> {
        self.stream_blob(kind_code, name, pic.extension(), pic.size(), pic.read())
    }
}

/* ── JSON IR Structs ────────────────────────────────────────────────────── */

#[derive(Serialize)]
struct SectionResponseOut {
    ok: bool,
    encrypted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    section: Option<SectionIr>,
}

#[derive(Serialize)]
struct SectionIr {
    display_name: String,
    file_identity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    color: Option<String>,
    warnings: Vec<String>,
    pages: Vec<PageIr>,
}

#[derive(Serialize)]
struct PageIr {
    id: String,
    title: String,
    level: i32,
    created_at: String,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title_outline: Option<TitleIr>,
    #[serde(skip_serializing_if = "Option::is_none")]
    recognized_lines: Option<Vec<String>>,
    contents: Vec<PageContentIr>,
}

#[derive(Serialize)]
struct TitleIr {
    offset_horizontal: f32,
    offset_vertical: f32,
    contents: Vec<OutlineIr>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum PageContentIr {
    Outline(OutlineIr),
    Image(ImageIr),
    EmbeddedFile(EmbeddedFileIr),
    Ink(InkIr),
    Unknown,
}

#[derive(Serialize)]
struct OutlineIr {
    child_level: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    offset_horizontal: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offset_vertical: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    layout_max_width: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    layout_reserved_width: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    layout_minimum_width: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    layout_max_height: Option<f32>,
    is_layout_size_set_by_user: bool,
    indents: Vec<f32>,
    items: Vec<OutlineItemIr>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum OutlineItemIr {
    Element(OutlineElementIr),
    Group {
        child_level: u8,
        items: Vec<OutlineItemIr>,
    },
}

#[derive(Serialize)]
struct OutlineElementIr {
    child_level: u8,
    lists: Vec<ListIr>,
    contents: Vec<ContentIr>,
    children: Vec<OutlineItemIr>,
}

#[derive(Serialize)]
struct ListIr {
    list_format: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    list_restart: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    list_font: Option<String>,
    bold: bool,
    italic: bool,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum ContentIr {
    RichText(RichTextIr),
    Table(TableIr),
    Image(ImageIr),
    EmbeddedFile(EmbeddedFileIr),
    Ink(InkIr),
    Unknown,
}

#[derive(Serialize)]
struct RichTextIr {
    text: String,
    runs: Vec<TextRunIr>,
    #[serde(skip_serializing_if = "Option::is_none")]
    style_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    font_size: Option<u16>,
    alignment: &'static str,
    note_tags: Vec<NoteTagIr>,
    math_objects: Vec<MathObjectIr>,
    embedded_inks: Vec<InkIr>,
}

#[derive(Clone, PartialEq, Serialize)]
struct TextRunIr {
    text: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    bold: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    italic: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    underline: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    strikethrough: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    superscript: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    subscript: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    code: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    math: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    font_size: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    highlight: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    link: Option<String>,
}

#[derive(Serialize)]
struct NoteTagIr {
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    shape: Option<String>,
    completed: bool,
    disabled: bool,
    task_tag: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    highlight_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text_color: Option<String>,
}

#[derive(Serialize)]
struct MathObjectIr {
    object_type: String,
    arg_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    ch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ch1: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ch2: Option<String>,
}

#[derive(Serialize)]
struct TableIr {
    rows: u32,
    cols: u32,
    borders_visible: bool,
    col_widths: Vec<f32>,
    note_tags: Vec<NoteTagIr>,
    contents: Vec<Vec<TableCellIr>>,
}

#[derive(Serialize)]
struct TableCellIr {
    #[serde(skip_serializing_if = "Option::is_none")]
    background_color: Option<String>,
    elements: Vec<OutlineElementIr>,
}

#[derive(Serialize)]
struct ImageIr {
    #[serde(skip_serializing_if = "Option::is_none")]
    blob_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview_blob_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    extension: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview_extension: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    alt_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ocr_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hyperlink_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offset_horizontal: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offset_vertical: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<f32>,
    is_background: bool,
    note_tags: Vec<NoteTagIr>,
}

#[derive(Serialize)]
struct EmbeddedFileIr {
    filename: String,
    file_type: &'static str,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    blob_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_blob_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offset_horizontal: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offset_vertical: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<f32>,
    note_tags: Vec<NoteTagIr>,
}

#[derive(Serialize)]
struct InkBBoxIr {
    x: f32,
    y: f32,
    width: f32,
    height: f32,
}

#[derive(Serialize)]
struct InkIr {
    #[serde(skip_serializing_if = "Option::is_none")]
    offset_horizontal: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offset_vertical: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bounding_box: Option<InkBBoxIr>,
    strokes: Vec<InkStrokeIr>,
}

#[derive(Serialize)]
struct InkStrokeIr {
    points: Vec<[f32; 2]>,
    width: f32,
    height: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    color: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    transparency: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pen_tip: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    recognized_word: Option<String>,
}

/* ── Serialization Helpers ──────────────────────────────────────────────── */

fn alignment_str(align: ParagraphAlignment) -> &'static str {
    match align {
        ParagraphAlignment::Left => "left",
        ParagraphAlignment::Center => "center",
        ParagraphAlignment::Right => "right",
        ParagraphAlignment::Unknown => "left",
    }
}

fn is_monospace_font(font: Option<&str>) -> bool {
    let Some(f) = font else {
        return false;
    };
    let lower = f.to_ascii_lowercase();
    lower.contains("mono")
        || lower.contains("consolas")
        || lower.contains("courier")
        || lower.contains("fira code")
        || lower.contains("jetbrains")
        || lower.contains("menlo")
        || lower.contains("cascadia")
}

fn convert_note_tags(tags: &[NoteTag]) -> Vec<NoteTagIr> {
    tags.iter()
        .map(|tag| {
            let status = tag.item_status();
            let def = tag.definition();
            NoteTagIr {
                label: def.map(|d| d.label().to_string()),
                shape: def.map(|d| format!("{:?}", d.shape())),
                completed: status.completed(),
                disabled: status.disabled(),
                task_tag: status.task_tag(),
                highlight_color: def.and_then(|d| d.highlight_color().and_then(color_ref_to_hex)),
                text_color: def.and_then(|d| d.text_color().and_then(color_ref_to_hex)),
            }
        })
        .collect()
}

fn math_type_name(kind: MathObjectType) -> String {
    format!("{kind:?}")
}

fn convert_rich_text(rt: &RichText) -> RichTextIr {
    let raw_text = rt.text();
    let hyperlinks = rt.hyperlinks();
    let styles = rt.text_run_formatting();
    let indices = rt.text_run_indices();
    let para = rt.paragraph_style();

    // Build UTF-16 code-unit -> UTF-8 byte offset lookup for O(1) exact slicing.
    let mut utf16_to_byte = Vec::new();
    let mut byte_pos = 0usize;
    for ch in raw_text.chars() {
        let len_utf16 = ch.len_utf16();
        let len_utf8 = ch.len_utf8();
        for _ in 0..len_utf16 {
            utf16_to_byte.push(byte_pos);
        }
        byte_pos += len_utf8;
    }
    utf16_to_byte.push(raw_text.len());
    let total_utf16 = (utf16_to_byte.len() - 1) as u32;

    // Raw text runs aligned with ParagraphStyling array (matching onenote_parser semantics).
    let mut raw_spans: Vec<(u32, u32, &ParagraphStyling)> = Vec::new();
    if styles.is_empty() {
        raw_spans.push((0, total_utf16, para));
    } else {
        let mut cursor = 0u32;
        for (i, style) in styles.iter().enumerate() {
            let end = indices
                .get(i)
                .copied()
                .unwrap_or(total_utf16)
                .min(total_utf16)
                .max(cursor);
            if end > cursor {
                raw_spans.push((cursor, end, style));
            }
            cursor = end;
        }
        if cursor < total_utf16 {
            raw_spans.push((cursor, total_utf16, para));
        }
    }

    // Break points = raw span boundaries union hyperlink boundaries.
    let mut breaks = vec![0u32, total_utf16];
    for &(s, e, _) in &raw_spans {
        breaks.push(s);
        breaks.push(e);
    }
    for link in &hyperlinks {
        breaks.push(link.start().min(total_utf16));
        breaks.push(link.end().min(total_utf16));
    }
    breaks.sort_unstable();
    breaks.dedup();

    let mut runs: Vec<TextRunIr> = Vec::new();
    let mut visible_text = String::with_capacity(raw_text.len());

    for win in breaks.windows(2) {
        let s = win[0];
        let e = win[1];
        if s >= e {
            continue;
        }
        let raw_style = raw_spans
            .iter()
            .find(|&&(rs, re, _)| rs <= s && e <= re)
            .map(|&(_, _, st)| st)
            .unwrap_or(para);
        if raw_style.hidden() {
            continue;
        }

        let b_start = utf16_to_byte[s as usize];
        let b_end = utf16_to_byte[e as usize];
        let slice_str = &raw_text[b_start..b_end];
        if slice_str.is_empty() {
            continue;
        }
        visible_text.push_str(slice_str);

        let link_target = hyperlinks
            .iter()
            .find(|l| l.start() <= s && e <= l.end())
            .map(|l| l.target().to_string());

        let font = raw_style.font().or_else(|| para.font());
        let style_id = raw_style.style_id().or_else(|| para.style_id());
        let is_code = is_monospace_font(font)
            || style_id
                .map(|id| id.eq_ignore_ascii_case("code"))
                .unwrap_or(false);

        let run = TextRunIr {
            text: slice_str.to_string(),
            bold: raw_style.bold(),
            italic: raw_style.italic(),
            underline: raw_style.underline(),
            strikethrough: raw_style.strikethrough(),
            superscript: raw_style.superscript(),
            subscript: raw_style.subscript(),
            code: is_code,
            math: raw_style.math_formatting(),
            font_size: raw_style.font_size().or_else(|| para.font_size()),
            color: raw_style.font_color().and_then(color_ref_to_hex),
            highlight: raw_style.highlight().and_then(color_ref_to_hex),
            link: link_target,
        };

        if let Some(prev) = runs.last_mut() {
            let same_fmt = prev.bold == run.bold
                && prev.italic == run.italic
                && prev.underline == run.underline
                && prev.strikethrough == run.strikethrough
                && prev.superscript == run.superscript
                && prev.subscript == run.subscript
                && prev.code == run.code
                && prev.math == run.math
                && prev.font_size == run.font_size
                && prev.color == run.color
                && prev.highlight == run.highlight
                && prev.link == run.link;
            if same_fmt {
                prev.text.push_str(&run.text);
                continue;
            }
        }
        runs.push(run);
    }

    let math_objects = rt
        .math_inline_objects()
        .iter()
        .map(|m| MathObjectIr {
            object_type: math_type_name(m.object_type()),
            arg_count: m.arg_count(),
            ch: m.char().map(|c| c.to_string()),
            ch1: m.char1().map(|c| c.to_string()),
            ch2: m.char2().map(|c| c.to_string()),
        })
        .collect();

    let embedded_inks = rt
        .embedded_objects()
        .iter()
        .filter_map(|obj| match obj {
            onenote_parser::contents::EmbeddedObject::Ink(container) => {
                Some(convert_ink(container.ink()))
            }
            _ => None,
        })
        .collect();

    RichTextIr {
        text: visible_text,
        runs,
        style_id: para.style_id().map(str::to_string),
        font_size: para.font_size(),
        alignment: alignment_str(rt.paragraph_alignment()),
        note_tags: convert_note_tags(rt.note_tags()),
        math_objects,
        embedded_inks,
    }
}

fn convert_list(list: &List) -> ListIr {
    ListIr {
        list_format: list.list_format().iter().collect(),
        list_restart: list.list_restart(),
        list_font: list.list_font().map(str::to_string),
        bold: list.bold(),
        italic: list.italic(),
    }
}

fn convert_image(img: &Image, streamer: &mut BlobStreamer) -> ImageIr {
    let base_name = img.image_filename();
    let primary_blob_id = img.read().and_then(|reader| {
        streamer.stream_blob(
            0,
            base_name,
            img.extension(),
            img.size().unwrap_or(0),
            reader,
        )
    });
    let preview_blob_id = img
        .web_picture()
        .and_then(|pic| streamer.stream_picture(1, base_name, pic));

    ImageIr {
        blob_id: primary_blob_id,
        preview_blob_id,
        extension: img.extension().map(str::to_string),
        preview_extension: img
            .web_picture()
            .and_then(|pic| pic.extension().map(str::to_string)),
        filename: base_name.map(str::to_string),
        alt_text: img.alt_text().map(str::to_string),
        ocr_text: img.text().map(str::to_string),
        hyperlink_url: img.hyperlink_url().map(str::to_string),
        offset_horizontal: img.offset_horizontal(),
        offset_vertical: img.offset_vertical(),
        width: img.layout_max_width().or_else(|| img.picture_width()),
        height: img.layout_max_height().or_else(|| img.picture_height()),
        is_background: img.is_background(),
        note_tags: convert_note_tags(img.note_tags()),
    }
}

fn convert_embedded_file(file: &EmbeddedFile, streamer: &mut BlobStreamer) -> EmbeddedFileIr {
    let filename = file.filename().to_string();
    let blob_id = streamer.stream_blob(2, Some(&filename), None, file.size(), file.read());
    let icon_blob_id = file
        .icon()
        .and_then(|pic| streamer.stream_picture(3, Some(&filename), pic));

    let file_type = match file.file_type() {
        FileType::Audio => "audio",
        FileType::Video => "video",
        FileType::Unknown => "unknown",
    };

    EmbeddedFileIr {
        filename,
        file_type,
        size: file.size(),
        blob_id,
        icon_blob_id,
        offset_horizontal: file.offset_horizontal(),
        offset_vertical: file.offset_vertical(),
        width: file.layout_max_width(),
        height: file.layout_max_height(),
        note_tags: convert_note_tags(file.note_tags()),
    }
}

fn collect_strokes(ink: &Ink, out: &mut Vec<InkStroke>) {
    let strokes = ink.ink_strokes();
    if !strokes.is_empty() {
        out.extend(strokes.iter().cloned());
    }
    for group in ink.child_groups() {
        collect_strokes(group, out);
    }
}

fn convert_ink(ink: &Ink) -> InkIr {
    let mut flat_strokes = Vec::new();
    collect_strokes(ink, &mut flat_strokes);

    let strokes = flat_strokes
        .into_iter()
        .map(|s| {
            let points = s
                .absolute_path()
                .into_iter()
                .map(|p| [p.x(), p.y()])
                .collect();
            InkStrokeIr {
                points,
                width: s.width(),
                height: s.height(),
                color: s.color(),
                transparency: s.transparency(),
                pen_tip: s.pen_tip(),
                recognized_word: s
                    .recognized_word()
                    .and_then(|w| w.text().map(str::to_string)),
            }
        })
        .collect();

    InkIr {
        offset_horizontal: ink.offset_horizontal(),
        offset_vertical: ink.offset_vertical(),
        bounding_box: ink.bounding_box().map(|b| InkBBoxIr {
            x: b.x(),
            y: b.y(),
            width: b.width(),
            height: b.height(),
        }),
        strokes,
    }
}

fn convert_table(table: &Table, streamer: &mut BlobStreamer) -> TableIr {
    let contents = table
        .contents()
        .iter()
        .map(|row| {
            row.contents()
                .iter()
                .map(|cell| TableCellIr {
                    background_color: cell.background_color().map(color_to_hex),
                    elements: cell
                        .contents()
                        .iter()
                        .map(|el| convert_outline_element(el, streamer))
                        .collect(),
                })
                .collect()
        })
        .collect();

    TableIr {
        rows: table.rows(),
        cols: table.cols(),
        borders_visible: table.borders_visible(),
        col_widths: table.col_widths().to_vec(),
        note_tags: convert_note_tags(table.note_tags()),
        contents,
    }
}

fn convert_content(content: &Content, streamer: &mut BlobStreamer) -> ContentIr {
    match content {
        Content::RichText(rt) => ContentIr::RichText(convert_rich_text(rt)),
        Content::Table(t) => ContentIr::Table(convert_table(t, streamer)),
        Content::Image(img) => ContentIr::Image(convert_image(img, streamer)),
        Content::EmbeddedFile(file) => {
            ContentIr::EmbeddedFile(convert_embedded_file(file, streamer))
        }
        Content::Ink(ink) => ContentIr::Ink(convert_ink(ink)),
        Content::Unknown => ContentIr::Unknown,
    }
}

fn convert_outline_element(
    el: &onenote_parser::contents::OutlineElement,
    streamer: &mut BlobStreamer,
) -> OutlineElementIr {
    OutlineElementIr {
        child_level: el.child_level(),
        lists: el.list_contents().iter().map(convert_list).collect(),
        contents: el
            .contents()
            .iter()
            .map(|c| convert_content(c, streamer))
            .collect(),
        children: el
            .children()
            .iter()
            .map(|item| convert_outline_item(item, streamer))
            .collect(),
    }
}

fn convert_outline_item(item: &OutlineItem, streamer: &mut BlobStreamer) -> OutlineItemIr {
    match item {
        OutlineItem::Element(el) => OutlineItemIr::Element(convert_outline_element(el, streamer)),
        OutlineItem::Group(grp) => OutlineItemIr::Group {
            child_level: grp.child_level(),
            items: grp
                .outlines()
                .iter()
                .map(|child| convert_outline_item(child, streamer))
                .collect(),
        },
    }
}

fn convert_outline(outline: &Outline, streamer: &mut BlobStreamer) -> OutlineIr {
    OutlineIr {
        child_level: outline.child_level(),
        offset_horizontal: outline.offset_horizontal(),
        offset_vertical: outline.offset_vertical(),
        layout_max_width: outline.layout_max_width(),
        layout_reserved_width: outline.layout_reserved_width(),
        layout_minimum_width: outline.layout_minimum_outline_width(),
        layout_max_height: outline.layout_max_height(),
        is_layout_size_set_by_user: outline.is_layout_size_set_by_user(),
        indents: outline.indents().to_vec(),
        items: outline
            .items()
            .iter()
            .map(|item| convert_outline_item(item, streamer))
            .collect(),
    }
}

fn convert_page(page: &Page, streamer: &mut BlobStreamer) -> PageIr {
    let title = page
        .title_text()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("无标题页面")
        .to_string();

    let title_outline = page.title().map(|t| TitleIr {
        offset_horizontal: t.offset_horizontal(),
        offset_vertical: t.offset_vertical(),
        contents: t
            .contents()
            .iter()
            .map(|o| convert_outline(o, streamer))
            .collect(),
    });

    let recognized_lines = page.ink_recognition().map(|rec| {
        rec.lines()
            .iter()
            .map(|line| {
                line.words()
                    .iter()
                    .filter_map(|w| w.text())
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
    });

    let contents = page
        .contents()
        .iter()
        .map(|pc| match pc {
            PageContent::Outline(o) => PageContentIr::Outline(convert_outline(o, streamer)),
            PageContent::Image(img) => PageContentIr::Image(convert_image(img, streamer)),
            PageContent::EmbeddedFile(file) => {
                PageContentIr::EmbeddedFile(convert_embedded_file(file, streamer))
            }
            PageContent::Ink(ink) => PageContentIr::Ink(convert_ink(ink)),
            PageContent::Unknown => PageContentIr::Unknown,
        })
        .collect();

    PageIr {
        id: page.link_target_id().to_string(),
        title,
        level: page.level(),
        created_at: page.created_time().to_string(),
        updated_at: page.updated_time().to_string(),
        author: page.author().map(str::to_string),
        height: page.height(),
        title_outline,
        recognized_lines,
        contents,
    }
}

fn convert_section(section: &Section) -> SectionIr {
    let mut streamer = BlobStreamer::new();
    let mut warnings: Vec<String> = section
        .report()
        .warnings()
        .iter()
        .map(|w| match w.page() {
            Some((_, page_title)) => format!("[{page_title}] {}", w.message()),
            None => w.message().to_string(),
        })
        .collect();

    let mut pages = Vec::new();
    for series in section.page_series() {
        for page in series.pages() {
            pages.push(convert_page(page, &mut streamer));
        }
    }
    warnings.extend(streamer.warnings);

    SectionIr {
        display_name: section.display_name().to_string(),
        file_identity: format!("{:?}", section.file_identity()),
        color: section.color().map(color_to_hex),
        warnings,
        pages,
    }
}

fn parse_section_impl(section_name: &str) -> Result<SectionIr, (bool, String)> {
    let leaf = section_name
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("section.one");
    let target_path = format!("/{leaf}");

    let raw_source = HostFileSource::from_host().map_err(|e| (false, e.to_string()))?;
    let source: Arc<dyn FileSource> = Arc::new(CachedFileSource::new(raw_source));
    let state = SingleSectionState {
        target_path: target_path.clone(),
        source: Arc::clone(&source),
    };
    let fs = SingleSectionFs { state: &state };
    let parser = Parser::new_with_fs(fs);

    match parser.parse_section(TypedPath::unix(target_path.as_bytes())) {
        Ok(section) => Ok(convert_section(&section)),
        Err(err) => {
            let msg = err.to_string();
            let encrypted = is_encrypted_section_error(&msg, &parser, &source);
            Err((encrypted, msg))
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn parse_section(name_ptr: *const u8, name_len: usize) -> i32 {
    let name = if name_ptr.is_null() || name_len == 0 {
        "section.one".to_string()
    } else {
        let bytes = unsafe { slice::from_raw_parts(name_ptr, name_len) };
        String::from_utf8_lossy(bytes).into_owned()
    };

    match parse_section_impl(&name) {
        Ok(section) => finish_json(
            &SectionResponseOut {
                ok: true,
                encrypted: false,
                error: None,
                section: Some(section),
            },
            true,
        ),
        Err((encrypted, error)) => finish_json(
            &SectionResponseOut {
                ok: false,
                encrypted,
                error: Some(error),
                section: None,
            },
            false,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::sanitize_relative_path;

    #[test]
    fn sanitize_rejects_dangerous_paths() {
        assert!(sanitize_relative_path("../secret.one").is_err());
        assert!(sanitize_relative_path(r"a\..\..\secret.one").is_err());
        assert!(sanitize_relative_path("/etc/passwd").is_err());
        assert!(sanitize_relative_path(r"C:\secret.one").is_err());
        assert!(sanitize_relative_path("COM1.one").is_err());
        assert!(sanitize_relative_path("dir/nul.onetoc2").is_err());
        assert!(sanitize_relative_path("bad\x00name.one").is_err());
        assert_eq!(
            sanitize_relative_path(r".\Sub Group\Notes.one").unwrap(),
            "Sub Group/Notes.one"
        );
    }
}
