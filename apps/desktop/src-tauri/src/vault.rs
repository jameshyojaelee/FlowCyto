use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;
use thiserror::Error;

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub(crate) const UNIX_O_NOFOLLOW_NONBLOCK: i32 = 0x0100 | 0x0004;
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
pub(crate) const UNIX_O_NOFOLLOW_NONBLOCK: i32 = 0o400000 | 0o4000;
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
pub(crate) const UNIX_O_NOFOLLOW_NONBLOCK: i32 = 0o200000 | 0o4000;
#[cfg(all(
    unix,
    not(any(
        target_os = "macos",
        target_os = "ios",
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64")
    ))
))]
pub(crate) const UNIX_O_NOFOLLOW_NONBLOCK: i32 = 0;

pub(crate) fn open_regular_file_nofollow(path: &Path) -> Result<File, VaultError> {
    let lmeta = fs::symlink_metadata(path)?;
    if lmeta.file_type().is_symlink() {
        return Err(VaultError::OutsideVault(format!(
            "refusing to open symlink: {}",
            path.display()
        )));
    }
    if !lmeta.file_type().is_file() {
        return Err(VaultError::InvalidPath(format!(
            "path is not a regular file: {}",
            path.display()
        )));
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    if UNIX_O_NOFOLLOW_NONBLOCK != 0 {
        opts.custom_flags(UNIX_O_NOFOLLOW_NONBLOCK);
    }
    let file = opts.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(VaultError::InvalidPath(format!(
            "path is not a regular file: {}",
            path.display()
        )));
    }
    Ok(file)
}

pub(crate) fn create_dir_all_0700(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder.create(dir)
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)
    }
}

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

pub const MAX_FCS_PAR: usize = 4096;
pub const MAX_FCS_TEXT_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_FCS_STREAM_CHUNK_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_WORKSPACE_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_VAULT_READ_BYTES: u64 = 512 * 1024 * 1024;
pub const MAX_VAULT_WALK_DEPTH: usize = 16;
pub const MAX_VAULT_WALK_ENTRIES: usize = 10_000;

fn validate_workspace_extension(path: &Path) -> Result<(), VaultError> {
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| {
            VaultError::InvalidPath(format!(
                "workspace file must end with .flowcyto.json or .flowcyto: {}",
                path.display()
            ))
        })?;
    let lower = file_name.to_ascii_lowercase();
    let is_valid = (lower.ends_with(".flowcyto.json") && lower != ".flowcyto.json")
        || (lower.ends_with(".flowcyto") && lower != ".flowcyto");
    if !is_valid {
        return Err(VaultError::InvalidPath(format!(
            "workspace file must end with .flowcyto.json or .flowcyto: {}",
            path.display()
        )));
    }
    Ok(())
}

