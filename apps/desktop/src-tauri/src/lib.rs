pub mod accel;
pub mod agent_installer;
pub mod highdim_accel;
pub mod vault;
pub mod ws_bridge;

use accel::{bin_2d_parallel_with_options, summarize_fcs31_file, Bin2DResult, FcsSummary};
use highdim_accel::{
    build_knn_nndescent_parallel, run_flowsom_parallel, FlowSomAccelResult, KnnGraphResult,
};
use agent_installer::{
    inspect_agent_statuses, install_targets_with_context, AgentStatus, AgentTarget, InstallReport,
};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri_plugin_dialog::DialogExt;
use vault::{
    create_dir_all_0700, open_regular_file_nofollow, read_bounded_regular_file, VaultFileEntry,
    WorkspaceVault,
};
#[cfg(unix)]
use vault::UNIX_O_NOFOLLOW_NONBLOCK;
use ws_bridge::{
    allowed_origin_patterns, WsBridgeHandle, WsBridgeStatus, DEFAULT_WS_HOST, DEFAULT_WS_PORT,
};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

static SAVE_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub const MAX_OPENED_FILE_BYTES: u64 = 512 * 1024 * 1024;
pub const MAX_SAVE_FILE_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_OPEN_PLOT_WINDOWS: usize = 12;
pub const MAX_PLOT_QUERY_LEN: usize = 2048;

const ALLOWED_PLOT_QUERY_KEYS: &[&str] = &[
    "view", "mode", "sample", "session", "opener", "gate", "drill", "x", "y", "type", "tx", "ty",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenedFileEntry {
    pub path: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedFileResult {
    pub path: String,
    pub name: String,
    pub directory: Option<String>,
}

pub const MAX_SIGCURVE_HANDOFF_BYTES: usize = 2 * 1024 * 1024;
const MAX_SIGCURVE_HASH_LEN: usize = 65_536;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SigCurveSendResult {
    pub delivered: bool,
    pub transport: String,
    pub handoff_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigCurveRuntimeInfo {
    ws_url: String,
    handoff_token: String,
}

pub fn validate_sigcurve_handoff_payload(
    payload_json: &str,
) -> Result<(serde_json::Value, String), String> {
    if payload_json.len() > MAX_SIGCURVE_HANDOFF_BYTES {
        return Err(format!(
            "SigCurve handoff payload exceeds 2 MiB limit ({} bytes)",
            payload_json.len()
        ));
    }
    let parsed: serde_json::Value =
        serde_json::from_str(payload_json).map_err(|e| format!("invalid SigCurve handoff JSON: {e}"))?;
    let protocol = parsed.get("protocol").and_then(|v| v.as_str()).unwrap_or("");
    if protocol != "sigcurve-handoff-v1" && protocol != "osi-handoff-v2" {
        return Err(format!(
            "unsupported SigCurve handoff protocol '{protocol}' (expected 'osi-handoff-v2' or 'sigcurve-handoff-v1')"
        ));
    }
    let handoff_id = parsed
        .get("handoffId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "missing non-empty handoffId in SigCurve payload".to_string())?
        .to_string();
    let tables_ok = parsed
        .get("tables")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    if !tables_ok {
        return Err("SigCurve handoff payload must contain at least one table".to_string());
    }
    Ok((parsed, handoff_id))
}

pub fn validate_loopback_ws_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let rest = trimmed
        .strip_prefix("ws://")
        .ok_or_else(|| format!("SigCurve runtime wsUrl must use ws:// scheme (got '{trimmed}')"))?;
    let host_port = rest.split('/').next().unwrap_or("");
    let (host, port_str) = host_port
        .rsplit_once(':')
        .ok_or_else(|| format!("SigCurve runtime wsUrl missing port: '{trimmed}'"))?;
    if host != "127.0.0.1" && host != "localhost" {
        return Err(format!(
            "SigCurve runtime wsUrl must target loopback 127.0.0.1 or localhost (got '{host}')"
        ));
    }
    let port: u16 = port_str
        .parse()
        .map_err(|_| format!("invalid port in SigCurve runtime wsUrl: '{port_str}'"))?;
    if port == 0 {
        return Err("invalid port 0 in SigCurve runtime wsUrl".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn sanitize_handoff_id(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "handoff".to_string()
    } else {
        cleaned
    }
}

pub async fn push_sigcurve_handoff_ws(
    ws_url: &str,
    token: &str,
    payload: &serde_json::Value,
    expected_handoff_id: &str,
) -> Result<bool, String> {
    use futures_util::{SinkExt, StreamExt};
    use std::time::Duration;
    use tokio_tungstenite::tungstenite::Message;

    let validated_url = validate_loopback_ws_url(ws_url)?;
    let (mut ws, _) = tokio::time::timeout(
        Duration::from_millis(1500),
        tokio_tungstenite::connect_async(&validated_url),
    )
    .await
    .map_err(|_| "timed out connecting to SigCurve Desktop WebSocket".to_string())?
    .map_err(|e| format!("failed to connect to SigCurve Desktop WebSocket: {e}"))?;

    let envelope = serde_json::json!({
        "type": "suite_handoff",
        "token": token,
        "payload": payload,
    });
    ws.send(Message::Text(envelope.to_string().into()))
        .await
        .map_err(|e| format!("failed to send SigCurve handoff frame: {e}"))?;

    let ack_res = tokio::time::timeout(Duration::from_millis(1500), async {
        while let Some(frame) = ws.next().await {
            let msg = frame.map_err(|e| format!("WebSocket read error waiting for SigCurve ACK: {e}"))?;
            if let Message::Text(txt) = msg {
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&txt) {
                    if json.get("type").and_then(|v| v.as_str()) == Some("suite_handoff_ack") {
                        let ok = json.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                        let id_matches = json
                            .get("handoffId")
                            .and_then(|v| v.as_str())
                            .map(|id| id == expected_handoff_id)
                            .unwrap_or(true);
                        return Ok(ok && id_matches);
                    }
                }
            }
        }
        Ok(false)
    })
    .await
    .map_err(|_| "timed out waiting for SigCurve ACK".to_string())?;

    let _ = ws.close(None).await;
    ack_res
}

pub fn write_sigcurve_inbox_file(
    sigcurve_dir: &Path,
    handoff_id: &str,
    payload_json: &str,
) -> Result<PathBuf, String> {
    if let Ok(meta) = fs::symlink_metadata(sigcurve_dir) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "refusing to write SigCurve inbox under symlinked directory: {}",
                sigcurve_dir.display()
            ));
        }
    }
    let inbox = sigcurve_dir.join("inbox");
    if let Ok(meta) = fs::symlink_metadata(&inbox) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "refusing to write SigCurve inbox under symlinked inbox path: {}",
                inbox.display()
            ));
        }
    }
    create_dir_all_0700(&inbox)
        .map_err(|e| format!("failed to create SigCurve inbox directory: {e}"))?;
    #[cfg(unix)]
    {
        let _ = fs::set_permissions(&inbox, fs::Permissions::from_mode(0o700));
    }
    let safe_id = sanitize_handoff_id(handoff_id);
    let target = inbox.join(format!("flowcyto-{safe_id}.sigcurve-handoff.json"));
    let saved = write_bytes_atomic(&target, payload_json.as_bytes())?;
    let path = PathBuf::from(saved.path);
    #[cfg(unix)]
    {
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(path)
}

pub(crate) fn read_trusted_sigcurve_runtime(runtime_path: &Path) -> Option<SigCurveRuntimeInfo> {
    let meta = fs::symlink_metadata(runtime_path).ok()?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() || meta.len() > 65_536 {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        extern "C" {
            fn geteuid() -> u32;
        }
        // SAFETY: `geteuid()` is a thread-safe POSIX syscall taking no arguments.
        let euid = unsafe { geteuid() };
        if meta.uid() != euid || (meta.mode() & 0o022) != 0 {
            return None;
        }
    }
    let bytes = read_bounded_regular_file(runtime_path, 65_536).ok()?;
    let raw = String::from_utf8(bytes).ok()?;
    serde_json::from_str::<SigCurveRuntimeInfo>(&raw).ok()
}

fn find_installed_sigcurve_app() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let system = PathBuf::from("/Applications/SigCurve.app");
        if system.is_dir() {
            return Some(system);
        }
        if let Some(home) = home_dir_os() {
            let user_app = home.join("Applications").join("SigCurve.app");
            if user_app.is_dir() {
                return Some(user_app);
            }
        }
        None
    }
    #[cfg(target_os = "windows")]
    {
        let mut candidates = Vec::new();
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            candidates.push(PathBuf::from(local).join("SigCurve").join("sigcurve.exe"));
        }
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            candidates.push(PathBuf::from(pf).join("SigCurve").join("sigcurve.exe"));
        }
        candidates.into_iter().find(|p| p.is_file())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut candidates = vec![
            PathBuf::from("/usr/bin/sigcurve"),
            PathBuf::from("/usr/local/bin/sigcurve"),
        ];
        if let Some(home) = home_dir_os() {
            candidates.push(home.join(".local/bin/sigcurve"));
        }
        candidates.into_iter().find(|p| p.is_file())
    }
}

pub fn validate_sigcurve_hash_fragment(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() > MAX_SIGCURVE_HASH_LEN {
        return Err("SigCurve handoff URL fragment exceeds size limit".to_string());
    }
    let body = trimmed
        .strip_prefix("z1.")
        .ok_or_else(|| "SigCurve handoff URL fragment must start with 'z1.'".to_string())?;
    if body.is_empty()
        || !body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("SigCurve handoff URL fragment contains invalid characters".to_string());
    }
    Ok(trimmed.to_string())
}

fn home_dir_os() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
    }
}

fn default_vault_root() -> PathBuf {
    if let Some(override_root) = std::env::var_os("OSI_VAULT_ROOT").filter(|v| !v.is_empty()) {
        return PathBuf::from(override_root);
    }
    if let Some(home) = home_dir_os() {
        home.join("OSI-Vault")
    } else {
        std::env::temp_dir().join("osi-vault")
    }
}

fn decode_base64_strict(input: &str) -> Result<Vec<u8>, String> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if cleaned.len() % 4 != 0 {
        return Err("invalid base64 length".to_string());
    }
    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    let val = |c: u8| -> Result<u8, String> {
        match c {
            b'A'..=b'Z' => Ok(c - b'A'),
            b'a'..=b'z' => Ok(c - b'a' + 26),
            b'0'..=b'9' => Ok(c - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err(format!("invalid base64 byte: 0x{c:02x}")),
        }
    };
    for chunk in cleaned.chunks_exact(4) {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            }
        } else if chunk[3] != b'=' {
            return Err("invalid base64 padding".to_string());
        }
    }
    Ok(out)
}

/// Strips Windows verbatim path prefixes (`\\?\`, `\\?\UNC\`, `//?/`, `//?/UNC/`) so
/// canonicalized Windows paths compare cleanly against policy rules.
pub(crate) fn strip_windows_verbatim_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| trimmed.strip_prefix(r"\\?\unc\"))
        .or_else(|| trimmed.strip_prefix("//?/UNC/"))
        .or_else(|| trimmed.strip_prefix("//?/unc/"))
    {
        return format!("//{rest}");
    }
    if let Some(rest) = trimmed
        .strip_prefix(r"\\?\")
        .or_else(|| trimmed.strip_prefix("//?/"))
    {
        return rest.to_string();
    }
    trimmed.to_string()
}

fn normalize_policy_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let unprefixed = strip_windows_verbatim_prefix(trimmed);
    let normalized = unprefixed.replace('\\', "/");
    let stripped = normalized.trim_end_matches('/');
    if stripped.is_empty() {
        return None;
    }
    Some(stripped.to_ascii_lowercase())
}

fn candidate_home_roots_lower() -> Vec<String> {
    let mut roots = Vec::new();
    for var in ["HOME", "USERPROFILE"] {
        if let Some(val) = std::env::var_os(var) {
            let p = PathBuf::from(&val);
            if let Some(norm) = normalize_policy_path(&p.to_string_lossy()) {
                if !roots.contains(&norm) {
                    roots.push(norm);
                }
            }
            if let Ok(canon) = fs::canonicalize(&p) {
                if let Some(norm) = normalize_policy_path(&canon.to_string_lossy()) {
                    if !roots.contains(&norm) {
                        roots.push(norm);
                    }
                }
            }
        }
    }
    roots
}

/// Checks whether a normalized path string refers to filesystem root, `$HOME`, broad shared roots
/// (`/Users`, `/tmp`, `/var`), sensitive dotfiles (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config`),
/// or a protected OS directory.
pub(crate) fn is_forbidden_vault_root_str(raw: &str) -> bool {
    let lower = match normalize_policy_path(raw) {
        Some(s) => s,
        // Empty, NUL, or bare Unix root "/"
        None => return true,
    };

    // Windows bare drive roots like "C:" / "C:/" / "C:\" / "\\?\C:\"
    if lower.len() == 2
        && lower.as_bytes()[0].is_ascii_alphabetic()
        && lower.as_bytes()[1] == b':'
    {
        return true;
    }

    // Exact-match broad roots that must never themselves be pinned as a vault root
    // (dedicated subdirectories like `$HOME/.flowcyto/vault` or tempdir subdirs remain allowed).
    const FORBIDDEN_EXACT_ROOTS: &[&str] = &[
        "~",
        "/users",
        "/home",
        "/tmp",
        "/private/tmp",
        "/var",
        "/private/var",
        "/private",
        "/opt",
    ];
    if FORBIDDEN_EXACT_ROOTS.contains(&lower.as_str()) {
        return true;
    }

    // Unexpanded tilde sensitive dotfile directories
    const FORBIDDEN_SENSITIVE_SUBDIRS: &[&str] = &[".ssh", ".gnupg", ".aws", ".config"];
    for sub in FORBIDDEN_SENSITIVE_SUBDIRS {
        let tilde_prefix = format!("~/{sub}");
        if lower == tilde_prefix || lower.starts_with(&format!("{tilde_prefix}/")) {
            return true;
        }
    }

    // Reject `$HOME` / `$USERPROFILE` itself and sensitive dotfile trees underneath it
    for home in candidate_home_roots_lower() {
        if lower == home {
            return true;
        }
        for sub in FORBIDDEN_SENSITIVE_SUBDIRS {
            let sensitive = format!("{home}/{sub}");
            if lower == sensitive || lower.starts_with(&format!("{sensitive}/")) {
                return true;
            }
        }
    }

    // Forbidden Unix system roots (and anything nested under them)
    const FORBIDDEN_UNIX_PREFIXES: &[&str] = &[
        "/system",
        "/etc",
        "/private/etc",
        "/usr",
        "/bin",
        "/sbin",
        "/lib",
        "/lib64",
        "/boot",
        "/dev",
        "/proc",
        "/run",
        "/srv",
        "/snap",
        "/sys",
        "/root",
        "/library",
        "/applications",
        "/windows",
        "/var/log",
        "/var/db",
        "/var/run",
        "/var/root",
        "/var/spool",
        "/var/lib",
        "/var/mail",
        "/var/backups",
        "/private/var/log",
        "/private/var/db",
        "/private/var/run",
        "/private/var/root",
        "/private/var/spool",
        "/private/var/lib",
        "/private/var/mail",
        "/private/var/backups",
    ];
    for prefix in FORBIDDEN_UNIX_PREFIXES {
        if lower == *prefix || lower.starts_with(&format!("{prefix}/")) {
            return true;
        }
    }

    // Forbidden Windows system roots and broad user root (e.g., C:\Users, C:\Windows, C:\Program Files)
    if lower.len() >= 3
        && lower.as_bytes()[0].is_ascii_alphabetic()
        && lower.as_bytes()[1] == b':'
        && lower.as_bytes()[2] == b'/'
    {
        let drive_rel = &lower[2..];
        if drive_rel == "/users" {
            return true;
        }
        const FORBIDDEN_WIN_PREFIXES: &[&str] = &[
            "/windows",
            "/program files",
            "/program files (x86)",
            "/programdata",
            "/system volume information",
        ];
        for prefix in FORBIDDEN_WIN_PREFIXES {
            if drive_rel == *prefix || drive_rel.starts_with(&format!("{prefix}/")) {
                return true;
            }
        }
    }

    false
}