#[derive(Debug, Error)]
pub enum VaultError {
    #[error("path escapes vault boundary: {0}")]
    OutsideVault(String),
    #[error("invalid vault path: {0}")]
    InvalidPath(String),
    #[error("vault entry not found: {0}")]
    NotFound(String),
    #[error("invalid FCS stream header: {0}")]
    FcsFormat(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileEntry {
    pub relative_path: String,
    pub extension: String,
    pub size_bytes: u64,
    pub modified_unix_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FcsStreamHeader {
    pub version: String,
    pub event_count: usize,
    pub channel_count: usize,
    pub channel_names: Vec<String>,
    pub channel_stains: Vec<Option<String>>,
    pub channel_ranges: Vec<f64>,
    pub little_endian: bool,
    pub data_start: u64,
    pub data_end: u64,
    pub keywords: BTreeMap<String, String>,
}

/// Streaming FCS 3.x binary listmode reader backed by a buffered file handle so multi-million-event
/// datasets can be processed incrementally without loading the entire file into RAM.
pub struct FcsStreamReader {
    reader: BufReader<File>,
    header: FcsStreamHeader,
    channel_layouts: Vec<FcsChannelLayout>,
    stride: usize,
    all_float32: bool,
    events_read: usize,
}

impl FcsStreamReader {
    /// Opens an `.fcs` file at `path` for streaming chunked binary reads, validating regular-file
    /// metadata, header/TEXT/STEXT bounds, `$MODE=L`, `$DATATYPE` (`F`/`D`/`I`) and per-channel
    /// `$PnDATATYPE` (FCS 3.2 §3.2.21), `$PnB`, `$BYTEORD`, and strict non-zero `$BEGINDATA` resolution.
    pub(crate) fn open_file(path: &Path) -> Result<Self, VaultError> {
        let file = open_regular_file_nofollow(path)?;
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(VaultError::InvalidPath(format!(
                "FCS path is not a regular file: {}",
                path.display()
            )));
        }
        let file_len = meta.len();
        if file_len < 58 {
            return Err(VaultError::FcsFormat(
                "file is shorter than 58-byte FCS header".to_string(),
            ));
        }

        let mut reader = BufReader::new(file);
        let mut header_bytes = [0u8; 58];
        reader.read_exact(&mut header_bytes)?;

        let version = std::str::from_utf8(&header_bytes[0..6])
            .map_err(|_| VaultError::FcsFormat("non-UTF8 FCS version header".to_string()))?
            .trim()
            .to_string();
        if !is_supported_fcs_version(&version) {
            return Err(VaultError::FcsFormat(format!(
                "unexpected FCS version magic: {version}"
            )));
        }

        let text_start = parse_header_offset_u64(&header_bytes[10..18])?;
        let text_end = parse_header_offset_u64(&header_bytes[18..26])?;
        let header_data_start = parse_header_offset_u64(&header_bytes[26..34])?;
        let header_data_end = parse_header_offset_u64(&header_bytes[34..42])?;

        if text_start < 58 || text_end < text_start || text_end >= file_len {
            return Err(VaultError::FcsFormat(
                "invalid TEXT segment bounds".to_string(),
            ));
        }

        let text_len_u64 = (text_end - text_start)
            .checked_add(1)
            .ok_or_else(|| VaultError::FcsFormat("TEXT segment length overflow".to_string()))?;
        if text_len_u64 > MAX_FCS_TEXT_BYTES {
            return Err(VaultError::FcsFormat(format!(
                "TEXT segment exceeds maximum allowed size of {MAX_FCS_TEXT_BYTES} bytes"
            )));
        }
        let text_len = usize::try_from(text_len_u64)
            .map_err(|_| VaultError::FcsFormat("TEXT segment length overflow".to_string()))?;
        let mut text_buf = vec![0u8; text_len];
        reader.seek(SeekFrom::Start(text_start))?;
        reader.read_exact(&mut text_buf)?;

        let mut keywords = parse_fcs_text_keywords(&text_buf)?;

        // Parse and merge Supplemental TEXT ($BEGINSTEXT / $ENDSTEXT) if present.
        let stext_bounds = resolve_stext_bounds(&keywords, file_len)?;
        if let Some((st_start, st_end)) = stext_bounds {
            let st_len_u64 = (st_end - st_start)
                .checked_add(1)
                .ok_or_else(|| VaultError::FcsFormat("STEXT segment length overflow".to_string()))?;
            let st_len = usize::try_from(st_len_u64)
                .map_err(|_| VaultError::FcsFormat("STEXT segment length overflow".to_string()))?;
            let mut st_buf = vec![0u8; st_len];
            reader.seek(SeekFrom::Start(st_start))?;
            reader.read_exact(&mut st_buf)?;
            let supp = parse_fcs_text_keywords(&st_buf)?;
            for (k, v) in supp {
                keywords.insert(k, v);
            }
        }

        let datatype = keywords
            .get("$DATATYPE")
            .map(|s| s.trim().to_ascii_uppercase())
            .unwrap_or_default();
        if !matches!(datatype.as_str(), "F" | "D" | "I") {
            return Err(VaultError::FcsFormat(format!(
                "streaming reader supports binary $DATATYPE F/D/I, got '{datatype}'"
            )));
        }

        let mode = keywords
            .get("$MODE")
            .map(|s| s.trim().to_ascii_uppercase())
            .unwrap_or_else(|| "L".to_string());
        if mode != "L" {
            return Err(VaultError::FcsFormat(format!(
                "unsupported $MODE '{mode}', expected listmode 'L'"
            )));
        }

        let par_raw = keywords
            .get("$PAR")
            .ok_or_else(|| VaultError::FcsFormat("missing $PAR keyword".to_string()))?
            .trim();
        if par_raw.is_empty() || !par_raw.bytes().all(|b| b.is_ascii_digit()) {
            return Err(VaultError::FcsFormat(format!("invalid $PAR: '{par_raw}'")));
        }
        let par: usize = par_raw
            .parse()
            .map_err(|_| VaultError::FcsFormat("invalid $PAR".to_string()))?;
        if par == 0 || par > MAX_FCS_PAR {
            return Err(VaultError::FcsFormat(format!(
                "$PAR must be in 1..={MAX_FCS_PAR}, got {par}"
            )));
        }

        let tot_raw = keywords
            .get("$TOT")
            .ok_or_else(|| VaultError::FcsFormat("missing $TOT keyword".to_string()))?
            .trim();
        if tot_raw.is_empty() || !tot_raw.bytes().all(|b| b.is_ascii_digit()) {
            return Err(VaultError::FcsFormat(format!("invalid $TOT: '{tot_raw}'")));
        }
        let tot: usize = tot_raw
            .parse()
            .map_err(|_| VaultError::FcsFormat("invalid $TOT".to_string()))?;

        let little_endian = parse_fcs_byte_order(&keywords)?;
        let (channel_layouts, stride, all_float32) =
            validate_fcs_binary_channels(&keywords, par, &datatype)?;

        let (data_start, data_end, _expected_bytes) = resolve_fcs_data_bounds_with_stride(
            header_data_start,
            header_data_end,
            text_start,
            text_end,
            stext_bounds,
            &keywords,
            tot,
            par,
            stride as u64,
            file_len,
        )?;

        let mut channel_names = Vec::with_capacity(par);
        let mut channel_stains = Vec::with_capacity(par);
        let mut channel_ranges = Vec::with_capacity(par);
        for layout in &channel_layouts {
            channel_names.push(layout.name.clone());
            channel_stains.push(layout.stain.clone());
            channel_ranges.push(layout.range);
        }

        if tot > 0 {
            reader.seek(SeekFrom::Start(data_start))?;
        }

        Ok(FcsStreamReader {
            reader,
            header: FcsStreamHeader {
                version,
                event_count: tot,
                channel_count: par,
                channel_names,
                channel_stains,
                channel_ranges,
                little_endian,
                data_start,
                data_end,
                keywords,
            },
            channel_layouts,
            stride,
            all_float32,
            events_read: 0,
        })
    }

    pub fn header(&self) -> &FcsStreamHeader {
        &self.header
    }

    pub fn events_read(&self) -> usize {
        self.events_read
    }

    pub fn remaining_events(&self) -> usize {
        self.header.event_count.saturating_sub(self.events_read)
    }

    /// Reads up to `max_events` events into columnar `Vec<Vec<f32>>` (`channel_count` columns),
    /// bounded to at most `MAX_FCS_STREAM_CHUNK_BYTES` (16 MiB) of raw event data per chunk.
    /// Returns `Ok(None)` when EOF is reached.
    pub fn read_chunk_columnar(
        &mut self,
        max_events: usize,
    ) -> Result<Option<Vec<Vec<f32>>>, VaultError> {
        if max_events == 0 {
            return Err(VaultError::InvalidPath(
                "max_events must be greater than 0".to_string(),
            ));
        }

        let remaining = self.remaining_events();
        if remaining == 0 {
            return Ok(None);
        }

        let par = self.header.channel_count;
        let stride = self.stride;
        if stride == 0 {
            return Err(VaultError::FcsFormat("invalid zero channel stride".to_string()));
        }
        let max_events_by_bytes = (MAX_FCS_STREAM_CHUNK_BYTES / stride).max(1);
        let to_read = remaining.min(max_events).min(max_events_by_bytes);
        let byte_count = to_read
            .checked_mul(stride)
            .ok_or_else(|| VaultError::FcsFormat("chunk byte size overflow".to_string()))?;

        let mut buf = vec![0u8; byte_count];
        self.reader.read_exact(&mut buf)?;

        let mut columns: Vec<Vec<f32>> = (0..par).map(|_| Vec::with_capacity(to_read)).collect();
        let little = self.header.little_endian;

        let mut offset = 0usize;
        if self.all_float32 {
            for _ in 0..to_read {
                for col in &mut columns {
                    let raw = [
                        buf[offset],
                        buf[offset + 1],
                        buf[offset + 2],
                        buf[offset + 3],
                    ];
                    let val = if little {
                        f32::from_le_bytes(raw)
                    } else {
                        f32::from_be_bytes(raw)
                    };
                    col.push(val);
                    offset += 4;
                }
            }
        } else {
            for _ in 0..to_read {
                for (col, layout) in columns.iter_mut().zip(self.channel_layouts.iter()) {
                    col.push(decode_fcs_channel_value(&buf, offset, layout, little));
                    offset += layout.byte_width;
                }
            }
        }

        self.events_read += to_read;
        Ok(Some(columns))
    }
}

/// Local filesystem workspace vault with canonical path containment and atomic persistence.
#[derive(Debug, Clone)]
pub struct WorkspaceVault {
    root: PathBuf,
}

impl WorkspaceVault {
    pub fn open(root: impl AsRef<Path>) -> Result<Self, VaultError> {
        let root_ref = root.as_ref();
        if !root_ref.exists() {
            return Err(VaultError::NotFound(root_ref.display().to_string()));
        }
        let canon = fs::canonicalize(root_ref)?;
        if !canon.is_dir() {
            return Err(VaultError::InvalidPath(format!(
                "vault root is not a directory: {}",
                canon.display()
            )));
        }
        Ok(Self { root: canon })
    }

    pub fn open_or_create(root: impl AsRef<Path>) -> Result<Self, VaultError> {
        fs::create_dir_all(root.as_ref())?;
        Self::open(root)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Resolves `requested` inside the vault root while blocking:
    /// - parent-directory traversal (`..`)
    /// - absolute paths outside the vault
    /// - symlinks (including intermediate directory symlinks and dangling symlinks)
    ///   pointing outside the canonical vault root.
    pub fn resolve_contained(&self, requested: impl AsRef<Path>) -> Result<PathBuf, VaultError> {
        let req = requested.as_ref();
        let raw_str = req.to_string_lossy();
        if raw_str.is_empty() || raw_str.contains('\0') {
            return Err(VaultError::InvalidPath(
                "path must be non-empty and must not contain NUL bytes".to_string(),
            ));
        }

        // Convert absolute paths inside the vault to relative paths; reject external absolute paths.
        let relative: PathBuf = if req.is_absolute() {
            if let Ok(stripped) = req.strip_prefix(&self.root) {
                stripped.to_path_buf()
            } else {
                // Attempt canonical match of the root prefix when e.g. /var vs /private/var on macOS.
                let mut existing_prefix = req.to_path_buf();
                let mut tail_components = Vec::new();
                while !existing_prefix.exists() && existing_prefix.symlink_metadata().is_err() {
                    if let Some(name) = existing_prefix.file_name() {
                        tail_components.push(name.to_os_string());
                    } else {
                        return Err(VaultError::OutsideVault(req.display().to_string()));
                    }
                    if !existing_prefix.pop() {
                        return Err(VaultError::OutsideVault(req.display().to_string()));
                    }
                }
                let canon_prefix = fs::canonicalize(&existing_prefix)
                    .map_err(|_| VaultError::OutsideVault(req.display().to_string()))?;
                if !canon_prefix.starts_with(&self.root) {
                    return Err(VaultError::OutsideVault(req.display().to_string()));
                }
                let mut rel = canon_prefix
                    .strip_prefix(&self.root)
                    .map_err(|_| VaultError::OutsideVault(req.display().to_string()))?
                    .to_path_buf();
                for seg in tail_components.into_iter().rev() {
                    rel.push(seg);
                }
                rel
            }
        } else {
            req.to_path_buf()
        };

        let mut current = self.root.clone();
        let mut saw_component = false;

        for comp in relative.components() {
            match comp {
                Component::CurDir => {}
                Component::Normal(seg) => {
                    saw_component = true;
                    current.push(seg);

                    // Inspect with symlink_metadata so even dangling symlinks are detected.
                    if let Ok(meta) = fs::symlink_metadata(&current) {
                        if meta.file_type().is_symlink() {
                            // Reject dangling symlinks or symlinks resolving outside the vault.
                            let canon = fs::canonicalize(&current)
                                .map_err(|_| VaultError::OutsideVault(req.display().to_string()))?;
                            if !canon.starts_with(&self.root) {
                                return Err(VaultError::OutsideVault(req.display().to_string()));
                            }
                            current = canon;
                        } else if let Ok(canon) = fs::canonicalize(&current) {
                            if !canon.starts_with(&self.root) {
                                return Err(VaultError::OutsideVault(req.display().to_string()));
                            }
                            current = canon;
                        }
                    }
                }
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(VaultError::OutsideVault(req.display().to_string()));
                }
            }
        }

        if !saw_component {
            return Err(VaultError::InvalidPath(
                "path must reference a file inside the vault".to_string(),
            ));
        }

        if !current.starts_with(&self.root) {
            return Err(VaultError::OutsideVault(req.display().to_string()));
        }

        Ok(current)
    }

    /// Writes raw bytes atomically via a unique same-directory temp file + `sync_all` + `rename`.
    pub fn write_bytes_atomic(
        &self,
        rel_path: impl AsRef<Path>,
        bytes: &[u8],
    ) -> Result<PathBuf, VaultError> {
        let target = self.resolve_contained(rel_path.as_ref())?;
        let parent = target
            .parent()
            .ok_or_else(|| VaultError::InvalidPath("target path has no parent".to_string()))?;

        create_dir_all_0700(parent)?;
        let canon_parent = fs::canonicalize(parent)?;
        if !canon_parent.starts_with(&self.root) {
            return Err(VaultError::OutsideVault(
                rel_path.as_ref().display().to_string(),
            ));
        }

        let file_name = target
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| VaultError::InvalidPath("invalid target file name".to_string()))?;

        let final_target = canon_parent.join(file_name);
        if let Ok(existing_meta) = fs::symlink_metadata(&final_target) {
            if existing_meta.file_type().is_symlink() {
                return Err(VaultError::OutsideVault(format!(
                    "refusing to overwrite symlink inside vault: {}",
                    final_target.display()
                )));
            }
            if existing_meta.file_type().is_dir() {
                return Err(VaultError::InvalidPath(format!(
                    "cannot overwrite directory with file: {}",
                    final_target.display()
                )));
            }
        }

        let pid = std::process::id();
        let (tmp_path, mut file) = loop {
            let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let candidate = canon_parent.join(format!(".{file_name}.{pid}.{seq}.tmp"));
            match fs::symlink_metadata(&candidate) {
                Ok(_) => continue,
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(VaultError::Io(e)),
            }
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                opts.mode(0o600);
                if UNIX_O_NOFOLLOW_NONBLOCK != 0 {
                    opts.custom_flags(UNIX_O_NOFOLLOW_NONBLOCK);
                }
            }
            match opts.open(&candidate) {
                Ok(f) => {
                    #[cfg(unix)]
                    let _ = fs::set_permissions(&candidate, fs::Permissions::from_mode(0o600));
                    break (candidate, f);
                }
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(VaultError::Io(e)),
            }
        };

        let write_result = (|| -> Result<(), VaultError> {
            file.write_all(bytes)?;
            file.flush()?;
            file.sync_all()?;
            Ok(())
        })();
        drop(file);

        if let Err(err) = write_result {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        if let Ok(existing_meta) = fs::symlink_metadata(&final_target) {
            if existing_meta.file_type().is_symlink() {
                let _ = fs::remove_file(&tmp_path);
                return Err(VaultError::OutsideVault(format!(
                    "refusing to overwrite symlink inside vault: {}",
                    final_target.display()
                )));
            }
        }
        if let Err(err) = fs::rename(&tmp_path, &final_target) {
            let _ = fs::remove_file(&tmp_path);
            return Err(VaultError::Io(err));
        }

        Ok(final_target)
    }

    /// Reads and parses a `.flowcyto.json` or `.flowcyto` workspace file inside the vault
    /// (bounded to `MAX_WORKSPACE_BYTES` and verified to be a regular file).
    pub fn read_workspace(
        &self,
        rel_path: impl AsRef<Path>,
    ) -> Result<serde_json::Value, VaultError> {
        validate_workspace_extension(rel_path.as_ref())?;
        let target = self.resolve_contained(rel_path.as_ref())?;
        validate_workspace_extension(&target)?;
        if !target.exists() {
            return Err(VaultError::NotFound(
                rel_path.as_ref().display().to_string(),
            ));
        }
        let bytes = read_bounded_regular_file(&target, MAX_WORKSPACE_BYTES)?;
        let raw = String::from_utf8(bytes)
            .map_err(|_| VaultError::InvalidPath("workspace file is not valid UTF-8".to_string()))?;
        let parsed: serde_json::Value = serde_json::from_str(&raw)?;
        Ok(parsed)
    }

    /// Serializes and atomically writes a `.flowcyto.json` or `.flowcyto` workspace file inside the vault.
    pub fn write_workspace(
        &self,
        rel_path: impl AsRef<Path>,
        workspace: &serde_json::Value,
    ) -> Result<PathBuf, VaultError> {
        validate_workspace_extension(rel_path.as_ref())?;
        let target = self.resolve_contained(rel_path.as_ref())?;
        validate_workspace_extension(&target)?;
        let mut serialized = serde_json::to_string_pretty(workspace)?;
        serialized.push('\n');
        self.write_bytes_atomic(rel_path, serialized.as_bytes())
    }

    /// Reads raw bytes from a contained regular file in the vault (bounded to `MAX_VAULT_READ_BYTES`).
    pub fn read_bytes(&self, rel_path: impl AsRef<Path>) -> Result<Vec<u8>, VaultError> {
        let target = self.resolve_contained(rel_path.as_ref())?;
        if !target.exists() {
            return Err(VaultError::NotFound(
                rel_path.as_ref().display().to_string(),
            ));
        }
        read_bounded_regular_file(&target, MAX_VAULT_READ_BYTES)
    }

    /// Recursively lists cytometry files (`.fcs`, `.lmd`, `.acs`) contained inside the vault.
    pub fn list_fcs_files(&self) -> Result<Vec<VaultFileEntry>, VaultError> {
        let mut entries = Vec::new();
        let mut visited_dirs = HashSet::new();
        self.walk_cytometry_files(&self.root, 0, &mut visited_dirs, &mut entries)?;
        entries.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
        Ok(entries)
    }

    fn walk_cytometry_files(
        &self,
        dir: &Path,
        depth: usize,
        visited_dirs: &mut HashSet<PathBuf>,
        out: &mut Vec<VaultFileEntry>,
    ) -> Result<(), VaultError> {
        if depth > MAX_VAULT_WALK_DEPTH || out.len() >= MAX_VAULT_WALK_ENTRIES {
            return Ok(());
        }

        let canon_dir = match fs::canonicalize(dir) {
            Ok(p) if p.starts_with(&self.root) => p,
            _ => return Ok(()),
        };
        if !visited_dirs.insert(canon_dir) {
            return Ok(());
        }

        let read_dir = match fs::read_dir(dir) {
            Ok(rd) => rd,
            Err(e) if e.kind() == ErrorKind::PermissionDenied => return Ok(()),
            Err(_) if depth > 0 => return Ok(()),
            Err(e) => return Err(VaultError::Io(e)),
        };

        for entry_res in read_dir {
            if out.len() >= MAX_VAULT_WALK_ENTRIES {
                break;
            }
            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => continue,
            };
            let file_name = entry.file_name();
            let name_str = file_name.to_string_lossy();
            if name_str.starts_with('.') {
                continue;
            }

            let path = entry.path();
            let canon = match fs::canonicalize(&path) {
                Ok(p) if p.starts_with(&self.root) => p,
                _ => continue,
            };

            let meta = match fs::metadata(&canon) {
                Ok(m) => m,
                Err(_) => continue,
            };

            if meta.is_dir() {
                self.walk_cytometry_files(&canon, depth + 1, visited_dirs, out)?;
            } else if meta.is_file() {
                let ext = path
                    .extension()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_ascii_lowercase())
                    .unwrap_or_default();
                if matches!(ext.as_str(), "fcs" | "lmd" | "acs") {
                    let rel = path
                        .strip_prefix(&self.root)
                        .unwrap_or(&path)
                        .to_string_lossy()
                        .replace('\\', "/");
                    let modified_unix_ms = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    out.push(VaultFileEntry {
                        relative_path: rel,
                        extension: ext,
                        size_bytes: meta.len(),
                        modified_unix_ms,
                    });
                }
            }
        }

        Ok(())
    }

    /// Opens an `.fcs` file inside the vault for streaming chunked float32 reads.
    pub fn open_fcs_stream(&self, rel_path: impl AsRef<Path>) -> Result<FcsStreamReader, VaultError> {
        let target = self.resolve_contained(rel_path.as_ref())?;
        if !target.exists() {
            return Err(VaultError::NotFound(
                rel_path.as_ref().display().to_string(),
            ));
        }
        FcsStreamReader::open_file(&target)
    }
}

pub(crate) fn read_bounded_regular_file(path: &Path, max_bytes: u64) -> Result<Vec<u8>, VaultError> {
    let file = open_regular_file_nofollow(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(VaultError::InvalidPath(format!(
            "path is not a regular file: {}",
            path.display()
        )));
    }
    if meta.len() > max_bytes {
        return Err(VaultError::InvalidPath(format!(
            "file exceeds maximum allowed size of {max_bytes} bytes (got {} bytes)",
            meta.len()
        )));
    }
    let cap = usize::try_from(meta.len().min(max_bytes)).unwrap_or(0);
    let mut buf = Vec::with_capacity(cap);
    let mut limited = file.take(max_bytes.saturating_add(1));
    limited.read_to_end(&mut buf)?;
    if (buf.len() as u64) > max_bytes {
        return Err(VaultError::InvalidPath(format!(
            "file exceeds maximum allowed size of {max_bytes} bytes"
        )));
    }
    Ok(buf)
}