/// Validate that a candidate vault root is an existing canonical directory and is NOT `/` or a
/// protected OS/system directory (`/System`, `/etc`, `/usr`, `/Windows`, `C:\Windows`, etc.).
pub fn validate_vault_root(path: impl AsRef<Path>) -> Result<PathBuf, String> {
    let raw = path.as_ref();
    let raw_str = raw.to_string_lossy();
    if is_forbidden_vault_root_str(&raw_str) {
        return Err(format!(
            "refusing unsafe or system directory as vault root: {raw_str}"
        ));
    }

    // Expand safe `~/subdir` paths after verifying they are not bare `~` or sensitive dotfiles.
    let expanded: PathBuf = if let Some(rest) = raw_str
        .strip_prefix("~/")
        .or_else(|| raw_str.strip_prefix(r"~\"))
    {
        let home = home_dir_os().ok_or_else(|| "could not resolve home directory".to_string())?;
        let candidate = home.join(rest);
        if is_forbidden_vault_root_str(&candidate.to_string_lossy()) {
            return Err(format!(
                "refusing unsafe or system directory as vault root: {}",
                candidate.display()
            ));
        }
        candidate
    } else {
        raw.to_path_buf()
    };

    if !expanded.exists() {
        return Err(format!(
            "vault root does not exist: {}",
            expanded.display()
        ));
    }

    let canon = fs::canonicalize(&expanded)
        .map_err(|e| format!("failed to canonicalize vault root {}: {e}", expanded.display()))?;

    if !canon.is_dir() {
        return Err(format!(
            "vault root is not a directory: {}",
            canon.display()
        ));
    }

    // Reject filesystem roots (Unix `/` or Windows `C:\`) and canonicalized system dirs.
    if canon.parent().is_none() || is_forbidden_vault_root_str(&canon.to_string_lossy()) {
        return Err(format!(
            "refusing unsafe or system directory as vault root: {}",
            canon.display()
        ));
    }

    Ok(canon)
}

/// Checks whether a file has a supported cytometry extension for OS file-open allowlisting.
pub fn is_supported_cytometry_file(path: &Path) -> bool {
    let name = match path.file_name().and_then(|s| s.to_str()) {
        Some(n) => n.to_ascii_lowercase(),
        None => return false,
    };
    name.ends_with(".fcs")
        || name.ends_with(".wsp")
        || name.ends_with(".lmd")
        || name.ends_with(".acs")
        || name.ends_with(".xit")
        || name.ends_with(".xitm")
        || name.ends_with(".xitc")
        || name.ends_with(".flowcyto.json")
        || name.ends_with(".flowcyto")
}

/// Checks whether a file has a FlowCyto workspace extension that may be overwritten in place
/// after being opened via OS file association.
pub fn is_workspace_file(path: &Path) -> bool {
    let name = match path.file_name().and_then(|s| s.to_str()) {
        Some(n) => n.to_ascii_lowercase(),
        None => return false,
    };
    name.ends_with(".flowcyto.json") || name.ends_with(".flowcyto")
}

/// Sanitizes a suggested filename passed to the native OS Save dialog.
pub fn sanitize_default_save_name(raw: &str) -> String {
    let base = raw
        .replace('\0', "")
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .trim_start_matches('.')
        .to_string();
    if base.is_empty() {
        "workspace.flowcyto.json".to_string()
    } else {
        base
    }
}

/// Atomically writes bounded bytes to `target` using a sibling `0600` temp file + rename,
/// refusing symlinks on `target` and `parent` (P1-FC2-3).
pub fn write_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<SavedFileResult, String> {
    if (bytes.len() as u64) > MAX_SAVE_FILE_BYTES {
        return Err(format!(
            "file exceeds maximum allowed save size of {MAX_SAVE_FILE_BYTES} bytes (got {} bytes)",
            bytes.len()
        ));
    }
    if let Ok(meta) = fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "refusing to save file over a symlink: {}",
                target.display()
            ));
        }
        if meta.file_type().is_dir() {
            return Err(format!(
                "cannot save file over a directory: {}",
                target.display()
            ));
        }
    }
    let parent = target.parent().ok_or_else(|| {
        format!(
            "invalid save destination without parent directory: {}",
            target.display()
        )
    })?;
    if let Ok(pmeta) = fs::symlink_metadata(parent) {
        if pmeta.file_type().is_symlink() {
            return Err(format!(
                "refusing to save inside symlinked parent directory: {}",
                parent.display()
            ));
        }
    }
    let canon_parent = fs::canonicalize(parent).map_err(|e| {
        format!(
            "save destination directory does not exist or is inaccessible ({}): {e}",
            parent.display()
        )
    })?;
    if !canon_parent.is_dir() {
        return Err(format!(
            "save destination parent is not a directory: {}",
            canon_parent.display()
        ));
    }
    let file_name = target
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty() && !s.contains('\0'))
        .ok_or_else(|| format!("invalid save filename: {}", target.display()))?;
    let final_path = canon_parent.join(file_name);
    if let Ok(fmeta) = fs::symlink_metadata(&final_path) {
        if fmeta.file_type().is_symlink() {
            return Err(format!(
                "refusing to save file over a symlink: {}",
                final_path.display()
            ));
        }
        if fmeta.file_type().is_dir() {
            return Err(format!(
                "cannot save file over a directory: {}",
                final_path.display()
            ));
        }
    }

    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let (tmp_path, mut tmp_file) = loop {
        let seq = SAVE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let candidate = canon_parent.join(format!(".flowcyto-save-{pid}-{nanos}-{seq}.tmp"));
        match fs::symlink_metadata(&candidate) {
            Ok(_) => continue,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(format!(
                    "failed to inspect temporary save file {}: {e}",
                    candidate.display()
                ));
            }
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
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("failed to create temporary save file: {e}")),
        }
    };

    let write_res = (|| -> Result<(), String> {
        tmp_file
            .write_all(bytes)
            .map_err(|e| format!("failed to write file bytes: {e}"))?;
        tmp_file
            .sync_all()
            .map_err(|e| format!("failed to flush saved file: {e}"))?;
        Ok(())
    })();
    drop(tmp_file);

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Ok(fmeta) = fs::symlink_metadata(&final_path) {
        if fmeta.file_type().is_symlink() {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "refusing to save file over a symlink: {}",
                final_path.display()
            ));
        }
    }

    if let Err(err) = fs::rename(&tmp_path, &final_path) {
        // Fallback on Windows when destination exists and rename cannot replace atomically
        #[cfg(target_os = "windows")]
        {
            if final_path.exists() {
                if fs::copy(&tmp_path, &final_path).is_ok() {
                    let _ = fs::remove_file(&tmp_path);
                } else {
                    let _ = fs::remove_file(&tmp_path);
                    return Err(format!("failed to replace saved file: {err}"));
                }
            } else {
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("failed to finalize saved file: {err}"));
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("failed to finalize saved file: {err}"));
        }
    }

    let resolved = fs::canonicalize(&final_path).unwrap_or(final_path);
    Ok(SavedFileResult {
        path: strip_windows_verbatim_prefix(&resolved.display().to_string()),
        name: file_name.to_string(),
        directory: Some(strip_windows_verbatim_prefix(
            &canon_parent.display().to_string(),
        )),
    })
}

pub struct DesktopState {
    ws_bridge: Mutex<Option<WsBridgeHandle>>,
    ws_bridge_error: Mutex<Option<String>>,
    vault_root: Mutex<PathBuf>,
    opened_files: Mutex<Vec<PathBuf>>,
    pending_opened_files: Mutex<Vec<PathBuf>>,
    opened_files_drained: AtomicBool,
    saved_workspace_paths: Mutex<Vec<PathBuf>>,
    strict_offline: AtomicBool,
}

impl Default for DesktopState {
    fn default() -> Self {
        Self {
            ws_bridge: Mutex::new(None),
            ws_bridge_error: Mutex::new(None),
            vault_root: Mutex::new(default_vault_root()),
            opened_files: Mutex::new(Vec::new()),
            pending_opened_files: Mutex::new(Vec::new()),
            opened_files_drained: AtomicBool::new(false),
            saved_workspace_paths: Mutex::new(Vec::new()),
            strict_offline: AtomicBool::new(false),
        }
    }
}

impl DesktopState {
    pub fn with_vault_root(root: PathBuf) -> Result<Self, String> {
        let valid = validate_vault_root(&root)?;
        Ok(Self {
            ws_bridge: Mutex::new(None),
            ws_bridge_error: Mutex::new(None),
            vault_root: Mutex::new(valid),
            opened_files: Mutex::new(Vec::new()),
            pending_opened_files: Mutex::new(Vec::new()),
            opened_files_drained: AtomicBool::new(false),
            saved_workspace_paths: Mutex::new(Vec::new()),
            strict_offline: AtomicBool::new(false),
        })
    }

    pub fn is_strict_offline(&self) -> bool {
        self.strict_offline.load(Ordering::SeqCst)
    }

    pub fn set_strict_offline(&self, enabled: bool) -> bool {
        self.strict_offline.store(enabled, Ordering::SeqCst);
        enabled
    }

    pub fn get_vault_root(&self) -> Result<String, String> {
        let guard = self
            .vault_root
            .lock()
            .map_err(|_| "failed to lock vault_root state".to_string())?;
        Ok(strip_windows_verbatim_prefix(&guard.display().to_string()))
    }

    pub fn set_vault_root(&self, path: impl AsRef<Path>) -> Result<String, String> {
        let valid = validate_vault_root(path)?;
        let mut guard = self
            .vault_root
            .lock()
            .map_err(|_| "failed to lock vault_root state".to_string())?;
        *guard = valid.clone();
        Ok(strip_windows_verbatim_prefix(&valid.display().to_string()))
    }

    fn open_pinned_vault(&self, create_if_missing: bool) -> Result<WorkspaceVault, String> {
        let root = {
            let guard = self
                .vault_root
                .lock()
                .map_err(|_| "failed to lock vault_root state".to_string())?;
            guard.clone()
        };
        if is_forbidden_vault_root_str(&root.to_string_lossy()) {
            return Err(format!(
                "pinned vault root is not allowed: {}",
                root.display()
            ));
        }
        let vault = if create_if_missing {
            WorkspaceVault::open_or_create(&root).map_err(|e| e.to_string())?
        } else {
            WorkspaceVault::open(&root).map_err(|e| e.to_string())?
        };
        if vault.root().parent().is_none()
            || is_forbidden_vault_root_str(&vault.root().to_string_lossy())
        {
            return Err(format!(
                "pinned vault root resolves to a forbidden directory: {}",
                vault.root().display()
            ));
        }
        Ok(vault)
    }

    pub fn read_workspace(&self, relative_path: &str) -> Result<serde_json::Value, String> {
        let vault = self.open_pinned_vault(false)?;
        vault
            .read_workspace(relative_path)
            .map_err(|e| e.to_string())
    }

    pub fn write_workspace(
        &self,
        relative_path: &str,
        workspace: &serde_json::Value,
    ) -> Result<String, String> {
        let vault = self.open_pinned_vault(true)?;
        let written = vault
            .write_workspace(relative_path, workspace)
            .map_err(|e| e.to_string())?;
        Ok(strip_windows_verbatim_prefix(&written.display().to_string()))
    }

    pub fn list_fcs(&self) -> Result<Vec<VaultFileEntry>, String> {
        let vault = self.open_pinned_vault(false)?;
        vault.list_fcs_files().map_err(|e| e.to_string())
    }

    pub fn resolve_vault_cytometry_file(&self, relative_path: &str) -> Result<PathBuf, String> {
        let vault = self.open_pinned_vault(false)?;
        let contained = vault
            .resolve_contained(relative_path)
            .map_err(|e| e.to_string())?;
        if !is_supported_cytometry_file(&contained) {
            return Err(format!(
                "unsupported cytometry file type inside vault: {}",
                contained.display()
            ));
        }
        Ok(contained)
    }

    pub fn read_vault_cytometry_file(&self, relative_path: &str) -> Result<Vec<u8>, String> {
        let contained = self.resolve_vault_cytometry_file(relative_path)?;
        read_bounded_regular_file(&contained, MAX_OPENED_FILE_BYTES).map_err(|e| e.to_string())
    }

    pub fn parse_fcs_summary(&self, relative_path: &str) -> Result<FcsSummary, String> {
        let contained = self.resolve_vault_cytometry_file(relative_path)?;
        summarize_fcs31_file(&contained).map_err(|e| e.to_string())
    }

    /// Allowlists a file opened via OS `RunEvent::Opened` or startup CLI arguments.
    /// Canonicalizes FIRST and validates the supported cytometry extension AFTER canonicalization
    /// so symlinks like `fake.fcs -> /etc/passwd` can never be allowlisted.
    pub fn allowlist_opened_file(&self, path: impl AsRef<Path>) -> Result<OpenedFileEntry, String> {
        let p = path.as_ref();
        let canon = fs::canonicalize(p)
            .map_err(|e| format!("failed to canonicalize opened file {}: {e}", p.display()))?;
        if !canon.is_file() {
            return Err(format!("opened path is not a file: {}", canon.display()));
        }
        if !is_supported_cytometry_file(&canon) {
            return Err(format!(
                "unsupported file type for OS open: {}",
                canon.display()
            ));
        }
        let name = canon
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("unknown")
            .to_string();

        {
            let mut guard = self
                .opened_files
                .lock()
                .map_err(|_| "failed to lock opened_files state".to_string())?;
            if !guard.contains(&canon) {
                guard.push(canon.clone());
            }
        }
        if !self.opened_files_drained.load(Ordering::SeqCst) {
            let mut pending = self
                .pending_opened_files
                .lock()
                .map_err(|_| "failed to lock pending_opened_files state".to_string())?;
            if !pending.contains(&canon) {
                pending.push(canon.clone());
            }
        }

        Ok(OpenedFileEntry {
            path: strip_windows_verbatim_prefix(&canon.display().to_string()),
            name,
        })
    }

    pub fn get_opened_files(&self) -> Result<Vec<OpenedFileEntry>, String> {
        let guard = self
            .opened_files
            .lock()
            .map_err(|_| "failed to lock opened_files state".to_string())?;
        Ok(guard
            .iter()
            .map(|p| OpenedFileEntry {
                path: strip_windows_verbatim_prefix(&p.display().to_string()),
                name: p
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("unknown")
                    .to_string(),
            })
            .collect())
    }

    /// Drains unconsumed startup/pre-mount opened files once so WebView reloads do not re-import
    /// previously opened files, while keeping all opened paths in the persistent read allowlist.
    pub fn take_pending_opened_files(&self) -> Result<Vec<OpenedFileEntry>, String> {
        self.opened_files_drained.store(true, Ordering::SeqCst);
        let mut pending = self
            .pending_opened_files
            .lock()
            .map_err(|_| "failed to lock pending_opened_files state".to_string())?;
        let drained: Vec<PathBuf> = pending.drain(..).collect();
        Ok(drained
            .into_iter()
            .map(|p| OpenedFileEntry {
                path: strip_windows_verbatim_prefix(&p.display().to_string()),
                name: p
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("unknown")
                    .to_string(),
            })
            .collect())
    }

    pub(crate) fn verify_opened_file_allowed(&self, path: &str) -> Result<PathBuf, String> {
        let canon = fs::canonicalize(path)
            .map_err(|e| format!("opened file not accessible ({path}): {e}"))?;
        if !is_supported_cytometry_file(&canon) {
            return Err(format!(
                "unsupported file type after canonicalization: {}",
                canon.display()
            ));
        }
        let allowed = {
            let guard = self
                .opened_files
                .lock()
                .map_err(|_| "failed to lock opened_files state".to_string())?;
            guard.contains(&canon)
        };
        if !allowed {
            return Err(format!(
                "access denied: file was not opened via OS file association or startup args: {path}"
            ));
        }
        Ok(canon)
    }

    /// Reads bytes of a file ONLY if it was explicitly allowlisted via OS open events or startup args.
    /// Canonicalizes first, validates extension after canonicalization, opens once, and caps reads
    /// at `MAX_OPENED_FILE_BYTES` (512 MiB) via `Read::take`.
    pub fn read_opened_file(&self, path: &str) -> Result<Vec<u8>, String> {
        self.read_opened_file_with_limit(path, MAX_OPENED_FILE_BYTES)
    }

    pub(crate) fn read_opened_file_with_limit(
        &self,
        path: &str,
        max_bytes: u64,
    ) -> Result<Vec<u8>, String> {
        let canon = self.verify_opened_file_allowed(path)?;
        read_allowlisted_regular_file(&canon, max_bytes)
    }

    /// Allowlists a workspace destination path that the user explicitly picked via the native Save
    /// dialog so subsequent Ctrl/Cmd+S saves can overwrite that file in place without re-prompting.
    pub fn allowlist_saved_workspace(&self, path: impl AsRef<Path>) -> Result<PathBuf, String> {
        let canon = fs::canonicalize(path.as_ref()).map_err(|e| {
            format!(
                "failed to canonicalize saved workspace path {}: {e}",
                path.as_ref().display()
            )
        })?;
        if !canon.is_file() {
            return Err(format!(
                "saved workspace path is not a regular file: {}",
                canon.display()
            ));
        }
        let mut guard = self
            .saved_workspace_paths
            .lock()
            .map_err(|_| "failed to lock saved_workspace_paths state".to_string())?;
        if !guard.contains(&canon) {
            guard.push(canon.clone());
        }
        Ok(canon)
    }

    /// Verifies that `path` was previously chosen by the user via the native Save dialog OR
    /// opened via OS file association as a `.flowcyto.json`/`.flowcyto` workspace file.
    pub fn verify_writable_workspace_path(&self, path: &str) -> Result<PathBuf, String> {
        let canon = fs::canonicalize(path)
            .map_err(|e| format!("workspace path is not accessible ({path}): {e}"))?;
        if !canon.is_file() {
            return Err(format!(
                "workspace path is not a regular file: {}",
                canon.display()
            ));
        }
        let in_saved = {
            let guard = self
                .saved_workspace_paths
                .lock()
                .map_err(|_| "failed to lock saved_workspace_paths state".to_string())?;
            guard.contains(&canon)
        };
        if in_saved {
            return Ok(canon);
        }
        let in_opened_workspace = is_workspace_file(&canon) && {
            let guard = self
                .opened_files
                .lock()
                .map_err(|_| "failed to lock opened_files state".to_string())?;
            guard.contains(&canon)
        };
        if in_opened_workspace {
            return Ok(canon);
        }
        Err(format!(
            "access denied: workspace path was not chosen via Save dialog or opened as a FlowCyto workspace: {path}"
        ))
    }

    /// Writes updated workspace JSON to an allowlisted workspace path.
    pub fn write_allowlisted_workspace(
        &self,
        path: &str,
        content: &str,
    ) -> Result<SavedFileResult, String> {
        let canon = self.verify_writable_workspace_path(path)?;
        write_bytes_atomic(&canon, content.as_bytes())
    }
}