pub(crate) fn is_supported_fcs_version(version: &str) -> bool {
    matches!(version, "FCS2.0" | "FCS3.0" | "FCS3.1" | "FCS3.2")
}

pub(crate) fn parse_header_offset_u64(slice: &[u8]) -> Result<u64, VaultError> {
    let s = std::str::from_utf8(slice)
        .map_err(|_| VaultError::FcsFormat("invalid ASCII offset in header".to_string()))?
        .trim();
    if s.is_empty() {
        return Ok(0);
    }
    s.parse::<u64>()
        .map_err(|_| VaultError::FcsFormat(format!("invalid numeric offset: {s}")))
}

pub(crate) fn resolve_stext_bounds(
    keywords: &BTreeMap<String, String>,
    file_len: u64,
) -> Result<Option<(u64, u64)>, VaultError> {
    let begin_stext = keywords
        .get("$BEGINSTEXT")
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let end_stext = keywords
        .get("$ENDSTEXT")
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);

    if begin_stext == 0 && end_stext == 0 {
        return Ok(None);
    }
    if begin_stext < 58 || end_stext < begin_stext || end_stext >= file_len {
        return Err(VaultError::FcsFormat(format!(
            "invalid STEXT segment bounds [{begin_stext}, {end_stext}] for file length {file_len}"
        )));
    }
    let stext_len = (end_stext - begin_stext)
        .checked_add(1)
        .ok_or_else(|| VaultError::FcsFormat("STEXT segment length overflow".to_string()))?;
    if stext_len > MAX_FCS_TEXT_BYTES {
        return Err(VaultError::FcsFormat(format!(
            "STEXT segment exceeds maximum allowed size of {MAX_FCS_TEXT_BYTES} bytes"
        )));
    }
    Ok(Some((begin_stext, end_stext)))
}