fn read_allowlisted_regular_file(canon: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let file = open_regular_file_nofollow(canon)
        .map_err(|e| format!("failed to open allowlisted file: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("failed to inspect allowlisted file: {e}"))?;
    if !meta.is_file() {
        return Err(format!(
            "opened path is not a regular file: {}",
            canon.display()
        ));
    }
    if meta.len() > max_bytes {
        return Err(format!(
            "opened file exceeds maximum allowed size of {max_bytes} bytes (got {} bytes)",
            meta.len()
        ));
    }

    let cap = usize::try_from(meta.len().min(max_bytes)).unwrap_or(0);
    let mut buf = Vec::with_capacity(cap);
    let mut limited = file.take(max_bytes.saturating_add(1));
    limited
        .read_to_end(&mut buf)
        .map_err(|e| format!("failed to read opened file: {e}"))?;
    if (buf.len() as u64) > max_bytes {
        return Err(format!(
            "opened file exceeds maximum allowed size of {max_bytes} bytes"
        ));
    }
    Ok(buf)
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopSettings {
    vault_root: Option<String>,
}

fn load_persisted_vault_root(app: &tauri::AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    let cfg_dir = app.path().app_config_dir().ok()?;
    let settings_path = cfg_dir.join("settings.json");
    let bytes = read_bounded_regular_file(&settings_path, 256 * 1024).ok()?;
    let raw = String::from_utf8(bytes).ok()?;
    let settings: DesktopSettings = serde_json::from_str(&raw).ok()?;
    let candidate = settings.vault_root?;
    validate_vault_root(candidate).ok()
}

fn save_persisted_vault_root(app: &tauri::AppHandle, root: &str) {
    use tauri::Manager;
    let Ok(cfg_dir) = app.path().app_config_dir() else {
        return;
    };
    if create_dir_all_0700(&cfg_dir).is_err() {
        return;
    }
    let settings = DesktopSettings {
        vault_root: Some(root.to_string()),
    };
    if let Ok(serialized) = serde_json::to_string_pretty(&settings) {
        let payload = format!("{serialized}\n");
        let _ = write_bytes_atomic(&cfg_dir.join("settings.json"), payload.as_bytes());
    }
}

/// Scans startup CLI args (e.g., Windows / Linux double-click launches) and allowlists any valid
/// cytometry files in `DesktopState`.
pub fn register_startup_file_args(state: &DesktopState, args: &[String]) -> Vec<OpenedFileEntry> {
    let mut opened = Vec::new();
    for arg in args {
        if arg.starts_with('-') || arg.trim().is_empty() {
            continue;
        }
        let path = PathBuf::from(arg);
        if let Ok(entry) = state.allowlist_opened_file(&path) {
            opened.push(entry);
        }
    }
    opened
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalAiCliInfo {
    pub id: String,
    pub label: String,
    pub available: bool,
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalCliPromptResult {
    pub ok: bool,
    pub cli_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
}

const MAX_LOCAL_CLI_PROMPT_BYTES: usize = 128 * 1024;
const MAX_LOCAL_CLI_MODEL_LEN: usize = 128;
pub const MAX_LOCAL_CLI_OUTPUT_BYTES: u64 = 2 * 1024 * 1024;
const LOCAL_CLI_TIMEOUT_SECS: u64 = 90;

fn is_token_body_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')
}

/// Redacts common API / bearer credentials (`Bearer ...`, `sk-...`, `sk-ant-...`, `AIza...`,
/// `ntn_...`, `secret_...`, `ghp_...`, `github_pat_...`) from local CLI stdout/stderr (P1-FC-2).
pub fn redact_cli_output_secrets(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        // 1. Case-insensitive "Bearer <token>"
        if i + 7 < bytes.len()
            && raw[i..].len() >= 8
            && bytes[i..i + 6].eq_ignore_ascii_case(b"bearer")
            && bytes[i + 6].is_ascii_whitespace()
            && (i == 0 || !is_token_body_byte(bytes[i - 1]))
        {
            let mut ws_end = i + 6;
            while ws_end < bytes.len() && matches!(bytes[ws_end], b' ' | b'\t') {
                ws_end += 1;
            }
            let mut tok_end = ws_end;
            while tok_end < bytes.len()
                && (is_token_body_byte(bytes[tok_end]) || matches!(bytes[tok_end], b'+' | b'/' | b'='))
            {
                tok_end += 1;
            }
            if tok_end.saturating_sub(ws_end) >= 8 {
                out.push_str(&raw[i..ws_end]);
                out.push_str("[REDACTED]");
                i = tok_end;
                continue;
            }
        }

        // 2. Known credential prefixes on token boundaries
        const SECRET_PREFIXES: &[(&[u8], usize)] = &[
            (b"sk-ant-", 16),
            (b"sk-proj-", 16),
            (b"sk-", 16),
            (b"AIza", 20),
            (b"ntn_", 16),
            (b"secret_", 16),
            (b"ghp_", 20),
            (b"github_pat_", 20),
        ];
        let mut matched_secret = false;
        if i == 0 || !is_token_body_byte(bytes[i - 1]) {
            for &(prefix, min_total_len) in SECRET_PREFIXES {
                if bytes[i..].starts_with(prefix) {
                    let mut end = i + prefix.len();
                    while end < bytes.len() && is_token_body_byte(bytes[end]) {
                        end += 1;
                    }
                    if end - i >= min_total_len {
                        out.push_str("[REDACTED]");
                        i = end;
                        matched_secret = true;
                        break;
                    }
                }
            }
        }
        if matched_secret {
            continue;
        }

        let ch = raw[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub(crate) fn read_bounded_cli_pipe<R: Read>(mut reader: R, max_bytes: u64) -> String {
    let mut buf = Vec::new();
    let _ = reader
        .by_ref()
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf);
    let truncated = (buf.len() as u64) > max_bytes;
    if truncated {
        buf.truncate(max_bytes as usize);
        // Drain remaining pipe output to sink so child never blocks on a full pipe.
        let _ = std::io::copy(&mut reader, &mut std::io::sink());
    }
    let mut text = String::from_utf8_lossy(&buf).to_string();
    if truncated {
        text.push_str("\n...[output truncated at 2 MiB]");
    }
    redact_cli_output_secrets(&text)
}

pub fn validate_local_cli_model(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(val) = raw else {
        return Ok(None);
    };
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > MAX_LOCAL_CLI_MODEL_LEN {
        return Err(format!(
            "Model identifier exceeds maximum length of {MAX_LOCAL_CLI_MODEL_LEN} characters."
        ));
    }
    if !trimmed.as_bytes()[0].is_ascii_alphanumeric() {
        return Err(
            "Model identifier must start with an ASCII letter or digit (leading '-' or punctuation is not allowed)."
                .to_string(),
        );
    }
    if !trimmed.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b':' | b'/' | b'@' | b'[' | b']')
    }) {
        return Err(
            "Model identifier contains invalid characters (allowed: A-Z, a-z, 0-9, -, _, ., :, /, @, [, ])."
                .to_string(),
        );
    }
    Ok(Some(trimmed.to_string()))
}

fn resolve_local_cli_binary(bin_name: &str) -> Option<PathBuf> {
    let mut candidate_dirs: Vec<PathBuf> = Vec::new();
    if let Some(path_os) = std::env::var_os("PATH") {
        candidate_dirs.extend(std::env::split_paths(&path_os));
    }
    #[cfg(unix)]
    {
        candidate_dirs.push(PathBuf::from("/opt/homebrew/bin"));
        candidate_dirs.push(PathBuf::from("/usr/local/bin"));
        if let Ok(home) = std::env::var("HOME") {
            let h = PathBuf::from(home);
            candidate_dirs.push(h.join(".local/bin"));
            candidate_dirs.push(h.join(".npm-global/bin"));
            candidate_dirs.push(h.join(".volta/bin"));
            candidate_dirs.push(h.join("bin"));
        }
    }
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            candidate_dirs.push(PathBuf::from(appdata).join("npm"));
        }
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            candidate_dirs.push(PathBuf::from(local_app).join("Programs"));
        }
    }

    let names: Vec<String> = if cfg!(windows) {
        vec![
            format!("{bin_name}.exe"),
            format!("{bin_name}.cmd"),
            bin_name.to_string(),
        ]
    } else {
        vec![bin_name.to_string()]
    };

    for dir in candidate_dirs {
        for name in &names {
            let full = dir.join(name);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

pub fn detect_local_ai_clis_list() -> Vec<LocalAiCliInfo> {
    let specs: [(&str, &str); 3] = [
        ("claude", "Claude Code CLI"),
        ("codex", "Codex CLI"),
        ("gemini", "Gemini CLI"),
    ];
    specs
        .into_iter()
        .map(|(id, label)| {
            let found = resolve_local_cli_binary(id);
            LocalAiCliInfo {
                id: id.to_string(),
                label: label.to_string(),
                available: found.is_some(),
                path: found.map(|p| strip_windows_verbatim_prefix(&p.to_string_lossy())),
            }
        })
        .collect()
}

pub fn validate_local_cli_request(
    state: &DesktopState,
    cli_id: &str,
    prompt: &str,
    model: Option<&str>,
) -> Result<(&'static str, Vec<String>, Option<String>), String> {
    if state.is_strict_offline() {
        return Err(
            "Strict Offline Mode blocks cloud-backed local AI CLIs. Use Offline Auto-Gate / Bio/Cyto Console or disable Strict Offline Mode."
                .to_string(),
        );
    }
    if prompt.trim().is_empty() {
        return Err("Prompt cannot be empty.".to_string());
    }
    if prompt.len() > MAX_LOCAL_CLI_PROMPT_BYTES {
        return Err(format!(
            "Prompt exceeds {} KB local CLI limit.",
            MAX_LOCAL_CLI_PROMPT_BYTES / 1024
        ));
    }
    let validated_model = validate_local_cli_model(model)?;
    match cli_id {
        "claude" => {
            let mut args = vec![
                "-p".to_string(),
                "--output-format".to_string(),
                "text".to_string(),
            ];
            if let Some(ref m) = validated_model {
                args.push("--model".to_string());
                args.push(m.clone());
            }
            Ok(("claude", args, validated_model))
        }
        "codex" => {
            let mut args = vec!["exec".to_string()];
            if let Some(ref m) = validated_model {
                args.push("--model".to_string());
                args.push(m.clone());
            }
            args.push("-".to_string());
            Ok(("codex", args, validated_model))
        }
        "gemini" => {
            let mut args = Vec::new();
            if let Some(ref m) = validated_model {
                args.push("--model".to_string());
                args.push(m.clone());
            }
            args.push("-p".to_string());
            args.push(String::new());
            Ok(("gemini", args, validated_model))
        }
        other => Err(format!(
            "Unsupported local AI CLI '{other}'. Allowed: claude, codex, gemini."
        )),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCliStreamEvent {
    pub request_id: String,
    /// `"status"` | `"tool_start"` | `"delta"` | `"done"` | `"error"`
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

enum ClaudeStreamLine {
    TextDelta(String),
    ThinkingDelta,
    ToolUseStart(String),
    AssistantSnapshot(String),
    Result(String),
    Control,
    PlainText,
}

fn parse_claude_stream_line(raw_line: &str) -> ClaudeStreamLine {
    let trimmed = raw_line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return ClaudeStreamLine::PlainText;
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return ClaudeStreamLine::PlainText;
    };
    let Some(frame_type) = val.get("type").and_then(|v| v.as_str()) else {
        return ClaudeStreamLine::PlainText;
    };
    match frame_type {
        "stream_event" => {
            let Some(event) = val.get("event") else {
                return ClaudeStreamLine::Control;
            };
            match event.get("type").and_then(|v| v.as_str()) {
                Some("content_block_delta") => {
                    let Some(delta) = event.get("delta") else {
                        return ClaudeStreamLine::Control;
                    };
                    match delta.get("type").and_then(|v| v.as_str()) {
                        Some("text_delta") => delta
                            .get("text")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(|s| ClaudeStreamLine::TextDelta(s.to_string()))
                            .unwrap_or(ClaudeStreamLine::Control),
                        Some("thinking_delta") => ClaudeStreamLine::ThinkingDelta,
                        _ => ClaudeStreamLine::Control,
                    }
                }
                Some("content_block_start") => {
                    let Some(cb) = event.get("content_block") else {
                        return ClaudeStreamLine::Control;
                    };
                    if cb.get("type").and_then(|v| v.as_str()) == Some("tool_use") {
                        if let Some(name) = cb.get("name").and_then(|v| v.as_str()) {
                            if !name.is_empty() {
                                return ClaudeStreamLine::ToolUseStart(name.to_string());
                            }
                        }
                    }
                    ClaudeStreamLine::Control
                }
                _ => ClaudeStreamLine::Control,
            }
        }
        "assistant" => {
            if let Some(blocks) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
            {
                let mut combined = String::new();
                for block in blocks {
                    if block.get("type").and_then(|v| v.as_str()) == Some("text") {
                        if let Some(text) = block.get("text").and_then(|v| v.as_str()) {
                            combined.push_str(text);
                        }
                    }
                }
                if !combined.is_empty() {
                    return ClaudeStreamLine::AssistantSnapshot(combined);
                }
            }
            ClaudeStreamLine::Control
        }
        "result" => ClaudeStreamLine::Result(
            val.get("result")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
        ),
        "system" | "user" | "rate_limit_event" => ClaudeStreamLine::Control,
        _ => ClaudeStreamLine::PlainText,
    }
}

fn push_bounded_cli_str(out: &mut String, piece: &str, max_bytes: usize, truncated: &mut bool) {
    if piece.is_empty() {
        return;
    }
    let remaining = max_bytes.saturating_sub(out.len());
    if remaining == 0 {
        *truncated = true;
        return;
    }
    if piece.len() <= remaining {
        out.push_str(piece);
    } else {
        *truncated = true;
        let mut end = remaining;
        while end > 0 && !piece.is_char_boundary(end) {
            end -= 1;
        }
        out.push_str(&piece[..end]);
    }
}

fn read_bounded_cli_stdout_streaming<R: Read>(
    reader: R,
    max_bytes: usize,
    claude_ndjson: bool,
    request_id: String,
    on_event: Option<Arc<dyn Fn(LocalCliStreamEvent) + Send + Sync>>,
) -> String {
    let mut buf_reader = BufReader::new(reader);
    let mut raw_line = String::new();
    let mut streamed = String::new();
    let mut plain = String::new();
    let mut truncated = false;
    let mut saw_claude_frame = false;
    let mut saw_text_delta = false;
    let mut needs_turn_break = false;
    let mut in_thinking = false;
    let mut last_assistant: Option<String> = None;
    let mut final_result: Option<String> = None;

    let emit = |ev: LocalCliStreamEvent| {
        if let Some(cb) = &on_event {
            cb(ev);
        }
    };

    loop {
        raw_line.clear();
        match buf_reader.read_line(&mut raw_line) {
            Ok(0) => break,
            Ok(_) => {
                if claude_ndjson {
                    match parse_claude_stream_line(&raw_line) {
                        ClaudeStreamLine::TextDelta(delta) => {
                            saw_claude_frame = true;
                            saw_text_delta = true;
                            in_thinking = false;
                            let safe = redact_cli_output_secrets(&delta);
                            let mut emit_chunk = String::new();
                            if needs_turn_break
                                && !streamed.is_empty()
                                && !streamed.ends_with('\n')
                            {
                                push_bounded_cli_str(
                                    &mut streamed,
                                    "\n\n",
                                    max_bytes,
                                    &mut truncated,
                                );
                                emit_chunk.push_str("\n\n");
                            }
                            needs_turn_break = false;
                            push_bounded_cli_str(&mut streamed, &safe, max_bytes, &mut truncated);
                            emit_chunk.push_str(&safe);
                            if !emit_chunk.is_empty() {
                                emit(LocalCliStreamEvent {
                                    request_id: request_id.clone(),
                                    kind: "delta".to_string(),
                                    phase: Some("Responding…".to_string()),
                                    tool: None,
                                    text: Some(emit_chunk),
                                });
                            }
                        }
                        ClaudeStreamLine::ThinkingDelta => {
                            saw_claude_frame = true;
                            if !in_thinking {
                                in_thinking = true;
                                emit(LocalCliStreamEvent {
                                    request_id: request_id.clone(),
                                    kind: "status".to_string(),
                                    phase: Some("Reasoning…".to_string()),
                                    tool: None,
                                    text: None,
                                });
                            }
                        }
                        ClaudeStreamLine::ToolUseStart(name) => {
                            saw_claude_frame = true;
                            in_thinking = false;
                            needs_turn_break = true;
                            let clean_name = name
                                .strip_prefix("mcp__flowcyto__")
                                .unwrap_or(&name)
                                .to_string();
                            emit(LocalCliStreamEvent {
                                request_id: request_id.clone(),
                                kind: "tool_start".to_string(),
                                phase: Some(format!("Running {clean_name}…")),
                                tool: Some(clean_name),
                                text: None,
                            });
                        }
                        ClaudeStreamLine::AssistantSnapshot(text) => {
                            saw_claude_frame = true;
                            last_assistant = Some(redact_cli_output_secrets(&text));
                        }
                        ClaudeStreamLine::Result(text) => {
                            saw_claude_frame = true;
                            if !text.is_empty() {
                                final_result = Some(redact_cli_output_secrets(&text));
                            }
                        }
                        ClaudeStreamLine::Control => {
                            saw_claude_frame = true;
                        }
                        ClaudeStreamLine::PlainText => {
                            let safe = redact_cli_output_secrets(&raw_line);
                            push_bounded_cli_str(&mut plain, &safe, max_bytes, &mut truncated);
                            if !saw_claude_frame && !safe.is_empty() {
                                emit(LocalCliStreamEvent {
                                    request_id: request_id.clone(),
                                    kind: "delta".to_string(),
                                    phase: Some("Responding…".to_string()),
                                    tool: None,
                                    text: Some(safe),
                                });
                            }
                        }
                    }
                } else {
                    let safe = redact_cli_output_secrets(&raw_line);
                    push_bounded_cli_str(&mut plain, &safe, max_bytes, &mut truncated);
                    if !safe.is_empty() {
                        emit(LocalCliStreamEvent {
                            request_id: request_id.clone(),
                            kind: "delta".to_string(),
                            phase: Some("Responding…".to_string()),
                            tool: None,
                            text: Some(safe),
                        });
                    }
                }
            }
            Err(_) => break,
        }
    }

    let mut out = if claude_ndjson && saw_claude_frame {
        if !saw_text_delta {
            if let Some(ref res) = final_result {
                if !res.is_empty() {
                    emit(LocalCliStreamEvent {
                        request_id: request_id.clone(),
                        kind: "delta".to_string(),
                        phase: Some("Responding…".to_string()),
                        tool: None,
                        text: Some(res.clone()),
                    });
                }
            } else if let Some(ref snap) = last_assistant {
                if !snap.is_empty() {
                    emit(LocalCliStreamEvent {
                        request_id: request_id.clone(),
                        kind: "delta".to_string(),
                        phase: Some("Responding…".to_string()),
                        tool: None,
                        text: Some(snap.clone()),
                    });
                }
            }
        }
        if !streamed.trim().is_empty() {
            streamed
        } else if let Some(res) = final_result.filter(|s| !s.trim().is_empty()) {
            res
        } else {
            last_assistant.unwrap_or_default()
        }
    } else {
        plain
    };
    if truncated {
        out.push_str("\n... [output truncated at 2 MiB limit]");
    }
    redact_cli_output_secrets(&out)
}

pub async fn execute_local_cli_prompt(
    state: &DesktopState,
    cli_id: String,
    prompt: String,
    model: Option<String>,
) -> Result<LocalCliPromptResult, String> {
    execute_local_cli_prompt_streaming(state, cli_id, prompt, model, None, None).await
}

pub async fn execute_local_cli_prompt_streaming(
    state: &DesktopState,
    cli_id: String,
    prompt: String,
    model: Option<String>,
    request_id: Option<String>,
    on_event: Option<Arc<dyn Fn(LocalCliStreamEvent) + Send + Sync>>,
) -> Result<LocalCliPromptResult, String> {
    let (bin_name, mut args, validated_model) =
        validate_local_cli_request(state, &cli_id, &prompt, model.as_deref())?;
    if cli_id == "claude" {
        if let Some(pos) = args
            .windows(2)
            .position(|w| w == ["--output-format", "text"])
        {
            args[pos + 1] = "stream-json".to_string();
            args.insert(pos + 2, "--verbose".to_string());
            args.insert(pos + 3, "--include-partial-messages".to_string());
        }
    }
    let bin_path = resolve_local_cli_binary(bin_name).ok_or_else(|| {
        format!(
            "Local CLI '{bin_name}' was not found in PATH. Install it or paste a starter prompt into Claude Desktop."
        )
    })?;

    let cli_id_owned = cli_id.clone();
    let req_id_owned = request_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("flowcyto-cli-stream")
        .to_string();
    tauri::async_runtime::spawn_blocking(move || {
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        let mut child = Command::new(&bin_path)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to launch {bin_name}: {e}"))?;

        if let Some(cb) = &on_event {
            cb(LocalCliStreamEvent {
                request_id: req_id_owned.clone(),
                kind: "status".to_string(),
                phase: Some("Thinking…".to_string()),
                tool: None,
                text: None,
            });
        }

        let stdin_pipe = child.stdin.take();
        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let claude_ndjson = cli_id_owned == "claude";
        let stream_req_id = req_id_owned.clone();
        let stream_cb = on_event.clone();
        let stdout_thread = std::thread::spawn(move || match stdout_pipe {
            Some(r) => read_bounded_cli_stdout_streaming(
                r,
                MAX_LOCAL_CLI_OUTPUT_BYTES as usize,
                claude_ndjson,
                stream_req_id,
                stream_cb,
            ),
            None => String::new(),
        });
        let stderr_thread = std::thread::spawn(move || match stderr_pipe {
            Some(r) => read_bounded_cli_pipe(r, MAX_LOCAL_CLI_OUTPUT_BYTES),
            None => String::new(),
        });
        let stdin_thread = std::thread::spawn(move || {
            if let Some(mut stdin) = stdin_pipe {
                let _ = stdin.write_all(prompt.as_bytes());
                let _ = stdin.flush();
            }
        });

        let start = Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) => {
                    if start.elapsed() >= Duration::from_secs(LOCAL_CLI_TIMEOUT_SECS) {
                        let _ = child.kill();
                        let _ = child.wait();
                        if let Some(cb) = &on_event {
                            cb(LocalCliStreamEvent {
                                request_id: req_id_owned.clone(),
                                kind: "done".to_string(),
                                phase: None,
                                tool: None,
                                text: None,
                            });
                        }
                        return Err(format!(
                            "Local CLI '{bin_name}' timed out after {LOCAL_CLI_TIMEOUT_SECS}s."
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(40));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(cb) = &on_event {
                        cb(LocalCliStreamEvent {
                            request_id: req_id_owned.clone(),
                            kind: "done".to_string(),
                            phase: None,
                            tool: None,
                            text: None,
                        });
                    }
                    return Err(format!("Failed waiting for {bin_name}: {e}"));
                }
            }
        };

        let _ = stdin_thread.join();
        let stdout = stdout_thread.join().unwrap_or_default();
        let stderr = stderr_thread.join().unwrap_or_default();
        if let Some(cb) = &on_event {
            cb(LocalCliStreamEvent {
                request_id: req_id_owned,
                kind: "done".to_string(),
                phase: None,
                tool: None,
                text: None,
            });
        }
        Ok(LocalCliPromptResult {
            ok: status.success(),
            cli_id: cli_id_owned,
            model: validated_model,
            stdout,
            stderr,
            exit_code: status.code(),
        })
    })
    .await
    .map_err(|e| format!("Local CLI task failed: {e}"))?
}

pub mod commands {
    use super::*;

    pub fn ensure_main_window_label(label: &str) -> Result<(), String> {
        if label != "main" {
            return Err(format!(
                "command is restricted to the main window (caller: '{label}')"
            ));
        }
        Ok(())
    }

    pub fn ensure_sync_window_label(label: &str) -> Result<(), String> {
        if label == "main" || validate_plot_window_label(label).is_ok() {
            return Ok(());
        }
        Err(format!(
            "command is only allowed from main or plot-* windows (caller: '{label}')"
        ))
    }

    fn require_main_window(window: &tauri::WebviewWindow) -> Result<(), String> {
        ensure_main_window_label(window.label())
    }

    fn require_sync_window(window: &tauri::WebviewWindow) -> Result<(), String> {
        ensure_sync_window_label(window.label())
    }

    #[tauri::command]
    pub fn vault_get_root(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<String, String> {
        require_main_window(&window)?;
        state.get_vault_root()
    }

    #[tauri::command]
    pub fn vault_set_root(
        window: tauri::WebviewWindow,
        app: tauri::AppHandle,
        state: tauri::State<'_, DesktopState>,
        path: String,
    ) -> Result<String, String> {
        require_main_window(&window)?;
        let pinned = state.set_vault_root(path)?;
        save_persisted_vault_root(&app, &pinned);
        Ok(pinned)
    }

    #[tauri::command]
    pub fn vault_read_workspace(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
        relative_path: String,
    ) -> Result<serde_json::Value, String> {
        require_main_window(&window)?;
        state.read_workspace(&relative_path)
    }

    #[tauri::command]
    pub fn vault_write_workspace(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
        relative_path: String,
        workspace: serde_json::Value,
    ) -> Result<String, String> {
        require_main_window(&window)?;
        state.write_workspace(&relative_path, &workspace)
    }

    #[tauri::command]
    pub async fn vault_list_fcs(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<Vec<VaultFileEntry>, String> {
        require_main_window(&window)?;
        let vault = state.open_pinned_vault(false)?;
        tauri::async_runtime::spawn_blocking(move || {
            vault.list_fcs_files().map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("failed to join vault_list_fcs task: {e}"))?
    }

    #[tauri::command]
    pub async fn vault_read_fcs(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
        relative_path: String,
    ) -> Result<tauri::ipc::Response, String> {
        require_main_window(&window)?;
        let contained = state.resolve_vault_cytometry_file(&relative_path)?;
        let bytes = tauri::async_runtime::spawn_blocking(move || {
            read_bounded_regular_file(&contained, MAX_OPENED_FILE_BYTES)
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("failed to join vault_read_fcs task: {e}"))??;
        Ok(tauri::ipc::Response::new(bytes))
    }

    #[tauri::command]
    pub async fn accel_parse_fcs_summary(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
        relative_path: String,
    ) -> Result<FcsSummary, String> {
        require_main_window(&window)?;
        let contained = state.resolve_vault_cytometry_file(&relative_path)?;
        tauri::async_runtime::spawn_blocking(move || {
            summarize_fcs31_file(&contained).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("failed to join accel_parse_fcs_summary task: {e}"))?
    }

    #[tauri::command]
    pub async fn accel_bin_2d(
        window: tauri::WebviewWindow,
        x: Vec<f32>,
        y: Vec<f32>,
        mask: Option<Vec<u8>>,
        bins: usize,
        x_range: Option<(f32, f32)>,
        y_range: Option<(f32, f32)>,
        clamp_out_of_range: Option<bool>,
    ) -> Result<Bin2DResult, String> {
        require_main_window(&window)?;
        let clamp = clamp_out_of_range.unwrap_or(true);
        tauri::async_runtime::spawn_blocking(move || {
            bin_2d_parallel_with_options(&x, &y, mask.as_deref(), bins, x_range, y_range, clamp)
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("failed to join accel_bin_2d task: {e}"))?
    }

    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn accel_flowsom(
        window: tauri::WebviewWindow,
        features: Vec<f32>,
        n_events: usize,
        n_dims: usize,
        grid_size: Option<usize>,
        meta_clusters: Option<usize>,
        epochs: Option<usize>,
        seed: Option<u64>,
    ) -> Result<FlowSomAccelResult, String> {
        require_main_window(&window)?;
        let grid_size = grid_size.unwrap_or(10);
        let meta_clusters = meta_clusters.unwrap_or(8);
        let epochs = epochs.unwrap_or(10);
        let seed = seed.unwrap_or(42);
        tauri::async_runtime::spawn_blocking(move || {
            run_flowsom_parallel(
                &features,
                n_events,
                n_dims,
                grid_size,
                meta_clusters,
                epochs,
                seed,
            )
            .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("failed to join accel_flowsom task: {e}"))?
    }

    #[tauri::command]
    pub async fn accel_knn_graph(
        window: tauri::WebviewWindow,
        features: Vec<f32>,
        n_events: usize,
        n_dims: usize,
        k: usize,
        seed: Option<u64>,
    ) -> Result<KnnGraphResult, String> {
        require_main_window(&window)?;
        let seed = seed.unwrap_or(42);
        tauri::async_runtime::spawn_blocking(move || {
            build_knn_nndescent_parallel(&features, n_events, n_dims, k, seed)
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| format!("failed to join accel_knn_graph task: {e}"))?
    }

    pub fn install_agent_configs_ipc(
        targets: Vec<AgentTarget>,
        config_dir: Option<String>,
        dry_run: Option<bool>,
    ) -> Result<Vec<InstallReport>, String> {
        install_agent_configs_ipc_with_context(targets, config_dir, dry_run, None, None)
    }

    pub fn install_agent_configs_ipc_with_context(
        targets: Vec<AgentTarget>,
        config_dir: Option<String>,
        dry_run: Option<bool>,
        resource_dir: Option<&Path>,
        workspace_root: Option<&Path>,
    ) -> Result<Vec<InstallReport>, String> {
        if config_dir.is_some() {
            return Err("custom config_dir override is not permitted over IPC".to_string());
        }
        install_targets_with_context(&targets, resource_dir, workspace_root, dry_run.unwrap_or(false))
            .map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn get_agent_statuses(
        window: tauri::WebviewWindow,
    ) -> Result<Vec<AgentStatus>, String> {
        require_main_window(&window)?;
        inspect_agent_statuses().map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn detect_local_ai_clis(
        window: tauri::WebviewWindow,
    ) -> Result<Vec<LocalAiCliInfo>, String> {
        require_main_window(&window)?;
        Ok(detect_local_ai_clis_list())
    }

    #[tauri::command]
    pub fn get_strict_offline_mode(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<bool, String> {
        require_main_window(&window)?;
        Ok(state.is_strict_offline())
    }

    #[tauri::command]
    pub fn set_strict_offline_mode(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
        enabled: bool,
    ) -> Result<bool, String> {
        require_main_window(&window)?;
        Ok(state.set_strict_offline(enabled))
    }

    #[tauri::command]
    pub async fn run_local_cli_prompt(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
        cli_id: String,
        prompt: String,
        model: Option<String>,
        request_id: Option<String>,
    ) -> Result<LocalCliPromptResult, String> {
        use tauri::Emitter as _;
        require_main_window(&window)?;
        let stream_window = window.clone();
        let on_event: Arc<dyn Fn(LocalCliStreamEvent) + Send + Sync> = Arc::new(move |ev| {
            let _ = stream_window.emit("flowcyto://local-cli-stream", ev);
        });
        execute_local_cli_prompt_streaming(
            &state,
            cli_id,
            prompt,
            model,
            request_id,
            Some(on_event),
        )
        .await
    }

    #[tauri::command]
    pub fn install_agent_configs(
        window: tauri::WebviewWindow,
        app: tauri::AppHandle,
        state: tauri::State<'_, DesktopState>,
        targets: Vec<AgentTarget>,
        config_dir: Option<String>,
        dry_run: Option<bool>,
    ) -> Result<Vec<InstallReport>, String> {
        use tauri::Manager;
        require_main_window(&window)?;
        let resource_dir = app.path().resource_dir().ok();
        let vault_root = state.get_vault_root().ok().map(PathBuf::from);
        install_agent_configs_ipc_with_context(
            targets,
            config_dir,
            dry_run,
            resource_dir.as_deref(),
            vault_root.as_deref(),
        )
    }

    #[tauri::command]
    pub fn ws_bridge_status(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<WsBridgeStatus, String> {
        require_main_window(&window)?;
        let guard = state
            .ws_bridge
            .lock()
            .map_err(|_| "failed to lock ws_bridge state".to_string())?;
        if let Some(handle) = guard.as_ref() {
            Ok(handle.status())
        } else {
            let last_error = state
                .ws_bridge_error
                .lock()
                .ok()
                .and_then(|err| err.clone());
            Ok(WsBridgeStatus {
                running: false,
                host: DEFAULT_WS_HOST.to_string(),
                port: DEFAULT_WS_PORT,
                url: format!("ws://{DEFAULT_WS_HOST}:{DEFAULT_WS_PORT}"),
                connected_clients: 0,
                allowed_origins: allowed_origin_patterns(),
                token: None,
                last_error,
            })
        }
    }

    #[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
    #[serde(rename_all = "camelCase")]
    pub struct PlatformInfo {
        pub os: String,
        pub arch: String,
        pub version: String,
        pub display_server: String,
        pub node_available: bool,
        pub node_path: Option<String>,
    }

    pub fn detect_display_server() -> String {
        if let Ok(session) = std::env::var("XDG_SESSION_TYPE") {
            let trimmed = session.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        if std::env::var_os("WAYLAND_DISPLAY").is_some() {
            return "wayland".to_string();
        }
        if std::env::var_os("DISPLAY").is_some() {
            return "x11".to_string();
        }
        #[cfg(target_os = "macos")]
        {
            return "cocoa".to_string();
        }
        #[cfg(target_os = "windows")]
        {
            return "win32".to_string();
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            "headless".to_string()
        }
    }

    #[tauri::command]
    pub fn get_platform_info() -> PlatformInfo {
        let node_bin = crate::agent_installer::find_node_binary();
        let node_path_obj = Path::new(&node_bin);
        let node_available = node_path_obj.is_absolute() && node_path_obj.is_file();
        PlatformInfo {
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            display_server: detect_display_server(),
            node_available,
            node_path: if node_available { Some(node_bin) } else { None },
        }
    }

    #[tauri::command]
    pub fn get_opened_files(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<Vec<OpenedFileEntry>, String> {
        require_main_window(&window)?;
        state.take_pending_opened_files()
    }

    #[tauri::command]
    pub async fn read_opened_file(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
        path: String,
    ) -> Result<tauri::ipc::Response, String> {
        require_main_window(&window)?;
        let canon = state.verify_opened_file_allowed(&path)?;
        let bytes = tauri::async_runtime::spawn_blocking(move || {
            read_allowlisted_regular_file(&canon, MAX_OPENED_FILE_BYTES)
        })
        .await
        .map_err(|e| format!("failed to join read_opened_file task: {e}"))??;
        Ok(tauri::ipc::Response::new(bytes))
    }

    pub fn validate_plot_window_label(label: &str) -> Result<(), String> {
        if !label.starts_with("plot-") || label.len() <= 5 || label.len() > 64 {
            return Err("window label must start with 'plot-' and be 6..=64 chars".to_string());
        }
        if !label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err("window label contains invalid characters".to_string());
        }
        Ok(())
    }

    pub fn ensure_plot_window_capacity(open_plot_count: usize) -> Result<(), String> {
        if open_plot_count >= MAX_OPEN_PLOT_WINDOWS {
            return Err(format!(
                "maximum number of open plot windows ({MAX_OPEN_PLOT_WINDOWS}) reached"
            ));
        }
        Ok(())
    }

    fn is_valid_urlencoded_value(val: &str) -> bool {
        let bytes = val.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let b = bytes[i];
            if b == b'%' {
                if i + 2 >= bytes.len()
                    || !bytes[i + 1].is_ascii_hexdigit()
                    || !bytes[i + 2].is_ascii_hexdigit()
                {
                    return false;
                }
                // Forbid NUL byte encoding (%00)
                if bytes[i + 1] == b'0' && bytes[i + 2] == b'0' {
                    return false;
                }
                i += 3;
            } else if b.is_ascii_alphanumeric()
                || matches!(b, b'-' | b'_' | b'.' | b'~' | b'+' | b'*')
            {
                i += 1;
            } else {
                return false;
            }
        }
        true
    }

    pub fn build_plot_window_path(query: &str) -> Result<PathBuf, String> {
        if query.len() > MAX_PLOT_QUERY_LEN {
            return Err(format!(
                "plot window query exceeds maximum length ({MAX_PLOT_QUERY_LEN} bytes)"
            ));
        }
        if query
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
        {
            return Err("plot window query contains whitespace or control characters".to_string());
        }

        let trimmed = query.strip_prefix('?').unwrap_or(query);
        if trimmed.is_empty() {
            return Ok(PathBuf::from("index.html"));
        }

        if trimmed.contains("://")
            || trimmed.contains("..")
            || trimmed.contains('/')
            || trimmed.contains('\\')
            || trimmed.contains('#')
            || trimmed.contains('?')
        {
            return Err("invalid plot window query string".to_string());
        }

        for pair in trimmed.split('&') {
            let (k, v) = pair
                .split_once('=')
                .ok_or_else(|| "plot window query must consist of key=value pairs".to_string())?;
            if !ALLOWED_PLOT_QUERY_KEYS.contains(&k) {
                return Err(format!("unsupported plot window query key: '{k}'"));
            }
            if !is_valid_urlencoded_value(v) {
                return Err(format!("invalid characters in query parameter '{k}'"));
            }
        }

        Ok(PathBuf::from(format!("index.html?{trimmed}")))
    }

    /// Must remain `async fn` so Tauri runs it off the main UI thread; synchronous window creation
    /// deadlocks Windows WebView2 (see Tauri v2 `WebviewWindowBuilder::build` docs).
    #[tauri::command]
    pub async fn open_plot_window(
        window: tauri::WebviewWindow,
        app: tauri::AppHandle,
        label: String,
        title: String,
        query: String,
        width: Option<f64>,
        height: Option<f64>,
    ) -> Result<String, String> {
        use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

        require_sync_window(&window)?;
        validate_plot_window_label(&label)?;
        let rel_path = build_plot_window_path(&query)?;

        let clean_title: String = title
            .chars()
            .filter(|c| !c.is_control())
            .take(200)
            .collect();
        let safe_title = if clean_title.trim().is_empty() {
            "FlowCyto Plot".to_string()
        } else {
            clean_title
        };

        if let Some(existing) = app.get_webview_window(&label) {
            let _ = existing.unminimize();
            let _ = existing.set_focus();
            let _ = existing.set_title(&safe_title);
            return Ok(label);
        }

        let open_plot_count = app
            .webview_windows()
            .keys()
            .filter(|k| k.starts_with("plot-"))
            .count();
        ensure_plot_window_capacity(open_plot_count)?;

        let w = width.unwrap_or(820.0).clamp(520.0, 1800.0);
        let h = height.unwrap_or(680.0).clamp(440.0, 1400.0);

        WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(rel_path))
            .title(safe_title)
            .inner_size(w, h)
            .min_inner_size(520.0, 440.0)
            .resizable(true)
            .disable_drag_drop_handler()
            .build()
            .map_err(|e| format!("failed to open plot window: {e}"))?;

        Ok(label)
    }

    #[tauri::command]
    pub fn sync_window_state(
        window: tauri::WebviewWindow,
        app: tauri::AppHandle,
        payload: serde_json::Value,
    ) -> Result<(), String> {
        use tauri::Emitter;
        require_sync_window(&window)?;
        app.emit("flowcyto:window-sync", payload)
            .map_err(|e| format!("failed to broadcast window state: {e}"))
    }

    #[tauri::command]
    pub async fn check_latest_release(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<Option<String>, String> {
        require_main_window(&window)?;
        if state.is_strict_offline() {
            return Ok(None);
        }
        tauri::async_runtime::spawn_blocking(|| {
            let os = if cfg!(target_os = "macos") {
                "macos"
            } else if cfg!(target_os = "windows") {
                "windows"
            } else {
                "linux"
            };
            let arch = if cfg!(target_arch = "aarch64") {
                "arm64"
            } else if cfg!(target_arch = "x86_64") {
                "x64"
            } else {
                "unknown"
            };
            let current_version = env!("CARGO_PKG_VERSION");
            let user_agent = format!("FlowCyto/{current_version}");
            let osi_url = format!(
                "https://openscienceinfra.com/api/updates/flowcyto?v={current_version}&os={os}&arch={arch}"
            );
            const GITHUB_RELEASE_API: &str =
                "https://api.github.com/repos/jameshyojaelee/FlowCyto/releases/latest";

            let fetch_tag = |endpoint: &str| -> Option<String> {
                let mut cmd = std::process::Command::new("curl");
                cmd.args([
                    "-fsSL",
                    "--max-time",
                    "4",
                    "-H",
                    "Accept: application/vnd.github+json",
                    "-H",
                    &format!("User-Agent: {user_agent}"),
                    endpoint,
                ]);
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x0800_0000);
                }
                let output = cmd.output().ok()?;
                if !output.status.success() {
                    return None;
                }
                let json = serde_json::from_slice::<serde_json::Value>(&output.stdout).ok()?;
                if json.get("draft").and_then(|v| v.as_bool()).unwrap_or(false)
                    || json
                        .get("prerelease")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
                {
                    return None;
                }
                json.get("tag_name")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            };

            fetch_tag(&osi_url).or_else(|| fetch_tag(GITHUB_RELEASE_API))
        })
        .await
        .map_err(|e| format!("release check failed: {e}"))
    }

    #[tauri::command]
    pub fn open_download_page(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        if state.is_strict_offline() {
            return Err(
                "Blocked by Strict Offline Mode: opening external download pages is disabled."
                    .to_string(),
            );
        }
        const DOWNLOAD_URL: &str = "https://jameshyojaelee.github.io/FlowCyto/download/";
        #[cfg(target_os = "macos")]
        let status = std::process::Command::new("open").arg(DOWNLOAD_URL).spawn();
        #[cfg(target_os = "windows")]
        let status = std::process::Command::new("cmd")
            .args(["/C", "start", "", DOWNLOAD_URL])
            .spawn();
        #[cfg(all(unix, not(target_os = "macos")))]
        let status = std::process::Command::new("xdg-open")
            .arg(DOWNLOAD_URL)
            .spawn();
        status.map(|_| ()).map_err(|e| format!("failed to open download page: {e}"))
    }

    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct SignedUpdateProgress {
        pub phase: &'static str,
        pub downloaded_bytes: u64,
        pub total_bytes: Option<u64>,
    }

    /// 1-click Ed25519-signed in-app updater via `tauri-plugin-updater` + `tauri-plugin-process`.
    /// Strictly blocked under Strict Offline Mode. Returns `NO_SIGNED_MANIFEST:` on 404 so the UI
    /// can transparently fall back to opening the official download page.
    #[tauri::command]
    pub async fn install_signed_update(
        app: tauri::AppHandle,
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
    ) -> Result<(), String> {
        use std::sync::atomic::{AtomicU64, Ordering};
        use tauri::Emitter;
        use tauri_plugin_updater::UpdaterExt;

        require_main_window(&window)?;
        if state.is_strict_offline() {
            return Err(
                "Blocked by Strict Offline Mode: signed in-app updates are disabled.".to_string(),
            );
        }
        let updater = app
            .updater()
            .map_err(|e| format!("Updater unavailable: {e}"))?;
        let maybe_update = updater.check().await.map_err(|e| {
            let msg = e.to_string();
            let lower = msg.to_ascii_lowercase();
            if lower.contains("404")
                || lower.contains("not found")
                || lower.contains("could not fetch a valid release json")
            {
                format!("NO_SIGNED_MANIFEST: {msg}")
            } else {
                format!("Signed update check failed: {msg}")
            }
        })?;
        let Some(update) = maybe_update else {
            return Err("UP_TO_DATE: Already running the latest signed release.".to_string());
        };

        let _ = app.emit(
            "flowcyto:update-progress",
            SignedUpdateProgress {
                phase: "started",
                downloaded_bytes: 0,
                total_bytes: None,
            },
        );
        let downloaded = AtomicU64::new(0);
        let app_chunk = app.clone();
        let app_finish = app.clone();
        update
            .download_and_install(
                move |chunk_len, content_len| {
                    let total_so_far =
                        downloaded.fetch_add(chunk_len as u64, Ordering::Relaxed) + chunk_len as u64;
                    let _ = app_chunk.emit(
                        "flowcyto:update-progress",
                        SignedUpdateProgress {
                            phase: "progress",
                            downloaded_bytes: total_so_far,
                            total_bytes: content_len,
                        },
                    );
                },
                move || {
                    let _ = app_finish.emit(
                        "flowcyto:update-progress",
                        SignedUpdateProgress {
                            phase: "finished",
                            downloaded_bytes: 0,
                            total_bytes: None,
                        },
                    );
                },
            )
            .await
            .map_err(|e| format!("Signed update install failed: {e}"))?;

        app.restart();
    }

    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn save_file_dialog(
        window: tauri::WebviewWindow,
        app: tauri::AppHandle,
        state: tauri::State<'_, DesktopState>,
        default_name: String,
        content: Option<Vec<u8>>,
        content_base64: Option<String>,
        filter_name: Option<String>,
        extensions: Option<Vec<String>>,
        initial_dir: Option<String>,
        remember_workspace: Option<bool>,
    ) -> Result<Option<SavedFileResult>, String> {
        require_main_window(&window)?;
        let bytes: Vec<u8> = if let Some(b64) = content_base64 {
            if b64.len() > ((MAX_SAVE_FILE_BYTES as usize) / 3 + 1) * 4 {
                return Err(format!(
                    "file exceeds maximum allowed save size of {MAX_SAVE_FILE_BYTES} bytes"
                ));
            }
            decode_base64_strict(&b64)?
        } else if let Some(raw) = content {
            raw
        } else {
            return Err("save_file_dialog requires either content_base64 or content".to_string());
        };
        if (bytes.len() as u64) > MAX_SAVE_FILE_BYTES {
            return Err(format!(
                "file exceeds maximum allowed save size of {MAX_SAVE_FILE_BYTES} bytes"
            ));
        }

        let safe_name = sanitize_default_save_name(&default_name);
        let mut builder = app
            .dialog()
            .file()
            .set_parent(&window)
            .set_file_name(&safe_name);

        if let Some(dir_str) = initial_dir.as_deref() {
            let trimmed = dir_str.trim();
            if !trimmed.is_empty() {
                let candidate = PathBuf::from(trimmed);
                if candidate.is_dir() {
                    builder = builder.set_directory(candidate);
                }
            }
        }

        if let Some(exts) = extensions {
            let cleaned: Vec<String> = exts
                .into_iter()
                .map(|e| e.trim().trim_start_matches('.').to_string())
                .filter(|e| !e.is_empty() && !e.contains(['/', '\\', '\0']))
                .collect();
            if !cleaned.is_empty() {
                let refs: Vec<&str> = cleaned.iter().map(|s| s.as_str()).collect();
                let label = filter_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Files");
                builder = builder.add_filter(label, &refs);
            }
        }

        let (tx, rx) = tokio::sync::oneshot::channel();
        builder.save_file(move |fp| {
            let _ = tx.send(fp);
        });

        let selected = rx
            .await
            .map_err(|_| "save file dialog closed unexpectedly".to_string())?;
        let Some(file_path) = selected else {
            return Ok(None);
        };
        let target = file_path
            .into_path()
            .map_err(|e| format!("selected save location is not a local file path: {e}"))?;

        let target_for_write = target.clone();
        let saved = tauri::async_runtime::spawn_blocking(move || {
            write_bytes_atomic(&target_for_write, &bytes)
        })
        .await
        .map_err(|e| format!("failed to join save_file_dialog write task: {e}"))??;

        if remember_workspace.unwrap_or(false) {
            state.allowlist_saved_workspace(&target)?;
        }

        Ok(Some(saved))
    }

    #[tauri::command]
    pub async fn save_workspace_to_path(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
        path: String,
        content: String,
    ) -> Result<SavedFileResult, String> {
        require_main_window(&window)?;
        let canon = state.verify_writable_workspace_path(&path)?;
        tauri::async_runtime::spawn_blocking(move || write_bytes_atomic(&canon, content.as_bytes()))
            .await
            .map_err(|e| format!("failed to join save_workspace_to_path task: {e}"))?
    }

    #[tauri::command]
    pub async fn send_to_sigcurve(
        window: tauri::WebviewWindow,
        payload_json: String,
    ) -> Result<SigCurveSendResult, String> {
        require_main_window(&window)?;
        let (parsed_payload, handoff_id) = validate_sigcurve_handoff_payload(&payload_json)?;

        if let Some(home) = home_dir_os() {
            let sigcurve_dir = home.join(".sigcurve");
            let runtime_path = sigcurve_dir.join("desktop-runtime.json");

            // 1. Live push to running SigCurve Desktop over authenticated loopback WebSocket
            if let Some(runtime) = read_trusted_sigcurve_runtime(&runtime_path) {
                if !runtime.handoff_token.trim().is_empty() {
                    if let Ok(true) = push_sigcurve_handoff_ws(
                        &runtime.ws_url,
                        &runtime.handoff_token,
                        &parsed_payload,
                        &handoff_id,
                    )
                    .await
                    {
                        return Ok(SigCurveSendResult {
                            delivered: true,
                            transport: "desktop-ws".to_string(),
                            handoff_id,
                        });
                    }
                }
            }

            // 2. Auto-launch installed SigCurve Desktop with 0600 inbox handoff file
            if let Some(app_path) = find_installed_sigcurve_app() {
                let inbox_file = write_sigcurve_inbox_file(&sigcurve_dir, &handoff_id, &payload_json)?;
                #[cfg(target_os = "macos")]
                let launched = std::process::Command::new("open")
                    .arg("-a")
                    .arg(&app_path)
                    .arg(&inbox_file)
                    .spawn();
                #[cfg(not(target_os = "macos"))]
                let launched = std::process::Command::new(&app_path)
                    .arg(&inbox_file)
                    .spawn();
                if launched.is_ok() {
                    return Ok(SigCurveSendResult {
                        delivered: true,
                        transport: "desktop-launch".to_string(),
                        handoff_id,
                    });
                }
            }
        }

        // 3. Fall back to SigCurve Web Studio via URL hash
        Ok(SigCurveSendResult {
            delivered: false,
            transport: "fallback-web".to_string(),
            handoff_id,
        })
    }

    #[tauri::command]
    pub fn open_sigcurve_web(
        window: tauri::WebviewWindow,
        state: tauri::State<'_, DesktopState>,
        hash_fragment: String,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        if state.is_strict_offline() {
            return Err(
                "Blocked by Strict Offline Mode: launching SigCurve Web Studio is disabled."
                    .to_string(),
            );
        }
        let safe_hash = validate_sigcurve_hash_fragment(&hash_fragment)?;
        let url = format!("https://jameshyojaelee.github.io/SigCurve/#handoff={safe_hash}");
        #[cfg(target_os = "macos")]
        let status = std::process::Command::new("open").arg(&url).spawn();
        #[cfg(target_os = "windows")]
        let status = std::process::Command::new("cmd")
            .args(["/C", "start", "", &url])
            .spawn();
        #[cfg(all(unix, not(target_os = "macos")))]
        let status = std::process::Command::new("xdg-open").arg(&url).spawn();
        status
            .map(|_| ())
            .map_err(|e| format!("failed to open SigCurve Web Studio: {e}"))
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(has_tauri_context)]
    {
        use tauri::{Emitter, Manager};
        let app = tauri::Builder::default()
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_process::init())
            .manage(DesktopState::default())
            .setup(|app| {
                let state = app.state::<DesktopState>();

                // Restore persisted vault root if still valid, else pin default to app_data_dir/vault
                if let Some(persisted) = load_persisted_vault_root(app.handle()) {
                    let _ = state.set_vault_root(&persisted);
                } else if let Ok(app_data) = app.path().app_data_dir() {
                    let vault_dir = app_data.join("vault");
                    let _ = fs::create_dir_all(&vault_dir);
                    let _ = state.set_vault_root(&vault_dir);
                }

                // Start embedded localhost WS bridge on :47831 and persist owner-only 0600 ~/.flowcyto/ws-bridge.json
                match tauri::async_runtime::block_on(WsBridgeHandle::start(DEFAULT_WS_PORT)) {
                    Ok(mut bridge) => {
                        let _ = bridge.persist_default_runtime();
                        if let Ok(mut guard) = state.ws_bridge.lock() {
                            *guard = Some(bridge);
                        }
                        if let Ok(mut err_guard) = state.ws_bridge_error.lock() {
                            *err_guard = None;
                        }
                    }
                    Err(err) => {
                        if let Ok(mut err_guard) = state.ws_bridge_error.lock() {
                            *err_guard = Some(err.to_string());
                        }
                    }
                }

                // Allowlist and emit any cytometry files passed via OS startup args
                let startup_args: Vec<String> = std::env::args().skip(1).collect();
                for entry in register_startup_file_args(&state, &startup_args) {
                    let _ = app.emit("flowcyto:open-file", &entry);
                }

                Ok(())
            })
            .on_window_event(|window, event| {
                if window.label() == "main"
                    && matches!(
                        event,
                        tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
                    )
                {
                    for (label, win) in window.app_handle().webview_windows() {
                        if label.starts_with("plot-") {
                            let _ = win.close();
                        }
                    }
                }
            })
            .invoke_handler(tauri::generate_handler![
                commands::vault_get_root,
                commands::vault_set_root,
                commands::vault_read_workspace,
                commands::vault_write_workspace,
                commands::vault_list_fcs,
                commands::vault_read_fcs,
                commands::accel_parse_fcs_summary,
                commands::accel_bin_2d,
                commands::accel_flowsom,
                commands::accel_knn_graph,
                commands::get_agent_statuses,
                commands::detect_local_ai_clis,
                commands::get_strict_offline_mode,
                commands::set_strict_offline_mode,
                commands::run_local_cli_prompt,
                commands::install_agent_configs,
                commands::ws_bridge_status,
                commands::get_opened_files,
                commands::read_opened_file,
                commands::open_plot_window,
                commands::sync_window_state,
                commands::get_platform_info,
                commands::check_latest_release,
                commands::open_download_page,
                commands::install_signed_update,
                commands::save_file_dialog,
                commands::save_workspace_to_path,
                commands::send_to_sigcurve,
                commands::open_sigcurve_web,
            ])
            .build(tauri::generate_context!())
            .expect("error while building FlowCyto desktop application");

        app.run(|app_handle, event| {
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let tauri::RunEvent::Opened { urls } = event {
                let state = app_handle.state::<DesktopState>();
                for url in urls {
                    if let Ok(path) = url.to_file_path() {
                        if let Ok(entry) = state.allowlist_opened_file(&path) {
                            let _ = app_handle.emit("flowcyto:open-file", &entry);
                        }
                    }
                }
            }
            #[cfg(not(any(target_os = "macos", target_os = "ios")))]
            let _ = (app_handle, event);
        });
    }

    #[cfg(not(has_tauri_context))]
    {
        eprintln!(
            "FlowCyto desktop binary compiled without bundle icons; generate icons/ before launching."
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tauri_conf_enforces_bundle_id_frontend_dist_icons_csp_dragdrop_and_file_associations() {
        let raw = include_str!("../tauri.conf.json");
        let conf: serde_json::Value = serde_json::from_str(raw).unwrap();

        let id = conf["identifier"].as_str().unwrap();
        assert_eq!(id, "org.flowcyto.desktop");
        assert!(!id.ends_with(".app"));

        assert_eq!(
            conf["build"]["frontendDist"].as_str().unwrap(),
            "../../web/dist"
        );
        let before_build = conf["build"]["beforeBuildCommand"].as_str().unwrap();
        assert!(
            before_build.contains("@flowcyto/mcp-server")
                && before_build.contains("@flowcyto/cli")
                && before_build.contains("bundle-resources"),
            "beforeBuildCommand must build mcp-server, cli, and bundle desktop resources"
        );

        let resources: Vec<&str> = conf["bundle"]["resources"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert!(
            resources.contains(&"resources/*"),
            "bundle.resources must package bundled CLI/MCP resources"
        );

        // Tightened CSP: script-src 'self' without 'unsafe-inline', plus defense-in-depth directives
        let csp = conf["app"]["security"]["csp"].as_str().unwrap();
        assert!(csp.contains("default-src 'self';"));
        assert!(csp.contains("script-src 'self';"));
        assert!(
            !csp.contains("script-src 'self' 'unsafe-inline'"),
            "script-src must not permit 'unsafe-inline'"
        );
        assert!(csp.contains("worker-src 'self' blob:"));
        for required_directive in [
            "base-uri 'none';",
            "form-action 'none';",
            "object-src 'none';",
            "frame-ancestors 'none';",
        ] {
            assert!(
                csp.contains(required_directive),
                "CSP missing hardened directive: {required_directive}"
            );
        }

        // Native Tauri drag-drop must be disabled on main window so HTML5 drops work cleanly
        let main_win = &conf["app"]["windows"][0];
        assert_eq!(main_win["label"].as_str().unwrap(), "main");
        assert_eq!(main_win["dragDropEnabled"].as_bool(), Some(false));

        let icons: Vec<&str> = conf["bundle"]["icon"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        for required in [
            "icons/32x32.png",
            "icons/128x128.png",
            "icons/128x128@2x.png",
            "icons/icon.png",
            "icons/icon.icns",
            "icons/icon.ico",
        ] {
            assert!(icons.contains(&required), "missing icon {required}");
        }
        assert_eq!(conf["bundle"]["category"].as_str(), Some("Medical"));
        assert!(conf["bundle"]["linux"]["deb"]["depends"].is_array());
        assert!(conf["bundle"]["linux"]["rpm"].is_object());
        assert!(conf["bundle"]["linux"]["appimage"].is_object());

        let exts: Vec<&str> = conf["bundle"]["fileAssociations"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|fa| fa["ext"].as_array().unwrap())
            .map(|v| v.as_str().unwrap())
            .collect();
        for required_ext in ["fcs", "wsp", "flowcyto", "lmd", "acs"] {
            assert!(
                exts.contains(&required_ext),
                "missing file association {required_ext}"
            );
        }
        // L-16: OS bundler file associations must use single-label extensions without dots
        for ext in &exts {
            assert!(
                !ext.contains('.'),
                "file association extension '{ext}' must not contain dots"
            );
        }
        // P1: Never hijack generic system MIME types (.xml / .zip / arbitrary binary)
        for fa in conf["bundle"]["fileAssociations"].as_array().unwrap() {
            let mime = fa["mimeType"].as_str().unwrap_or("");
            assert!(
                !matches!(
                    mime,
                    "application/xml" | "text/xml" | "application/zip" | "application/octet-stream"
                ),
                "file association must not hijack generic MIME type '{mime}'"
            );
            assert!(
                fa["exportedType"]["identifier"].as_str().is_some(),
                "file association should declare a custom exportedType UTI"
            );
        }

        // H-21: Capabilities separate main window from minimal plot-* pop-out windows
        let default_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert_eq!(default_cap["windows"], serde_json::json!(["main"]));

        let plot_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/plot.json")).unwrap();
        assert_eq!(plot_cap["windows"], serde_json::json!(["plot-*"]));
        let plot_perms: Vec<&str> = plot_cap["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert!(plot_perms.contains(&"core:event:allow-listen"));
        assert!(plot_perms.contains(&"core:event:allow-unlisten"));
        assert!(
            !plot_perms.contains(&"core:default"),
            "plot-* capability must not grant full core:default permissions"
        );
    }

    #[test]
    fn strips_windows_verbatim_prefixes_for_policy_comparison() {
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\C:\Windows\System32"),
            r"C:\Windows\System32"
        );
        assert_eq!(strip_windows_verbatim_prefix(r"\\?\C:\"), r"C:\");
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\UNC\server\share\vault"),
            r"//server\share\vault"
        );
        assert_eq!(strip_windows_verbatim_prefix("/tmp/vault"), "/tmp/vault");
    }

    #[test]
    fn pinned_vault_root_rejects_root_home_shared_sensitive_and_system_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let state = DesktopState::default();

        // Reject root, shared dirs, sensitive dotfile dirs, Windows verbatim paths, and OS system dirs
        let mut forbidden_paths: Vec<String> = vec![
            "/",
            "/System",
            "/System/Library",
            "/etc",
            "/usr",
            "/usr/local",
            "/run",
            "/srv",
            "/snap",
            "/Users",
            "/tmp",
            "/private/tmp",
            "/var",
            "/private/var",
            "/var/log",
            "~",
            "~/.ssh",
            "~/.ssh/keys",
            "~/.gnupg",
            "~/.aws",
            "~/.config",
            "~/.config/gcloud",
            "/Windows",
            "C:\\Windows",
            "C:\\Windows\\System32",
            "C:\\Users",
            "C:\\",
            r"\\?\C:\",
            r"\\?\C:\Windows",
            r"\\?\C:\Windows\System32",
            r"\\?\C:\Users",
            "",
        ]
        .into_iter()
        .map(String::from)
        .collect();

        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            let home_pb = PathBuf::from(home);
            forbidden_paths.push(home_pb.display().to_string());
            forbidden_paths.push(home_pb.join(".ssh").display().to_string());
            forbidden_paths.push(home_pb.join(".ssh").join("id_rsa").display().to_string());
            forbidden_paths.push(home_pb.join(".gnupg").display().to_string());
            forbidden_paths.push(home_pb.join(".aws").display().to_string());
            forbidden_paths.push(home_pb.join(".config").display().to_string());
            forbidden_paths.push(home_pb.join(".config").join("app").display().to_string());
        }

        for forbidden in &forbidden_paths {
            assert!(
                state.set_vault_root(forbidden).is_err(),
                "set_vault_root MUST reject forbidden path '{forbidden}'"
            );
        }

        // Reject non-existent directory and regular file
        let missing = dir.path().join("does_not_exist");
        assert!(state.set_vault_root(&missing).is_err());
        let regular_file = dir.path().join("not_a_dir.txt");
        fs::write(&regular_file, b"hello").unwrap();
        assert!(state.set_vault_root(&regular_file).is_err());

        // Accept valid canonical directory and pin it in DesktopState
        let pinned = state.set_vault_root(dir.path()).unwrap();
        assert_eq!(pinned, state.get_vault_root().unwrap());

        let ws = serde_json::json!({ "name": "Pinned Vault Smoke Test", "schemaVersion": 1 });
        let written = state.write_workspace("smoke.flowcyto.json", &ws).unwrap();
        assert!(written.ends_with("smoke.flowcyto.json"));

        let loaded = state.read_workspace("smoke.flowcyto.json").unwrap();
        assert_eq!(loaded, ws);

        // Plain .json files must be rejected for workspace read/write (H-20)
        assert!(state.write_workspace("plain.json", &ws).is_err());
        assert!(state.read_workspace("plain.json").is_err());

        // Traversal through pinned vault must fail
        assert!(state.read_workspace("../escape.flowcyto.json").is_err());
        assert!(state.read_workspace("/etc/passwd").is_err());

        // Write an FCS 3.1 file and verify list_fcs + parse_fcs_summary use pinned root
        let vault = WorkspaceVault::open(dir.path()).unwrap();
        let fcs = accel::encode_test_fcs31(
            &["FSC-A", "SSC-A"],
            &[vec![100.0, 200.0, 300.0], vec![10.0, 20.0, 30.0]],
            true,
        );
        vault.write_bytes_atomic("samples/demo.fcs", &fcs).unwrap();

        let listed = state.list_fcs().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].relative_path, "samples/demo.fcs");

        let summary = state.parse_fcs_summary("samples/demo.fcs").unwrap();
        assert_eq!(summary.event_count, 3);
        assert_eq!(summary.channel_count, 2);
        assert!((summary.channels[0].mean - 200.0).abs() < 1e-6);

        // Traversal via parse_fcs_summary must also be blocked
        assert!(state.parse_fcs_summary("../secret.fcs").is_err());

        let binned = accel::bin_2d_parallel(
            &[0.0, 5.0, 10.0],
            &[0.0, 5.0, 10.0],
            None,
            16,
            Some((0.0, 10.0)),
            Some((0.0, 10.0)),
        )
        .unwrap();
        assert_eq!(binned.total_binned, 3);

        // Vault cytometry read returns exact bytes for contained .fcs and blocks traversal / non-cytometry
        let fcs_read = state.read_vault_cytometry_file("samples/demo.fcs").unwrap();
        assert_eq!(fcs_read, fcs);
        assert!(state.read_vault_cytometry_file("../secret.fcs").is_err());

        // C-6: IPC command must reject arbitrary config_dir overrides and empty targets
        let install_dir = tempfile::tempdir().unwrap();
        assert!(commands::install_agent_configs_ipc(
            vec![AgentTarget::ClaudeCode],
            Some(install_dir.path().display().to_string()),
            Some(true),
        )
        .is_err());
        assert!(commands::install_agent_configs_ipc(vec![], None, Some(true)).is_err());

        // Internal test-only helper still works for isolated temp dir verification
        let reports = agent_installer::install_targets_in_dir(
            &[AgentTarget::ClaudeCode, AgentTarget::Codex],
            install_dir.path(),
            false,
        )
        .unwrap();
        assert_eq!(reports.len(), 2);
    }

    #[test]
    fn window_label_guards_restrict_privileged_commands_to_main_and_allow_sync_from_plots() {
        assert!(commands::ensure_main_window_label("main").is_ok());
        assert!(commands::ensure_main_window_label("plot-abc123").is_err());
        assert!(commands::ensure_main_window_label("evil").is_err());
        assert!(commands::ensure_main_window_label("").is_err());

        // sync_window_state and open_plot_window share ensure_sync_window_label so pop-out
        // plot-* windows can sync edits and cascade child graph windows while blocking others.
        assert!(commands::ensure_sync_window_label("main").is_ok());
        assert!(commands::ensure_sync_window_label("plot-abc123").is_ok());
        assert!(commands::ensure_sync_window_label("plot-child_9").is_ok());
        assert!(commands::ensure_sync_window_label("plot-").is_err());
        assert!(commands::ensure_sync_window_label("plot-../evil").is_err());
        assert!(commands::ensure_sync_window_label("other").is_err());
        assert!(commands::ensure_sync_window_label("").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn open_pinned_vault_rejects_symlinked_forbidden_directory() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let etc_link = dir.path().join("etc_link");
        symlink("/etc", &etc_link).unwrap();

        let root_link = dir.path().join("root_link");
        symlink("/", &root_link).unwrap();

        // Direct validation rejects symlinks targeting forbidden directories or filesystem root.
        assert!(DesktopState::with_vault_root(etc_link.clone()).is_err());
        assert!(DesktopState::with_vault_root(root_link.clone()).is_err());

        // Raw DesktopState (bypassing set_vault_root) must still reject canonical forbidden targets.
        let raw_etc_state = DesktopState {
            ws_bridge: Mutex::new(None),
            ws_bridge_error: Mutex::new(None),
            vault_root: Mutex::new(etc_link),
            opened_files: Mutex::new(Vec::new()),
            pending_opened_files: Mutex::new(Vec::new()),
            opened_files_drained: AtomicBool::new(false),
            saved_workspace_paths: Mutex::new(Vec::new()),
            strict_offline: AtomicBool::new(false),
        };
        assert!(raw_etc_state.open_pinned_vault(false).is_err());
        assert!(raw_etc_state.open_pinned_vault(true).is_err());
        assert!(raw_etc_state.list_fcs().is_err());

        let raw_root_state = DesktopState {
            ws_bridge: Mutex::new(None),
            ws_bridge_error: Mutex::new(None),
            vault_root: Mutex::new(root_link),
            opened_files: Mutex::new(Vec::new()),
            pending_opened_files: Mutex::new(Vec::new()),
            opened_files_drained: AtomicBool::new(false),
            saved_workspace_paths: Mutex::new(Vec::new()),
            strict_offline: AtomicBool::new(false),
        };
        assert!(raw_root_state.open_pinned_vault(false).is_err());
        assert!(raw_root_state.open_pinned_vault(true).is_err());

        // TOCTOU swap: valid dir pinned via set_vault_root, then replaced with a symlink to /etc.
        let toctou_dir = dir.path().join("vault");
        fs::create_dir(&toctou_dir).unwrap();
        let state = DesktopState::with_vault_root(toctou_dir.clone()).unwrap();
        fs::remove_dir(&toctou_dir).unwrap();
        symlink("/etc", &toctou_dir).unwrap();

        assert!(state.open_pinned_vault(false).is_err());
        assert!(state.open_pinned_vault(true).is_err());
        assert!(state.list_fcs().is_err());
        assert!(state.read_workspace("ws.flowcyto.json").is_err());
        assert!(state
            .write_workspace("ws.flowcyto.json", &serde_json::json!({ "schemaVersion": 1 }))
            .is_err());
    }

    #[test]
    fn opened_files_allowlist_blocks_arbitrary_reads_symlinks_to_non_fcs_and_oversized_reads() {
        let dir = tempfile::tempdir().unwrap();
        let fcs_path = dir.path().join("donor1.fcs");
        let secret_path = dir.path().join("other.fcs");
        let unsupported_path = dir.path().join("notes.txt");

        fs::write(&fcs_path, b"FCS3.1_TEST_BYTES").unwrap();
        fs::write(&secret_path, b"UNOPENED_SECRET").unwrap();
        fs::write(&unsupported_path, b"not cytometry").unwrap();

        let state = DesktopState::default();

        // Reading non-allowlisted file must be rejected even if it exists on disk
        assert!(state
            .read_opened_file(&secret_path.display().to_string())
            .is_err());

        // Unsupported file extension must be rejected by allowlist
        assert!(state.allowlist_opened_file(&unsupported_path).is_err());

        // M-22: Symlink with .fcs name pointing to non-cytometry file must be rejected AFTER canonicalization
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let spoofed_link = dir.path().join("spoofed.fcs");
            symlink(&unsupported_path, &spoofed_link).unwrap();
            assert!(
                state.allowlist_opened_file(&spoofed_link).is_err(),
                "symlink to unsupported extension must be rejected after canonicalization"
            );
            assert!(
                state
                    .read_opened_file(&spoofed_link.display().to_string())
                    .is_err(),
                "read_opened_file must reject symlink to unsupported file"
            );
        }

        // Startup CLI args helper registers valid cytometry files and ignores flags / unsupported files
        let registered = register_startup_file_args(
            &state,
            &[
                "--debug".to_string(),
                unsupported_path.display().to_string(),
                fcs_path.display().to_string(),
            ],
        );
        assert_eq!(registered.len(), 1);
        assert_eq!(registered[0].name, "donor1.fcs");

        let list = state.get_opened_files().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "donor1.fcs");

        // Reading the allowlisted file succeeds; reading the other file still fails
        let bytes = state.read_opened_file(&list[0].path).unwrap();
        assert_eq!(bytes, b"FCS3.1_TEST_BYTES");
        assert!(state
            .read_opened_file(&secret_path.display().to_string())
            .is_err());

        // M-22: Size limit cap rejects files exceeding max_bytes
        assert!(state.read_opened_file_with_limit(&list[0].path, 4).is_err());
        assert_eq!(
            state
                .read_opened_file_with_limit(&list[0].path, 64)
                .unwrap(),
            b"FCS3.1_TEST_BYTES"
        );

        // Draining pending startup files returns them once while keeping allowlist active
        let pending_first = state.take_pending_opened_files().unwrap();
        assert_eq!(pending_first.len(), 1);
        assert_eq!(pending_first[0].name, "donor1.fcs");
        let pending_second = state.take_pending_opened_files().unwrap();
        assert!(pending_second.is_empty());
        assert_eq!(state.read_opened_file(&list[0].path).unwrap(), b"FCS3.1_TEST_BYTES");
    }

    #[test]
    fn plot_window_validators_block_injection_cap_windows_and_allow_valid_queries() {
        assert!(commands::validate_plot_window_label("plot-sample0-gate1").is_ok());
        assert!(commands::validate_plot_window_label("plot-").is_err());
        assert!(commands::validate_plot_window_label("main").is_err());
        assert!(commands::validate_plot_window_label("plot-../evil").is_err());
        assert!(commands::validate_plot_window_label("plot-bad space").is_err());

        // M-23: Max open plot window cap
        assert!(commands::ensure_plot_window_capacity(0).is_ok());
        assert!(commands::ensure_plot_window_capacity(MAX_OPEN_PLOT_WINDOWS - 1).is_ok());
        assert!(commands::ensure_plot_window_capacity(MAX_OPEN_PLOT_WINDOWS).is_err());

        // Valid windowManager.ts queries (including percent-encoded JSON in tx/ty)
        let path = commands::build_plot_window_path("view=popout&sample=0&gate=cd4").unwrap();
        assert_eq!(
            path,
            PathBuf::from("index.html?view=popout&sample=0&gate=cd4")
        );
        let full_query = "view=popout&mode=plot&sample=0&session=abc-123&opener=def-456&gate=g1&drill=1&x=FSC-A&y=CD3%2FFITC&type=density&tx=%7B%22kind%22%3A%22linear%22%7D&ty=%7B%22kind%22%3A%22asinh%22%7D";
        assert!(commands::build_plot_window_path(full_query).is_ok());
        assert_eq!(
            commands::build_plot_window_path("").unwrap(),
            PathBuf::from("index.html")
        );

        // Reject injection, unknown keys, fragments, NUL encoding, and oversized queries
        for bad in [
            "https://evil.example",
            "../etc/passwd",
            "/absolute",
            "view=popout#fragment",
            "view=popout&evilKey=1",
            "view=popout&gate=cd4%00",
            "view=popout&gate=cd4%ZZ",
            "view=popout&gate=a/b",
            "view=popout\nX-Test: 1",
            "view=popout&gate=foo bar",
        ] {
            assert!(
                commands::build_plot_window_path(bad).is_err(),
                "build_plot_window_path MUST reject '{bad}'"
            );
        }
        let oversized = format!("view=popout&gate={}", "a".repeat(MAX_PLOT_QUERY_LEN));
        assert!(commands::build_plot_window_path(&oversized).is_err());
    }

    #[test]
    fn saved_workspace_allowlist_and_atomic_write_enforce_security_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let chosen_ws = dir.path().join("experiment1.flowcyto.json");
        let opened_ws = dir.path().join("opened.flowcyto.json");
        let opened_fcs = dir.path().join("sample.fcs");
        let unallowlisted = dir.path().join("other.flowcyto.json");

        fs::write(&opened_ws, b"{\"v\":1}").unwrap();
        fs::write(&opened_fcs, b"FCS3.1").unwrap();
        fs::write(&unallowlisted, b"{\"secret\":true}").unwrap();

        assert_eq!(
            sanitize_default_save_name("../dir/nested/exp1.flowcyto.json"),
            "exp1.flowcyto.json"
        );
        assert_eq!(sanitize_default_save_name("   "), "workspace.flowcyto.json");

        // Atomic write creates target file without leaving temp artifacts behind
        let initial = write_bytes_atomic(&chosen_ws, b"{\"schema\":1}").unwrap();
        assert_eq!(initial.name, "experiment1.flowcyto.json");
        assert!(initial.directory.is_some());
        assert_eq!(fs::read_to_string(&chosen_ws).unwrap(), "{\"schema\":1}");
        let leftover_tmps: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".flowcyto-save-"))
            .collect();
        assert!(leftover_tmps.is_empty());

        let state = DesktopState::default();

        // Arbitrary un-allowlisted paths MUST be rejected
        assert!(state
            .write_allowlisted_workspace(&unallowlisted.display().to_string(), "{}")
            .is_err());

        // Allowlisting a user-chosen save path permits in-place overwrite
        state.allowlist_saved_workspace(&chosen_ws).unwrap();
        let updated = state
            .write_allowlisted_workspace(&chosen_ws.display().to_string(), "{\"schema\":2}")
            .unwrap();
        assert_eq!(updated.name, "experiment1.flowcyto.json");
        assert_eq!(fs::read_to_string(&chosen_ws).unwrap(), "{\"schema\":2}");

        // Opening a .flowcyto.json via OS open permits in-place overwrite, while .fcs does NOT
        state.allowlist_opened_file(&opened_ws).unwrap();
        state.allowlist_opened_file(&opened_fcs).unwrap();
        assert!(state
            .write_allowlisted_workspace(&opened_ws.display().to_string(), "{\"v\":2}")
            .is_ok());
        assert_eq!(fs::read_to_string(&opened_ws).unwrap(), "{\"v\":2}");
        assert!(state
            .write_allowlisted_workspace(&opened_fcs.display().to_string(), "OVERWRITE")
            .is_err());
        assert_eq!(fs::read_to_string(&opened_fcs).unwrap(), "FCS3.1");
    }

    #[test]
    fn sigcurve_handoff_validates_payload_auth_ws_ack_and_inbox_permissions() {
        let payload = serde_json::json!({
            "protocol": "sigcurve-handoff-v1",
            "sourceApp": "FlowCyto",
            "sourceVersion": "0.1.10",
            "handoffId": "fc_study_abc123",
            "sentAt": "2026-12-18T20:00:00.000Z",
            "studyTitle": "PBMC Cohort",
            "metricChannel": "CD4-PE",
            "tables": [{
                "id": "fc-pct-parent",
                "title": "Populations — % Parent",
                "yTitle": "% of Parent",
                "yUnits": "%",
                "kind": "column",
                "rowTitles": ["Healthy 1", "Stimulated 1"],
                "columns": [{ "id": "cd4", "name": "CD4+", "values": [61.3, 44.2] }]
            }]
        });
        let payload_str = payload.to_string();

        // Payload + URL + hash validators
        let (parsed, hid) = validate_sigcurve_handoff_payload(&payload_str).unwrap();
        assert_eq!(hid, "fc_study_abc123");
        assert!(validate_sigcurve_handoff_payload("{\"protocol\":\"wrong\"}").is_err());
        assert!(validate_loopback_ws_url("ws://127.0.0.1:47841").is_ok());
        assert!(validate_loopback_ws_url("ws://evil.example:47841").is_err());
        assert!(validate_sigcurve_hash_fragment("z1.abcDEF_123-xyz").is_ok());
        assert!(validate_sigcurve_hash_fragment("http://evil.example").is_err());

        // Inbox file writes atomically with owner-only permissions
        let dir = tempfile::tempdir().unwrap();
        let inbox_file = write_sigcurve_inbox_file(dir.path(), "../fc_study_abc123", &payload_str).unwrap();
        assert!(inbox_file.ends_with("inbox/flowcyto-fc_study_abc123.sigcurve-handoff.json"));
        assert_eq!(fs::read_to_string(&inbox_file).unwrap(), payload_str);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&inbox_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Live loopback WS push verifies token check and ACK
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            use futures_util::{SinkExt, StreamExt};
            use tokio::net::TcpListener;
            use tokio_tungstenite::{accept_async, tungstenite::Message};

            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let expected_token = "deadbeef0123456789abcdef";

            let server = tokio::spawn(async move {
                for _ in 0..2 {
                    let (stream, _) = listener.accept().await.unwrap();
                    let mut ws = accept_async(stream).await.unwrap();
                    if let Some(Ok(Message::Text(txt))) = ws.next().await {
                        let req: serde_json::Value = serde_json::from_str(&txt).unwrap();
                        let ok = req.get("type").and_then(|v| v.as_str()) == Some("suite_handoff")
                            && req.get("token").and_then(|v| v.as_str()) == Some(expected_token);
                        let id = req
                            .pointer("/payload/handoffId")
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let ack = serde_json::json!({
                            "type": "suite_handoff_ack",
                            "handoffId": id,
                            "ok": ok
                        });
                        let _ = ws.send(Message::Text(ack.to_string().into())).await;
                    }
                }
            });

            let url = format!("ws://127.0.0.1:{port}");
            assert!(push_sigcurve_handoff_ws(&url, expected_token, &parsed, &hid).await.unwrap());
            assert!(!push_sigcurve_handoff_ws(&url, "wrong_token", &parsed, &hid).await.unwrap());
            server.await.unwrap();
        });
    }

    #[test]
    fn local_cli_request_enforces_allowlist_size_cap_and_strict_offline_mode() {
        let state = DesktopState::default();

        // Allowlist matches exact zero-shell argument vectors
        assert_eq!(
            validate_local_cli_request(&state, "claude", "Summarize gates", None).unwrap(),
            (
                "claude",
                vec![
                    "-p".to_string(),
                    "--output-format".to_string(),
                    "text".to_string()
                ],
                None
            )
        );
        assert_eq!(
            validate_local_cli_request(&state, "claude", "Summarize gates", Some("claude-sonnet-5-5"))
                .unwrap(),
            (
                "claude",
                vec![
                    "-p".to_string(),
                    "--output-format".to_string(),
                    "text".to_string(),
                    "--model".to_string(),
                    "claude-sonnet-5-5".to_string(),
                ],
                Some("claude-sonnet-5-5".to_string())
            )
        );
        assert_eq!(
            validate_local_cli_request(
                &state,
                "claude",
                "Summarize gates",
                Some("claude-mythos-5-2[1m]")
            )
            .unwrap(),
            (
                "claude",
                vec![
                    "-p".to_string(),
                    "--output-format".to_string(),
                    "text".to_string(),
                    "--model".to_string(),
                    "claude-mythos-5-2[1m]".to_string(),
                ],
                Some("claude-mythos-5-2[1m]".to_string())
            )
        );
        assert_eq!(
            validate_local_cli_request(&state, "codex", "Summarize gates", Some("gpt-6.3-astra"))
                .unwrap(),
            (
                "codex",
                vec![
                    "exec".to_string(),
                    "--model".to_string(),
                    "gpt-6.3-astra".to_string(),
                    "-".to_string(),
                ],
                Some("gpt-6.3-astra".to_string())
            )
        );
        assert_eq!(
            validate_local_cli_request(&state, "gemini", "Summarize gates", Some("gemini-4-neon"))
                .unwrap(),
            (
                "gemini",
                vec![
                    "--model".to_string(),
                    "gemini-4-neon".to_string(),
                    "-p".to_string(),
                    String::new(),
                ],
                Some("gemini-4-neon".to_string())
            )
        );

        // Model flag injection, non-alphanumeric leading chars, and shell metacharacters rejected
        assert!(validate_local_cli_request(&state, "claude", "Hi", Some("--dangerously-skip-permissions")).is_err());
        assert!(validate_local_cli_request(&state, "claude", "Hi", Some("-p")).is_err());
        assert!(validate_local_cli_request(&state, "claude", "Hi", Some(" --model=evil")).is_err());
        assert!(validate_local_cli_request(&state, "claude", "Hi", Some("[1m]")).is_err());
        assert!(validate_local_cli_request(&state, "claude", "Hi", Some("claude; rm -rf /")).is_err());
        assert!(validate_local_cli_request(&state, "claude", "Hi", Some("claude$(whoami)")).is_err());
        assert!(validate_local_cli_request(&state, "claude", "Hi", Some("claude`id`")).is_err());
        assert!(validate_local_cli_request(&state, "claude", "Hi", Some("claude|cat")).is_err());
        assert!(validate_local_cli_request(&state, "claude", "Hi", Some("claude&id")).is_err());
        assert!(validate_local_cli_request(&state, "claude", "Hi", Some("claude\n--evil")).is_err());
        let overlong_model = "a".repeat(MAX_LOCAL_CLI_MODEL_LEN + 1);
        assert!(validate_local_cli_request(&state, "claude", "Hi", Some(&overlong_model)).is_err());
        // Blank model string cleanly normalizes to None (CLI default)
        assert_eq!(
            validate_local_cli_request(&state, "claude", "Hi", Some("   ")).unwrap().2,
            None
        );

        // Unknown / shell CLI rejected
        assert!(validate_local_cli_request(&state, "sh", "id", None).is_err());
        assert!(validate_local_cli_request(&state, "bash", "id", None).is_err());

        // Empty or >128 KB prompt rejected
        assert!(validate_local_cli_request(&state, "claude", "   ", None).is_err());
        let oversized = "a".repeat(MAX_LOCAL_CLI_PROMPT_BYTES + 1);
        assert!(validate_local_cli_request(&state, "claude", &oversized, None).is_err());

        // Strict Offline Mode hard-blocks all local cloud CLIs
        state.set_strict_offline(true);
        assert!(state.is_strict_offline());
        let offline_err =
            validate_local_cli_request(&state, "claude", "Summarize gates", None).unwrap_err();
        assert!(offline_err.contains("Strict Offline Mode"));
        state.set_strict_offline(false);
        assert!(validate_local_cli_request(&state, "claude", "Summarize gates", None).is_ok());

        // Detection always returns the 3 allowlisted specs
        let detected = detect_local_ai_clis_list();
        let ids: Vec<&str> = detected.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, vec!["claude", "codex", "gemini"]);
    }

    #[test]
    fn validate_local_cli_model_allows_bracket_tags_and_blocks_injection() {
        for valid in [
            "claude-sonnet-5-5",
            "claude-opus-5-5",
            "claude-haiku-5-5",
            "claude-fable-5-2",
            "claude-mythos-5-2[1m]",
            "claude-opus-5-5[1m]",
            "claude-opus-5-6",
            "claude-sonnet-5-6",
            "claude-opus-4-6",
            "claude-sonnet-4-6",
            "sonnet",
            "opus",
            "haiku",
            "gpt-6.3-astra",
            "gpt-5.4-mini",
            "gemini-4-neon",
            "gemini-3.1-pro-preview",
            "  claude-mythos-5-2[1m]  ",
        ] {
            let parsed = validate_local_cli_model(Some(valid)).unwrap();
            assert_eq!(parsed.as_deref(), Some(valid.trim()));
        }

        assert_eq!(validate_local_cli_model(None).unwrap(), None);
        assert_eq!(validate_local_cli_model(Some("")).unwrap(), None);
        assert_eq!(validate_local_cli_model(Some("   ")).unwrap(), None);

        for invalid in [
            "-p",
            "--dangerously-skip-permissions",
            " --model=foo",
            "[1m]",
            "/bin/sh",
            "../evil",
            "claude;id",
            "claude && whoami",
            "claude|cat",
            "claude$(id)",
            "claude`id`",
            "claude'quoted'",
            "claude\"quoted\"",
            "claude\n--evil",
        ] {
            assert!(
                validate_local_cli_model(Some(invalid)).is_err(),
                "expected invalid model to be rejected: {invalid}"
            );
        }
    }

    #[test]
    fn loop7_cli_pipe_cap_secret_redaction_atomic_symlink_guard_and_runtime_trust() {
        // 1. Secret redaction & 2 MiB pipe cap
        let raw_secret = "Header Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload and key=sk-ant-api03-1234567890abcdef and ntn_1234567890abcdef and AIzaSyA1234567890123456789";
        let redacted = redact_cli_output_secrets(raw_secret);
        assert!(!redacted.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!redacted.contains("sk-ant-api03"));
        assert!(!redacted.contains("ntn_1234567890abcdef"));
        assert!(!redacted.contains("AIzaSyA1234567890123456789"));
        assert!(redacted.contains("[REDACTED]"));

        let oversized = vec![b'x'; 256];
        let capped = read_bounded_cli_pipe(std::io::Cursor::new(oversized), 64);
        assert!(capped.starts_with(&"x".repeat(64)));
        assert!(capped.contains("truncated"));

        // 2. parse_fcs_summary rejects non-cytometry vault files
        let dir = tempfile::tempdir().unwrap();
        let state = DesktopState::with_vault_root(dir.path().to_path_buf()).unwrap();
        let vault = WorkspaceVault::open(dir.path()).unwrap();
        vault.write_bytes_atomic("notes.txt", b"not an fcs").unwrap();
        assert!(state.parse_fcs_summary("notes.txt").is_err());

        // 3. write_bytes_atomic refuses symlink targets and sets 0600; read_trusted_sigcurve_runtime rejects 0666/symlinks
        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let victim = dir.path().join("victim.txt");
            fs::write(&victim, b"SAFE").unwrap();
            let link = dir.path().join("evil_link.flowcyto.json");
            symlink(&victim, &link).unwrap();
            assert!(write_bytes_atomic(&link, b"PWNED").is_err());
            assert_eq!(fs::read(&victim).unwrap(), b"SAFE");

            let saved_file = dir.path().join("private.flowcyto.json");
            write_bytes_atomic(&saved_file, b"{}").unwrap();
            let mode = fs::metadata(&saved_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);

            let rt_file = dir.path().join("desktop-runtime.json");
            fs::write(
                &rt_file,
                r#"{"wsUrl":"ws://127.0.0.1:47841","handoffToken":"tok123"}"#,
            )
            .unwrap();
            fs::set_permissions(&rt_file, fs::Permissions::from_mode(0o666)).unwrap();
            assert!(
                read_trusted_sigcurve_runtime(&rt_file).is_none(),
                "world-writable desktop-runtime.json must not be trusted"
            );
            fs::set_permissions(&rt_file, fs::Permissions::from_mode(0o600)).unwrap();
            assert!(read_trusted_sigcurve_runtime(&rt_file).is_some());
        }
    }

    #[test]
    fn claude_stream_json_emits_live_events_and_redacts_secrets() {
        let ndjson = concat!(
            "{\"type\":\"system\",\"subtype\":\"init\"}\n",
            "{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"checking gates\"}}}\n",
            "{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_start\",\"content_block\":{\"type\":\"tool_use\",\"name\":\"mcp__flowcyto__run_diagnostics\"}}}\n",
            "{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"CD4+ population looks clean. \"}}}\n",
            "{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Token sk-ant-api03-1234567890abcdef\"}}}\n",
            "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"CD4+ population looks clean. Token sk-ant-api03-1234567890abcdef\"}\n"
        );
        let captured = Arc::new(Mutex::new(Vec::<LocalCliStreamEvent>::new()));
        let sink = Arc::clone(&captured);
        let assembled = read_bounded_cli_stdout_streaming(
            std::io::Cursor::new(ndjson.as_bytes()),
            MAX_LOCAL_CLI_OUTPUT_BYTES as usize,
            true,
            "fc-req-1".to_string(),
            Some(Arc::new(move |ev| {
                sink.lock().unwrap().push(ev);
            })),
        );
        assert!(assembled.contains("CD4+ population looks clean."));
        assert!(!assembled.contains("sk-ant-api03"));
        assert!(!assembled.contains("stream_event"));

        let events = captured.lock().unwrap();
        assert!(events.iter().all(|e| e.request_id == "fc-req-1"));
        assert!(events.iter().any(|e| e.kind == "status" && e.phase.as_deref() == Some("Reasoning…")));
        assert!(events.iter().any(|e| e.kind == "tool_start" && e.tool.as_deref() == Some("run_diagnostics")));
        assert!(events.iter().any(|e| e.kind == "delta" && e.text.as_deref() == Some("CD4+ population looks clean. ")));
        assert!(events.iter().all(|e| !e.text.as_deref().unwrap_or("").contains("sk-ant-api03")));
    }
}