pub(crate) fn parse_fcs_byte_order(keywords: &BTreeMap<String, String>) -> Result<bool, VaultError> {
    let raw = keywords
        .get("$BYTEORD")
        .map(|s| s.as_str())
        .unwrap_or("1,2,3,4");
    let compact: String = raw.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    match compact.as_str() {
        "1,2,3,4" | "1,2" | "1,2,3,4,5,6,7,8" | "1" => Ok(true),
        "4,3,2,1" | "2,1" | "8,7,6,5,4,3,2,1" => Ok(false),
        other => Err(VaultError::FcsFormat(format!(
            "unsupported $BYTEORD: '{other}'"
        ))),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FcsChannelDataType {
    Float32,
    Float64,
    Uint8,
    Uint16,
    Uint24,
    Uint32,
    Uint64,
}

#[derive(Debug, Clone)]
pub(crate) struct FcsChannelLayout {
    pub name: String,
    pub stain: Option<String>,
    pub range: f64,
    pub data_type: FcsChannelDataType,
    pub byte_width: usize,
    pub int_mask: Option<u64>,
    pub amp_f1: f64,
    pub amp_f2: f64,
    pub inv_gain: f64,
}

#[inline]
pub(crate) fn decode_fcs_channel_value(
    buf: &[u8],
    off: usize,
    layout: &FcsChannelLayout,
    little_endian: bool,
) -> f32 {
    match layout.data_type {
        FcsChannelDataType::Float32 => {
            let raw = [buf[off], buf[off + 1], buf[off + 2], buf[off + 3]];
            if little_endian {
                f32::from_le_bytes(raw)
            } else {
                f32::from_be_bytes(raw)
            }
        }
        FcsChannelDataType::Float64 => {
            let raw = [
                buf[off],
                buf[off + 1],
                buf[off + 2],
                buf[off + 3],
                buf[off + 4],
                buf[off + 5],
                buf[off + 6],
                buf[off + 7],
            ];
            let v64 = if little_endian {
                f64::from_le_bytes(raw)
            } else {
                f64::from_be_bytes(raw)
            };
            v64 as f32
        }
        FcsChannelDataType::Uint8
        | FcsChannelDataType::Uint16
        | FcsChannelDataType::Uint24
        | FcsChannelDataType::Uint32
        | FcsChannelDataType::Uint64 => {
            let mut raw_u64 = match layout.data_type {
                FcsChannelDataType::Uint8 => buf[off] as u64,
                FcsChannelDataType::Uint16 => {
                    let b = [buf[off], buf[off + 1]];
                    (if little_endian {
                        u16::from_le_bytes(b)
                    } else {
                        u16::from_be_bytes(b)
                    }) as u64
                }
                FcsChannelDataType::Uint24 => {
                    if little_endian {
                        (buf[off] as u64)
                            | ((buf[off + 1] as u64) << 8)
                            | ((buf[off + 2] as u64) << 16)
                    } else {
                        ((buf[off] as u64) << 16)
                            | ((buf[off + 1] as u64) << 8)
                            | (buf[off + 2] as u64)
                    }
                }
                FcsChannelDataType::Uint32 => {
                    let b = [buf[off], buf[off + 1], buf[off + 2], buf[off + 3]];
                    (if little_endian {
                        u32::from_le_bytes(b)
                    } else {
                        u32::from_be_bytes(b)
                    }) as u64
                }
                FcsChannelDataType::Uint64 => {
                    let b = [
                        buf[off],
                        buf[off + 1],
                        buf[off + 2],
                        buf[off + 3],
                        buf[off + 4],
                        buf[off + 5],
                        buf[off + 6],
                        buf[off + 7],
                    ];
                    if little_endian {
                        u64::from_le_bytes(b)
                    } else {
                        u64::from_be_bytes(b)
                    }
                }
                _ => unreachable!(),
            };
            if let Some(mask) = layout.int_mask {
                raw_u64 &= mask;
            }
            let raw_f64 = raw_u64 as f64;
            if layout.amp_f1 > 0.0 {
                let f2_eff = if layout.amp_f2 > 0.0 {
                    layout.amp_f2
                } else {
                    1.0
                };
                let exp = (layout.amp_f1 * raw_f64) / layout.range;
                if exp > 38.0 {
                    3.4e38_f32
                } else {
                    let decoded = f2_eff * 10.0_f64.powf(exp);
                    if decoded.is_finite() {
                        decoded as f32
                    } else {
                        3.4e38_f32
                    }
                }
            } else if layout.inv_gain != 1.0 {
                (raw_f64 * layout.inv_gain) as f32
            } else {
                raw_f64 as f32
            }
        }
    }
}

pub(crate) fn validate_fcs_binary_channels(
    keywords: &BTreeMap<String, String>,
    par: usize,
    global_datatype: &str,
) -> Result<(Vec<FcsChannelLayout>, usize, bool), VaultError> {
    let mut channels = Vec::with_capacity(par);
    let mut stride = 0usize;
    let mut all_float32 = true;

    for i in 1..=par {
        let ch_dt = keywords
            .get(&format!("$P{i}DATATYPE"))
            .map(|s| s.trim().to_ascii_uppercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| global_datatype.to_string());

        if !matches!(ch_dt.as_str(), "F" | "D" | "I") {
            return Err(VaultError::FcsFormat(format!(
                "unsupported $P{i}DATATYPE='{ch_dt}' (expected F, D, or I)"
            )));
        }

        let default_bits = match ch_dt.as_str() {
            "D" => 64usize,
            _ => 32usize,
        };
        let bits: usize = match keywords.get(&format!("$P{i}B")) {
            Some(bits_raw) => bits_raw.trim().parse().map_err(|_| {
                VaultError::FcsFormat(format!(
                    "invalid $P{i}B='{}' for $P{i}DATATYPE={ch_dt}",
                    bits_raw.trim()
                ))
            })?,
            None => default_bits,
        };

        let (data_type, byte_width) = match ch_dt.as_str() {
            "F" => {
                if bits != 32 {
                    return Err(VaultError::FcsFormat(format!(
                        "unsupported $P{i}B='{bits}' for $P{i}DATATYPE=F (expected 32)"
                    )));
                }
                (FcsChannelDataType::Float32, 4usize)
            }
            "D" => {
                if bits != 64 {
                    return Err(VaultError::FcsFormat(format!(
                        "unsupported $P{i}B='{bits}' for $P{i}DATATYPE=D (expected 64)"
                    )));
                }
                all_float32 = false;
                (FcsChannelDataType::Float64, 8usize)
            }
            "I" => {
                all_float32 = false;
                match bits {
                    8 => (FcsChannelDataType::Uint8, 1usize),
                    16 => (FcsChannelDataType::Uint16, 2usize),
                    24 => (FcsChannelDataType::Uint24, 3usize),
                    32 => (FcsChannelDataType::Uint32, 4usize),
                    64 => (FcsChannelDataType::Uint64, 8usize),
                    other => {
                        return Err(VaultError::FcsFormat(format!(
                            "unsupported $P{i}B='{other}' for $P{i}DATATYPE=I (supported: 8, 16, 24, 32, 64)"
                        )));
                    }
                }
            }
            _ => unreachable!(),
        };

        stride = stride
            .checked_add(byte_width)
            .ok_or_else(|| VaultError::FcsFormat("DATA stride overflow".to_string()))?;

        let name = keywords
            .get(&format!("$P{i}N"))
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("P{i}"));
        let stain = keywords
            .get(&format!("$P{i}S"))
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let range = keywords
            .get(&format!("$P{i}R"))
            .and_then(|s| s.trim().parse::<f64>().ok())
            .filter(|r| r.is_finite() && *r > 0.0)
            .unwrap_or(262_144.0);

        let is_int = ch_dt == "I";
        let (amp_f1, amp_f2, inv_gain, int_mask) = if is_int {
            let mut amp_parts = keywords
                .get(&format!("$P{i}E"))
                .map(|s| s.as_str())
                .unwrap_or("0,0")
                .split(',');
            let f1_parsed = amp_parts
                .next()
                .and_then(|s| s.trim().parse::<f64>().ok())
                .unwrap_or(0.0);
            let f2_parsed = amp_parts
                .next()
                .and_then(|s| s.trim().parse::<f64>().ok())
                .unwrap_or(0.0);
            let f1 = if f1_parsed.is_finite() && (0.0..=100.0).contains(&f1_parsed) {
                f1_parsed
            } else {
                0.0
            };
            let f2 = if f2_parsed.is_finite() && (0.0..=1e12).contains(&f2_parsed) {
                f2_parsed
            } else {
                0.0
            };
            let gain_parsed = keywords
                .get(&format!("$P{i}G"))
                .and_then(|s| s.trim().parse::<f64>().ok())
                .unwrap_or(1.0);
            let gain = if gain_parsed.is_finite() && gain_parsed > 0.0 && gain_parsed <= 1e12 {
                gain_parsed
            } else {
                1.0
            };
            let inv_g = if f1 == 0.0 && gain != 1.0 {
                1.0 / gain
            } else {
                1.0
            };
            let r_rounded = range.round();
            let mask = if r_rounded.is_finite()
                && r_rounded > 1.0
                && r_rounded <= 9_007_199_254_740_991.0
            {
                let r_u64 = r_rounded as u64;
                let mask_bits = 64 - (r_u64 - 1).leading_zeros();
                if mask_bits > 0 && (mask_bits as usize) < bits {
                    Some((1u64 << mask_bits) - 1)
                } else {
                    None
                }
            } else {
                None
            };
            (f1, f2, inv_g, mask)
        } else {
            (0.0, 0.0, 1.0, None)
        };

        channels.push(FcsChannelLayout {
            name,
            stain,
            range,
            data_type,
            byte_width,
            int_mask,
            amp_f1,
            amp_f2,
            inv_gain,
        });
    }
    Ok((channels, stride, all_float32))
}

#[allow(dead_code)]
pub(crate) fn validate_fcs_float32_channels(
    keywords: &BTreeMap<String, String>,
    par: usize,
) -> Result<Vec<(String, Option<String>, f64)>, VaultError> {
    let (layouts, _, all_f32) = validate_fcs_binary_channels(keywords, par, "F")?;
    if !all_f32 {
        return Err(VaultError::FcsFormat(
            "expected homogeneous float32 ($DATATYPE=F) channels".to_string(),
        ));
    }
    Ok(layouts
        .into_iter()
        .map(|l| (l.name, l.stain, l.range))
        .collect())
}

#[allow(clippy::too_many_arguments, dead_code)]
pub(crate) fn resolve_fcs_data_bounds(
    header_data_start: u64,
    header_data_end: u64,
    text_start: u64,
    text_end: u64,
    stext_bounds: Option<(u64, u64)>,
    keywords: &BTreeMap<String, String>,
    tot: usize,
    par: usize,
    file_len: u64,
) -> Result<(u64, u64, u64), VaultError> {
    let stride = (par as u64)
        .checked_mul(4)
        .ok_or_else(|| VaultError::FcsFormat("DATA stride overflow".to_string()))?;
    resolve_fcs_data_bounds_with_stride(
        header_data_start,
        header_data_end,
        text_start,
        text_end,
        stext_bounds,
        keywords,
        tot,
        par,
        stride,
        file_len,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_fcs_data_bounds_with_stride(
    header_data_start: u64,
    header_data_end: u64,
    text_start: u64,
    text_end: u64,
    stext_bounds: Option<(u64, u64)>,
    keywords: &BTreeMap<String, String>,
    tot: usize,
    par: usize,
    stride: u64,
    file_len: u64,
) -> Result<(u64, u64, u64), VaultError> {
    let parse_kw_offset = |key: &str| -> Result<u64, VaultError> {
        let Some(raw) = keywords.get(key) else {
            return Ok(0);
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(0);
        }
        if !trimmed.bytes().all(|b| b.is_ascii_digit()) {
            return Err(VaultError::FcsFormat(format!(
                "invalid non-integer {key} offset: '{trimmed}'"
            )));
        }
        trimmed
            .parse::<u64>()
            .map_err(|_| VaultError::FcsFormat(format!("invalid numeric {key} offset: '{trimmed}'")))
    };

    let kw_data_start = parse_kw_offset("$BEGINDATA")?;
    let kw_data_end = parse_kw_offset("$ENDDATA")?;

    // FCS 3.1 §3.2.15 + P1-FC-1 dual-view integrity:
    // Header offsets of 0 or 99_999_999 are spec sentinels deferring to TEXT $BEGINDATA / $ENDDATA.
    // Beckman Coulter CyAn +46B header quirk or header overlapping TEXT also defers to TEXT.
    // Otherwise, when BOTH header and TEXT provide non-zero offsets, they MUST agree (never mix
    // header_data_start with kw_data_end or silently ignore dual-view polyglot divergence).
    let hdr_is_sentinel = header_data_start == 0
        || header_data_end == 0
        || header_data_start == 99_999_999
        || header_data_end == 99_999_999;
    let hdr_is_cyan_quirk = kw_data_start > 0
        && header_data_start == kw_data_start.saturating_add(46)
        && (kw_data_end == 0
            || header_data_end == kw_data_end.saturating_add(46)
            || header_data_end == kw_data_end);
    let hdr_overlaps_text = header_data_start > 0
        && header_data_start <= text_end
        && kw_data_start > text_end;

    if !hdr_is_sentinel && !hdr_is_cyan_quirk && !hdr_overlaps_text {
        if kw_data_start > 0 && kw_data_start != header_data_start {
            return Err(VaultError::FcsFormat(format!(
                "FCS_HEADER_CONFLICT: HEADER DATA start ({header_data_start}) disagrees with TEXT $BEGINDATA ({kw_data_start})"
            )));
        }
        if kw_data_end > 0 && kw_data_end != header_data_end {
            return Err(VaultError::FcsFormat(format!(
                "FCS_HEADER_CONFLICT: HEADER DATA end ({header_data_end}) disagrees with TEXT $ENDDATA ({kw_data_end})"
            )));
        }
    }

    let (data_start, data_end) = if (hdr_is_sentinel || hdr_is_cyan_quirk || hdr_overlaps_text)
        && kw_data_start > 0
    {
        (kw_data_start, kw_data_end)
    } else if header_data_start > 0 && header_data_start != 99_999_999 {
        let end = if header_data_end > 0 && header_data_end != 99_999_999 {
            header_data_end
        } else {
            kw_data_end
        };
        (header_data_start, end)
    } else {
        (kw_data_start, kw_data_end)
    };

    let expected_bytes = (tot as u64)
        .checked_mul(stride)
        .ok_or_else(|| VaultError::FcsFormat("DATA size overflow".to_string()))?;

    if tot == 0 {
        if data_start > 0 && data_start < 58 {
            return Err(VaultError::FcsFormat(format!(
                "invalid FCS DATA start offset {data_start}: overlaps 58-byte FCS header"
            )));
        }
        return Ok((data_start, data_end, 0));
    }

    if data_start == 0 {
        return Err(VaultError::FcsFormat(
            "invalid FCS DATA start offset 0: $BEGINDATA must be > 0 when $TOT > 0".to_string(),
        ));
    }
    if data_start < 58 {
        return Err(VaultError::FcsFormat(format!(
            "invalid FCS DATA start offset {data_start}: overlaps 58-byte FCS header"
        )));
    }

    let data_end_exclusive = data_start
        .checked_add(expected_bytes)
        .ok_or_else(|| VaultError::FcsFormat("DATA offset overflow".to_string()))?;

    let text_end_excl = text_end
        .checked_add(1)
        .ok_or_else(|| VaultError::FcsFormat("TEXT end offset overflow".to_string()))?;
    if data_start < text_end_excl && data_end_exclusive > text_start {
        return Err(VaultError::FcsFormat(format!(
            "FCS DATA segment [{data_start}, {data_end_exclusive}) overlaps primary TEXT segment [{text_start}, {text_end_excl})"
        )));
    }
    if let Some((st_start, st_end)) = stext_bounds {
        let st_end_excl = st_end
            .checked_add(1)
            .ok_or_else(|| VaultError::FcsFormat("STEXT end offset overflow".to_string()))?;
        if data_start < st_end_excl && data_end_exclusive > st_start {
            return Err(VaultError::FcsFormat(format!(
                "FCS DATA segment [{data_start}, {data_end_exclusive}) overlaps STEXT segment [{st_start}, {st_end_excl})"
            )));
        }
    }

    if data_end_exclusive > file_len {
        return Err(VaultError::FcsFormat(format!(
            "FCS DATA segment truncated: need {data_end_exclusive} bytes, file has {file_len}"
        )));
    }

    if data_end > 0 {
        if data_end < data_start {
            return Err(VaultError::FcsFormat(format!(
                "invalid FCS DATA offsets [{data_start}, {data_end}]"
            )));
        }
        let declared_end_excl = data_end
            .checked_add(1)
            .ok_or_else(|| VaultError::FcsFormat("DATA end offset overflow".to_string()))?;
        let effective_end_excl = if declared_end_excl == file_len.saturating_add(1)
            && file_len.saturating_sub(data_start) >= expected_bytes
        {
            // Tolerate off-by-1 exclusive $ENDDATA == file_len emitted by some cytometers.
            file_len
        } else if declared_end_excl > file_len {
            return Err(VaultError::FcsFormat(format!(
                "FCS DATA segment truncated: declared end {declared_end_excl} exceeds file length {file_len}"
            )));
        } else {
            declared_end_excl
        };
        let avail_bytes = effective_end_excl.saturating_sub(data_start);
        if avail_bytes < expected_bytes {
            return Err(VaultError::FcsFormat(format!(
                "FCS DATA segment truncated: declared byte span {avail_bytes} < required {expected_bytes}"
            )));
        }
        if stride > 0 && avail_bytes - expected_bytes >= stride {
            return Err(VaultError::FcsFormat(format!(
                "FCS_DATA_SIZE_MISMATCH: declared DATA span ({avail_bytes} bytes) exceeds $TOT ({tot}) * $PAR ({par}) * 4 ({expected_bytes} bytes) by at least one event ({stride} bytes)"
            )));
        }
    } else {
        let next_seg = ["$BEGINANALYSIS", "$NEXTDATA"]
            .into_iter()
            .filter_map(|k| keywords.get(k))
            .filter_map(|v| v.trim().parse::<u64>().ok())
            .filter(|&v| v > data_start && v <= file_len)
            .min()
            .unwrap_or(file_len);
        let avail_bytes = next_seg.saturating_sub(data_start);
        if stride > 0 && avail_bytes > expected_bytes && avail_bytes - expected_bytes >= stride {
            return Err(VaultError::FcsFormat(format!(
                "FCS_DATA_SIZE_MISMATCH: unsegmented DATA span ({avail_bytes} bytes) exceeds $TOT ({tot}) * $PAR ({par}) * 4 ({expected_bytes} bytes) by at least one event ({stride} bytes)"
            )));
        }
    }

    Ok((data_start, data_end, expected_bytes))
}

/// Decodes FCS TEXT bytes as strict UTF-8 first, falling back to Windows-1252 / Latin-1
/// so real-world cytometer keywords (`µL`, `°C`, `±`, accented names) are preserved.
fn decode_fcs_text_bytes(bytes: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    const CP1252_80_9F: [char; 32] = [
        '\u{20AC}', '\u{0081}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
        '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{008D}', '\u{017D}', '\u{008F}',
        '\u{0090}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
        '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{0153}', '\u{009D}', '\u{017E}', '\u{0178}',
    ];
    let mut out = String::with_capacity(bytes.len());
    for &b in bytes {
        if (0x80..=0x9F).contains(&b) {
            out.push(CP1252_80_9F[(b - 0x80) as usize]);
        } else {
            out.push(b as char);
        }
    }
    out
}

/// Parses an FCS TEXT segment respecting arbitrary single-byte ASCII delimiters (1..=127),
/// doubled-delimiter escaping, empty keyword values (`/$P1S//$P2N/`), leading-delimiter values
/// (`/$FIL///data//a.fcs/`), and Windows-1252/Latin-1 fallback decoding.
pub(crate) fn parse_fcs_text_keywords(text: &[u8]) -> Result<BTreeMap<String, String>, VaultError> {
    if text.len() < 2 {
        return Err(VaultError::FcsFormat("empty or truncated TEXT segment".to_string()));
    }
    let delimiter = text[0];
    if delimiter == 0 || delimiter > 127 {
        return Err(VaultError::FcsFormat(format!(
            "invalid FCS TEXT delimiter byte {delimiter}: must be ASCII 1..=127"
        )));
    }
    let mut tokens = Vec::new();
    let mut current: Vec<u8> = Vec::new();
    let mut expecting_key = true;
    let mut i = 1usize;

    while i < text.len() {
        if text[i] == delimiter {
            if i + 1 < text.len() && text[i + 1] == delimiter {
                if expecting_key {
                    let trimmed_start = current
                        .iter()
                        .position(|b| !b.is_ascii_whitespace())
                        .unwrap_or(current.len());
                    let is_std_key = current.get(trimmed_start) == Some(&b'$');
                    let next_is_delim = i + 2 < text.len() && text[i + 2] == delimiter;
                    let next_is_std_key = i + 2 < text.len() && text[i + 2] == b'$';
                    let at_end = i + 2 == text.len();
                    if is_std_key || next_is_delim || next_is_std_key || at_end {
                        // Terminate key here; the following delimiter(s) belong to the value
                        // (either an empty value `//` or a leading escaped delimiter `///`).
                        tokens.push(decode_fcs_text_bytes(&current));
                        current.clear();
                        expecting_key = false;
                        i += 1;
                    } else {
                        current.push(delimiter);
                        i += 2;
                    }
                } else {
                    current.push(delimiter);
                    i += 2;
                }
            } else {
                tokens.push(decode_fcs_text_bytes(&current));
                current.clear();
                expecting_key = !expecting_key;
                i += 1;
            }
        } else {
            current.push(text[i]);
            i += 1;
        }
    }

    if !current.is_empty() {
        let tail = decode_fcs_text_bytes(&current);
        let cleaned = tail.trim_end_matches('\0').trim();
        if !cleaned.is_empty() {
            tokens.push(cleaned.to_string());
        }
    }

    if tokens.len() % 2 != 0 {
        let last_cleaned = tokens
            .last()
            .map(|s| s.replace('\0', ""))
            .unwrap_or_default();
        if !last_cleaned.trim().is_empty() {
            return Err(VaultError::FcsFormat(format!(
                "invalid FCS TEXT segment: unpaired keyword '{}'",
                last_cleaned.trim()
            )));
        }
    }

    let mut map = BTreeMap::new();
    let mut idx = 0usize;
    while idx + 1 < tokens.len() {
        let key = tokens[idx].trim().to_ascii_uppercase();
        let val = tokens[idx + 1].clone();
        if !key.is_empty() {
            map.insert(key, val);
        }
        idx += 2;
    }

    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accel::encode_test_fcs31;
    use tempfile::tempdir;

    #[test]
    fn resolves_valid_nested_paths_inside_vault() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();

        let p = vault
            .resolve_contained("experiments/pbmc/analysis.flowcyto.json")
            .unwrap();
        assert!(p.starts_with(vault.root()));
        assert!(p.ends_with("experiments/pbmc/analysis.flowcyto.json"));
    }

    #[test]
    fn blocks_parent_traversal_and_external_absolute_paths() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();

        assert!(matches!(
            vault.resolve_contained("../secret.json"),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(matches!(
            vault.resolve_contained("nested/../../secret.json"),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(matches!(
            vault.resolve_contained("/etc/passwd"),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(matches!(
            vault.resolve_contained("bad\0name.json"),
            Err(VaultError::InvalidPath(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn blocks_symlink_file_directory_and_dangling_escapes() {
        use std::os::unix::fs::symlink;

        let vault_dir = tempdir().unwrap();
        let outside_dir = tempdir().unwrap();
        let outside_file = outside_dir.path().join("outside.flowcyto.json");
        fs::write(&outside_file, r#"{"secret": true}"#).unwrap();

        let file_link = vault_dir.path().join("escaped.flowcyto.json");
        symlink(&outside_file, &file_link).unwrap();

        let dir_link = vault_dir.path().join("escaped_dir");
        symlink(outside_dir.path(), &dir_link).unwrap();

        let dangling_link = vault_dir.path().join("dangling.flowcyto.json");
        symlink(outside_dir.path().join("does_not_exist.json"), &dangling_link).unwrap();

        let vault = WorkspaceVault::open(vault_dir.path()).unwrap();

        assert!(matches!(
            vault.resolve_contained("escaped.flowcyto.json"),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(matches!(
            vault.resolve_contained("escaped_dir/new_workspace.flowcyto.json"),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(matches!(
            vault.resolve_contained("dangling.flowcyto.json"),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(matches!(
            vault.write_workspace("dangling.flowcyto.json", &serde_json::json!({"ok": false})),
            Err(VaultError::OutsideVault(_))
        ));
        assert!(!outside_dir.path().join("does_not_exist.json").exists());
    }

    #[test]
    fn atomic_workspace_write_and_read_roundtrip_leaves_no_tmp_files() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();

        let ws = serde_json::json!({
            "schemaVersion": 1,
            "name": "PBMC 10-Color Study",
            "samples": ["sample_01.fcs"]
        });

        let written = vault
            .write_workspace("studies/pbmc.flowcyto.json", &ws)
            .unwrap();
        assert!(written.exists());

        let loaded = vault.read_workspace("studies/pbmc.flowcyto.json").unwrap();
        assert_eq!(loaded, ws);

        // Overwrite atomically and verify no leftover .tmp files exist.
        let ws2 = serde_json::json!({
            "schemaVersion": 1,
            "name": "PBMC 10-Color Study v2",
            "samples": ["sample_01.fcs", "sample_02.fcs"]
        });
        vault
            .write_workspace("studies/pbmc.flowcyto.json", &ws2)
            .unwrap();
        let loaded2 = vault.read_workspace("studies/pbmc.flowcyto.json").unwrap();
        assert_eq!(loaded2, ws2);

        let leftover_tmp: Vec<_> = fs::read_dir(vault.root().join("studies"))
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmp.is_empty());
    }

    #[test]
    fn lists_cytometry_files_and_streams_fcs_chunks() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();

        let cols = vec![
            vec![100.0_f32, 200.0, 300.0, 400.0, 500.0],
            vec![10.5_f32, 20.5, 30.5, 40.5, 50.5],
        ];
        let fcs_bytes = encode_test_fcs31(&["FSC-A", "CD3-FITC"], &cols, true);
        vault
            .write_bytes_atomic("data/pbmc_01.fcs", &fcs_bytes)
            .unwrap();
        vault
            .write_bytes_atomic("data/readme.txt", b"ignore me")
            .unwrap();

        let files = vault.list_fcs_files().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].relative_path, "data/pbmc_01.fcs");
        assert_eq!(files[0].extension, "fcs");

        let mut stream = vault.open_fcs_stream("data/pbmc_01.fcs").unwrap();
        assert_eq!(stream.header().event_count, 5);
        assert_eq!(stream.header().channel_count, 2);
        assert_eq!(stream.header().channel_names, vec!["FSC-A", "CD3-FITC"]);

        let c1 = stream.read_chunk_columnar(2).unwrap().unwrap();
        assert_eq!(c1[0], vec![100.0, 200.0]);
        assert_eq!(c1[1], vec![10.5, 20.5]);

        let c2 = stream.read_chunk_columnar(2).unwrap().unwrap();
        assert_eq!(c2[0], vec![300.0, 400.0]);
        assert_eq!(c2[1], vec![30.5, 40.5]);

        let c3 = stream.read_chunk_columnar(2).unwrap().unwrap();
        assert_eq!(c3[0], vec![500.0]);
        assert_eq!(c3[1], vec![50.5]);

        assert!(stream.read_chunk_columnar(2).unwrap().is_none());
    }

    #[test]
    fn workspace_read_and_write_require_flowcyto_json_extension() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();
        let sample = serde_json::json!({"schemaVersion": 1});

        // Write a plain .json file directly on disk inside the vault.
        vault
            .write_bytes_atomic("package.json", br#"{"secret": true}"#)
            .unwrap();

        for bad in ["package.json", "config.json", ".flowcyto.json", "notes.txt"] {
            assert!(
                matches!(vault.write_workspace(bad, &sample), Err(VaultError::InvalidPath(_))),
                "write_workspace must reject '{bad}'"
            );
            assert!(
                matches!(vault.read_workspace(bad), Err(VaultError::InvalidPath(_))),
                "read_workspace must reject '{bad}'"
            );
        }

        vault
            .write_workspace("valid.flowcyto.json", &sample)
            .unwrap();
        assert_eq!(vault.read_workspace("valid.flowcyto.json").unwrap(), sample);
    }

    #[test]
    fn fcs_stream_rejects_excessive_par_zero_par_and_data_offset_overflow() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();

        let make_raw_fcs = |text: &str| -> Vec<u8> {
            let text_start = 64usize;
            let text_bytes = text.as_bytes();
            let text_end = text_start + text_bytes.len() - 1;
            let header = format!(
                "FCS3.1    {:>8}{:>8}{:>8}{:>8}{:>8}{:>8}",
                text_start, text_end, 0, 0, 0, 0
            );
            let mut buf = vec![b' '; text_end + 1];
            buf[..header.len()].copy_from_slice(header.as_bytes());
            buf[text_start..=text_end].copy_from_slice(text_bytes);
            buf
        };

        // $PAR > 4096 with $TOT=0 must be rejected before allocating channel vectors.
        let huge_par = make_raw_fcs("/$DATATYPE/F/$PAR/9999999/$TOT/0/$BEGINDATA/64/$ENDDATA/64/");
        vault.write_bytes_atomic("huge_par.fcs", &huge_par).unwrap();
        assert!(matches!(
            vault.open_fcs_stream("huge_par.fcs"),
            Err(VaultError::FcsFormat(_))
        ));

        // $PAR == 0 must be rejected.
        let zero_par = make_raw_fcs("/$DATATYPE/F/$PAR/0/$TOT/0/$BEGINDATA/64/$ENDDATA/64/");
        vault.write_bytes_atomic("zero_par.fcs", &zero_par).unwrap();
        assert!(matches!(
            vault.open_fcs_stream("zero_par.fcs"),
            Err(VaultError::FcsFormat(_))
        ));

        // data_start + expected_bytes u64 overflow must be rejected cleanly.
        let overflow_start = make_raw_fcs(&format!(
            "/$DATATYPE/F/$PAR/2/$TOT/10/$BEGINDATA/{}/$ENDDATA/0/",
            u64::MAX - 8
        ));
        vault
            .write_bytes_atomic("overflow_start.fcs", &overflow_start)
            .unwrap();
        assert!(matches!(
            vault.open_fcs_stream("overflow_start.fcs"),
            Err(VaultError::FcsFormat(_))
        ));
    }

    #[test]
    fn fcs_stream_rejects_zero_data_start_and_handles_99999999_sentinel_and_text_quirks() {
        let dir = tempdir().unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();

        let make_raw_fcs = |text: &str, hdr_start: usize, hdr_end: usize| -> Vec<u8> {
            let text_start = 64usize;
            let text_bytes = text.as_bytes();
            let text_end = text_start + text_bytes.len() - 1;
            let header = format!(
                "FCS3.1    {:>8}{:>8}{:>8}{:>8}{:>8}{:>8}",
                text_start, text_end, hdr_start, hdr_end, 0, 0
            );
            let mut buf = vec![b' '; (text_end + 1).max(256)];
            buf[..header.len()].copy_from_slice(header.as_bytes());
            buf[text_start..=text_end].copy_from_slice(text_bytes);
            buf
        };

        // P0: header_data_start == 0 and missing/$BEGINDATA == 0 MUST fail instead of parsing header as f32.
        let missing_bd = make_raw_fcs("/$DATATYPE/F/$MODE/L/$PAR/2/$TOT/2/$BYTEORD/1,2,3,4/", 0, 0);
        vault.write_bytes_atomic("missing_bd.fcs", &missing_bd).unwrap();
        assert!(matches!(
            vault.open_fcs_stream("missing_bd.fcs"),
            Err(VaultError::FcsFormat(_))
        ));

        let zero_bd = make_raw_fcs(
            "/$DATATYPE/F/$MODE/L/$PAR/2/$TOT/2/$BEGINDATA/0/$ENDDATA/0/$BYTEORD/1,2,3,4/",
            0,
            0,
        );
        vault.write_bytes_atomic("zero_bd.fcs", &zero_bd).unwrap();
        assert!(matches!(
            vault.open_fcs_stream("zero_bd.fcs"),
            Err(VaultError::FcsFormat(_))
        ));

        // $MODE=C histogram files must be rejected.
        let hist_mode = make_raw_fcs(
            "/$DATATYPE/F/$MODE/C/$PAR/2/$TOT/1/$BEGINDATA/200/$ENDDATA/207/",
            200,
            207,
        );
        vault.write_bytes_atomic("hist.fcs", &hist_mode).unwrap();
        assert!(matches!(
            vault.open_fcs_stream("hist.fcs"),
            Err(VaultError::FcsFormat(_))
        ));

        // 99999999 header sentinel must resolve $BEGINDATA / $ENDDATA from TEXT.
        let cols = vec![vec![10.0_f32, 20.0], vec![30.0_f32, 40.0]];
        let mut sentinel_bytes = encode_test_fcs31(&["FSC-A", "SSC-A"], &cols, true);
        sentinel_bytes[26..42].copy_from_slice(b"9999999999999999");
        vault
            .write_bytes_atomic("sentinel.fcs", &sentinel_bytes)
            .unwrap();
        let mut stream = vault.open_fcs_stream("sentinel.fcs").unwrap();
        let chunk = stream.read_chunk_columnar(usize::MAX).unwrap().unwrap();
        assert_eq!(chunk, cols);

        // TEXT parser: empty values, leading escaped delimiter, and Latin-1/Windows-1252 bytes.
        let mut text = b"/$P1N/FSC-A/$P1S//$P2N/SSC-A/$FIL///data//donor1.fcs/$VOL/50 ".to_vec();
        text.push(0xB5); // 'µ' in Latin-1 / Windows-1252
        text.extend_from_slice(b"L/");
        let kw = parse_fcs_text_keywords(&text).unwrap();
        assert_eq!(kw.get("$P1N").unwrap(), "FSC-A");
        assert_eq!(kw.get("$P1S").unwrap(), "");
        assert_eq!(kw.get("$P2N").unwrap(), "SSC-A");
        assert_eq!(kw.get("$FIL").unwrap(), "/data/donor1.fcs");
        assert_eq!(kw.get("$VOL").unwrap(), "50 \u{00B5}L");

        // .flowcyto workspace extension is also accepted while bare ".flowcyto" is rejected.
        let ws = serde_json::json!({"schemaVersion": 1});
        assert!(matches!(
            vault.write_workspace(".flowcyto", &ws),
            Err(VaultError::InvalidPath(_))
        ));
        vault.write_workspace("study.flowcyto", &ws).unwrap();
        assert_eq!(vault.read_workspace("study.flowcyto").unwrap(), ws);
    }

    #[test]
    fn loop7_fcs_bounds_reject_dual_view_conflict_and_downward_tot_truncation() {
        let mut kw = BTreeMap::new();
        kw.insert("$BEGINDATA".to_string(), "300".to_string());
        kw.insert("$ENDDATA".to_string(), "315".to_string());

        // Dual-view conflict: HEADER says [256, 271], TEXT says [300, 315]
        let conflict = resolve_fcs_data_bounds(256, 271, 58, 220, None, &kw, 2, 2, 400);
        assert!(conflict.is_err());
        assert!(conflict.unwrap_err().to_string().contains("FCS_HEADER_CONFLICT"));

        // Downward $TOT truncation: $TOT=2, $PAR=2 => 16 bytes expected, but DATA span [256, 295] has 40 bytes (5 events)
        let mut kw_trunc = BTreeMap::new();
        kw_trunc.insert("$BEGINDATA".to_string(), "256".to_string());
        kw_trunc.insert("$ENDDATA".to_string(), "295".to_string());
        let trunc = resolve_fcs_data_bounds(256, 295, 58, 220, None, &kw_trunc, 2, 2, 296);
        assert!(trunc.is_err());
        assert!(trunc.unwrap_err().to_string().contains("FCS_DATA_SIZE_MISMATCH"));
    }
}
