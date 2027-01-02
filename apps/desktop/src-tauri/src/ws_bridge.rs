use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio::sync::{broadcast, watch, OwnedSemaphorePermit, Semaphore};
use tokio_tungstenite::accept_hdr_async_with_config;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

pub const DEFAULT_WS_HOST: &str = "127.0.0.1";
pub const DEFAULT_WS_PORT: u16 = 47831;
pub const PIXELOGY_WS_PORT: u16 = 47851;
pub const OSI_LIVE_V2_PROTOCOL: &str = "osi-live-v2";
pub const OSI_LIVE_V2_APPS: [&str; 6] = [
    "pixelogy",
    "flowcyto",
    "pstash",
    "figsmith",
    "sigcurve",
    "openscienceinfra-ios",
];
pub const MIN_OSI_HMAC_SECRET_BYTES: usize = 16;
pub const DEFAULT_OSI_MAX_AGE_MS: i64 = 5 * 60 * 1000;
pub const DEFAULT_OSI_MAX_FUTURE_SKEW_MS: i64 = 30 * 1000;
pub const DEFAULT_OSI_REPLAY_CACHE_MAX: usize = 10_000;
pub const MAX_WS_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_WS_CLIENTS: usize = 16;
pub const MAX_WS_REJECT_TASKS: usize = 8;
pub const WS_BROADCAST_CAPACITY: usize = 32;
pub const WS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
pub const WS_WRITE_TIMEOUT: Duration = Duration::from_secs(10);
pub const WS_READ_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
pub const WS_RUNTIME_FILENAME: &str = "ws-bridge.json";

static WS_RUNTIME_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WsBridgeRuntimeInfo {
    pub version: u32,
    pub app: String,
    pub host: String,
    pub port: u16,
    pub ws_url: String,
    pub token: String,
    pub pid: u32,
}

fn resolve_default_flowcyto_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
            .map(|h| h.join(".flowcyto"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .map(|h| h.join(".flowcyto"))
    }
}

/// Atomically persist the per-launch Desktop WS bridge runtime metadata (`ws-bridge.json`)
/// with strict `0600` permissions inside `0700` `flowcyto_dir`, refusing symlinks (P1-FC-3).
pub fn write_ws_bridge_runtime_file(
    flowcyto_dir: &Path,
    info: &WsBridgeRuntimeInfo,
) -> Result<PathBuf, std::io::Error> {
    if let Ok(meta) = fs::symlink_metadata(flowcyto_dir) {
        if meta.file_type().is_symlink() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                format!(
                    "refusing to write WS bridge runtime under symlinked directory: {}",
                    flowcyto_dir.display()
                ),
            ));
        }
        if !meta.file_type().is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!(
                    "WS bridge runtime parent is not a directory: {}",
                    flowcyto_dir.display()
                ),
            ));
        }
    } else {
        crate::vault::create_dir_all_0700(flowcyto_dir)?;
    }

    #[cfg(unix)]
    {
        let _ = fs::set_permissions(flowcyto_dir, fs::Permissions::from_mode(0o700));
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(flowcyto_dir)?;
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "WS bridge runtime parent failed symlink/directory check",
            ));
        }
        extern "C" {
            fn geteuid() -> u32;
        }
        // SAFETY: `geteuid()` is a thread-safe POSIX syscall taking no arguments.
        let euid = unsafe { geteuid() };
        if meta.uid() != euid || (meta.mode() & 0o077) != 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "WS bridge runtime directory must be owned by current user with 0700 permissions",
            ));
        }
    }

    let target = flowcyto_dir.join(WS_RUNTIME_FILENAME);
    if let Ok(existing) = fs::symlink_metadata(&target) {
        if existing.file_type().is_symlink() || !existing.file_type().is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                format!(
                    "refusing to overwrite symlink or non-regular WS runtime file: {}",
                    target.display()
                ),
            ));
        }
    }

    let seq = WS_RUNTIME_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = flowcyto_dir.join(format!(".ws-bridge.{}.{seq}.tmp", std::process::id()));
    let serialized = serde_json::to_vec_pretty(info)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        opts.mode(0o600)
            .custom_flags(crate::vault::UNIX_O_NOFOLLOW_NONBLOCK);
    }
    let write_res = (|| -> Result<(), std::io::Error> {
        let mut file = opts.open(&tmp)?;
        #[cfg(unix)]
        {
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(&serialized)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, &target)?;
        #[cfg(unix)]
        {
            let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }

    Ok(target)
}

fn remove_owned_ws_bridge_runtime_file(runtime_path: &Path, expected_port: u16, expected_pid: u32) {
    let meta = match fs::symlink_metadata(runtime_path) {
        Ok(m) => m,
        Err(_) => return,
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() || meta.len() > 65_536 {
        return;
    }
    if let Ok(bytes) = crate::vault::read_bounded_regular_file(runtime_path, 65_536) {
        if let Ok(parsed) = serde_json::from_slice::<WsBridgeRuntimeInfo>(&bytes) {
            if parsed.pid == expected_pid && parsed.port == expected_port {
                let _ = fs::remove_file(runtime_path);
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsBridgeStatus {
    pub running: bool,
    pub host: String,
    pub port: u16,
    pub url: String,
    pub connected_clients: usize,
    pub allowed_origins: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// Generate a 256-bit (64-hex-char) per-launch random secret token for authenticating
/// local WebSocket clients against `:47831` strictly from the OS CSPRNG (P1-FC2-4).
pub fn generate_ws_token() -> String {
    let mut buf = [0u8; 32];
    fill_os_csprng(&mut buf);
    let mut out = String::with_capacity(64);
    for b in buf {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn fill_os_csprng(buf: &mut [u8]) {
    #[cfg(unix)]
    {
        use std::io::Read;
        let mut f = std::fs::File::open("/dev/urandom")
            .expect("OS CSPRNG /dev/urandom must be available for WS bridge token generation");
        f.read_exact(buf)
            .expect("failed reading 32 random bytes from /dev/urandom");
    }
    #[cfg(windows)]
    {
        extern "system" {
            // RtlGenRandom exported by advapi32 (linked by std on Windows).
            fn SystemFunction036(random_buffer: *mut u8, random_buffer_length: u32) -> u8;
        }
        let len = u32::try_from(buf.len()).expect("CSPRNG buffer length fits in u32");
        // SAFETY: `buf` points to `len` valid writable bytes.
        let ok = unsafe { SystemFunction036(buf.as_mut_ptr(), len) };
        assert!(ok != 0, "Windows OS CSPRNG (RtlGenRandom) failed");
    }
}

/// Constant-time byte comparison to prevent timing side-channels on bearer/query token checks.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() || a.is_empty() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

// ===========================================================================
// Pure-Rust FIPS 180-4 SHA-256, RFC 2104 HMAC-SHA256, RFC 8785 Canonical JSON
// & `osi-live-v2` Envelope Verification + Loopback-Only Enforcement
// ===========================================================================

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
    0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
    0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
    0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
    0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
    0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
    0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
    0xc67178f2,
];

/// Pure-Rust FIPS 180-4 SHA-256 (zero external crypto dependencies).
pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let padded_len = ((data.len() + 9 + 63) / 64) * 64;
    let mut padded = Vec::with_capacity(padded_len);
    padded.extend_from_slice(data);
    padded.push(0x80);
    padded.resize(padded_len - 8, 0);
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 64];
    for chunk in padded.chunks_exact(64) {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

/// Pure-Rust RFC 2104 HMAC-SHA256.
pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256(key);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut inner = Vec::with_capacity(64 + data.len());
    for &b in &key_block {
        inner.push(b ^ 0x36);
    }
    inner.extend_from_slice(data);
    let inner_digest = sha256(&inner);

    let mut outer = Vec::with_capacity(64 + 32);
    for &b in &key_block {
        outer.push(b ^ 0x5c);
    }
    outer.extend_from_slice(&inner_digest);
    sha256(&outer)
}

pub fn bytes_to_hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn hex_decode_32_lower(hex: &str) -> Option<[u8; 32]> {
    let bytes = hex.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        let hi = match bytes[i * 2] {
            b'0'..=b'9' => bytes[i * 2] - b'0',
            b'a'..=b'f' => bytes[i * 2] - b'a' + 10,
            _ => return None,
        };
        let lo = match bytes[i * 2 + 1] {
            b'0'..=b'9' => bytes[i * 2 + 1] - b'0',
            b'a'..=b'f' => bytes[i * 2 + 1] - b'a' + 10,
            _ => return None,
        };
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

/// Strictly validates that an OSI peer endpoint URL targets ONLY a local loopback host
/// (`127.0.0.1`, `localhost`, or `[::1]`) with `ws:`, `wss:`, `http:`, or `https:`.
/// Rejects octal/decimal/shortened IPv4, IPv4-mapped IPv6, trailing dots, userinfo `@`,
/// `:0` ports, whitespace/control characters, and all external/LAN hosts.
pub fn is_loopback_osi_url(raw_url: &str) -> bool {
    if raw_url.is_empty() || raw_url.len() > 2048 {
        return false;
    }
    if raw_url
        .bytes()
        .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return false;
    }

    let Some(scheme_sep) = raw_url.find("://") else {
        return false;
    };
    let scheme = &raw_url[..scheme_sep];
    if !(scheme.eq_ignore_ascii_case("ws")
        || scheme.eq_ignore_ascii_case("wss")
        || scheme.eq_ignore_ascii_case("http")
        || scheme.eq_ignore_ascii_case("https"))
    {
        return false;
    }

    let after_scheme = &raw_url[scheme_sep + 3..];
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
        return false;
    }

    let (raw_host, raw_port) = if authority.starts_with('[') {
        let Some(close) = authority.find(']') else {
            return false;
        };
        let host = &authority[..=close];
        let rest = &authority[close + 1..];
        if rest.is_empty() {
            (host, None)
        } else if let Some(port) = rest.strip_prefix(':') {
            (host, Some(port))
        } else {
            return false;
        }
    } else if let Some(colon) = authority.find(':') {
        if authority[colon + 1..].contains(':') {
            return false;
        }
        (&authority[..colon], Some(&authority[colon + 1..]))
    } else {
        (authority, None)
    };

    if !(raw_host.eq_ignore_ascii_case("127.0.0.1")
        || raw_host.eq_ignore_ascii_case("localhost")
        || raw_host.eq_ignore_ascii_case("[::1]"))
    {
        return false;
    }

    if let Some(port_str) = raw_port {
        if port_str.is_empty()
            || port_str.len() > 5
            || !port_str.bytes().all(|b| b.is_ascii_digit())
        {
            return false;
        }
        let Ok(port_num) = port_str.parse::<u32>() else {
            return false;
        };
        if port_num < 1 || port_num > 65535 {
            return false;
        }
    }

    true
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OsiLiveV2Error {
    pub code: &'static str,
    pub message: String,
}

impl OsiLiveV2Error {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// RFC 8785 (JCS) canonical JSON serialization matching Pixelogy's `canonicalJson`.
pub fn canonical_json_rfc8785(value: &serde_json::Value) -> Result<String, OsiLiveV2Error> {
    let mut out = String::new();
    write_canonical_json(value, &mut out)?;
    Ok(out)
}

fn write_canonical_json(value: &serde_json::Value, out: &mut String) -> Result<(), OsiLiveV2Error> {
    match value {
        serde_json::Value::Null => out.push_str("null"),
        serde_json::Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                out.push_str(&u.to_string());
            } else if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    return Err(OsiLiveV2Error::new(
                        "OSI_INVALID_ENVELOPE",
                        "RFC 8785 canonical JSON forbids non-finite numbers",
                    ));
                }
                if f == 0.0 {
                    out.push('0');
                } else if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
                    out.push_str(&(f as i64).to_string());
                } else {
                    let s = serde_json::to_string(&f).map_err(|e| {
                        OsiLiveV2Error::new("OSI_INVALID_ENVELOPE", e.to_string())
                    })?;
                    out.push_str(&s);
                }
            } else {
                return Err(OsiLiveV2Error::new(
                    "OSI_INVALID_ENVELOPE",
                    "Unsupported JSON number in canonicalization",
                ));
            }
        }
        serde_json::Value::String(s) => {
            let escaped = serde_json::to_string(s)
                .map_err(|e| OsiLiveV2Error::new("OSI_INVALID_ENVELOPE", e.to_string()))?;
            out.push_str(&escaped);
        }
        serde_json::Value::Array(arr) => {
            out.push('[');
            for (i, item) in arr.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out)?;
            }
            out.push(']');
        }
        serde_json::Value::Object(map) => {
            out.push('{');
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                let escaped_key = serde_json::to_string(k)
                    .map_err(|e| OsiLiveV2Error::new("OSI_INVALID_ENVELOPE", e.to_string()))?;
                out.push_str(&escaped_key);
                out.push(':');
                write_canonical_json(&map[*k], out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Howard Hinnant's civil-from-days inverse: days since 1970-01-01.
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u32;
    let m = month;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Parses an RFC 3339 / ISO-8601 timestamp with timezone offset (`Z` or `±HH:MM`) into epoch ms.
fn parse_iso8601_utc_ms(s: &str) -> Option<i64> {
    let bytes = s.as_bytes();
    if bytes.len() < 20 || bytes[4] != b'-' || bytes[7] != b'-' || bytes[10] != b'T'
        || bytes[13] != b':' || bytes[16] != b':'
    {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let hour: u32 = s[11..13].parse().ok()?;
    let minute: u32 = s[14..16].parse().ok()?;
    let second: u32 = s[17..19].parse().ok()?;

    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }

    let mut pos = 19;
    let mut millis: i64 = 0;
    if pos < bytes.len() && bytes[pos] == b'.' {
        pos += 1;
        let frac_start = pos;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        let frac = &s[frac_start..pos];
        if frac.is_empty() {
            return None;
        }
        let mut scale = 100i64;
        for ch in frac.bytes().take(3) {
            millis += ((ch - b'0') as i64) * scale;
            scale /= 10;
        }
    }

    let tz_rest = &s[pos..];
    let offset_secs: i64 = if tz_rest == "Z" {
        0
    } else if tz_rest.len() == 6
        && (tz_rest.as_bytes()[0] == b'+' || tz_rest.as_bytes()[0] == b'-')
        && tz_rest.as_bytes()[3] == b':'
    {
        let sign = if tz_rest.as_bytes()[0] == b'+' { 1 } else { -1 };
        let tz_h: i64 = tz_rest[1..3].parse().ok()?;
        let tz_m: i64 = tz_rest[4..6].parse().ok()?;
        if !(0..=23).contains(&tz_h) || !(0..=59).contains(&tz_m) {
            return None;
        }
        sign * (tz_h * 3600 + tz_m * 60)
    } else {
        return None;
    };

    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + (hour as i64) * 3600 + (minute as i64) * 60 + (second as i64)
        - offset_secs;
    Some(secs * 1000 + millis)
}

fn current_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Bounded TTL replay-protection cache for `osi-live-v2` `(sourceApp, nonce)` pairs.
#[derive(Debug)]
pub struct OsiReplayCache {
    seen: HashMap<String, i64>,
    order: VecDeque<String>,
    max_age_ms: i64,
    max_entries: usize,
}

impl Default for OsiReplayCache {
    fn default() -> Self {
        Self::new(DEFAULT_OSI_MAX_AGE_MS, DEFAULT_OSI_REPLAY_CACHE_MAX)
    }
}

impl OsiReplayCache {
    pub fn new(max_age_ms: i64, max_entries: usize) -> Self {
        Self {
            seen: HashMap::new(),
            order: VecDeque::new(),
            max_age_ms,
            max_entries: max_entries.max(1),
        }
    }

    pub fn prune(&mut self, now_ms: i64) {
        self.seen.retain(|_, exp| *exp > now_ms);
        while let Some(front) = self.order.front() {
            if !self.seen.contains_key(front) {
                self.order.pop_front();
            } else {
                break;
            }
        }
    }

    pub fn record(
        &mut self,
        source_app: &str,
        nonce: &str,
        now_ms: i64,
    ) -> Result<(), OsiLiveV2Error> {
        self.prune(now_ms);
        let key = format!("{source_app}:{nonce}");
        if let Some(&exp) = self.seen.get(&key) {
            if exp > now_ms {
                return Err(OsiLiveV2Error::new(
                    "OSI_REPLAY_DETECTED",
                    format!("Replayed osi-live-v2 nonce detected for sourceApp=\"{source_app}\""),
                ));
            }
        }
        while self.seen.len() >= self.max_entries {
            if let Some(oldest) = self.order.pop_front() {
                self.seen.remove(&oldest);
            } else {
                break;
            }
        }
        self.seen.insert(key.clone(), now_ms + self.max_age_ms);
        self.order.push_back(key);
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct VerifiedOsiLiveV2Summary {
    pub envelope_id: String,
    pub source_app: String,
    pub target_app: String,
    pub message_type: String,
}

fn is_valid_osi_nonce(nonce: &str) -> bool {
    (16..=128).contains(&nonce.len())
        && nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Computes the canonical `osi-live-v2` HMAC-SHA256 hex digest over an unsigned envelope JSON object.
pub fn compute_osi_live_v2_hmac_hex(
    unsigned_envelope: &serde_json::Value,
    secret: &[u8],
) -> Result<String, OsiLiveV2Error> {
    if secret.len() < MIN_OSI_HMAC_SECRET_BYTES {
        return Err(OsiLiveV2Error::new(
            "OSI_WEAK_SECRET",
            format!(
                "OSI HMAC secret must be at least {MIN_OSI_HMAC_SECRET_BYTES} bytes"
            ),
        ));
    }
    let canonical = canonical_json_rfc8785(unsigned_envelope)?;
    let signing_input = format!("{OSI_LIVE_V2_PROTOCOL}\n{canonical}");
    Ok(bytes_to_hex_lower(&hmac_sha256(
        secret,
        signing_input.as_bytes(),
    )))
}

/// Verifies an inbound `osi-live-v2` signed envelope using constant-time HMAC-SHA256 comparison,
/// strict 6-app peer allowlist, reflection prevention, timestamp TTL/skew bounds, and replay cache.
pub fn verify_osi_live_v2_envelope(
    envelope: &serde_json::Value,
    secret: &[u8],
    replay_cache: Option<&mut OsiReplayCache>,
    now_ms: i64,
    max_age_ms: i64,
    max_future_skew_ms: i64,
) -> Result<VerifiedOsiLiveV2Summary, OsiLiveV2Error> {
    if secret.len() < MIN_OSI_HMAC_SECRET_BYTES {
        return Err(OsiLiveV2Error::new(
            "OSI_WEAK_SECRET",
            format!("OSI HMAC secret must be at least {MIN_OSI_HMAC_SECRET_BYTES} bytes"),
        ));
    }

    let Some(map) = envelope.as_object() else {
        return Err(OsiLiveV2Error::new(
            "OSI_INVALID_ENVELOPE",
            "osi-live-v2 envelope must be a JSON object",
        ));
    };

    if map.get("protocol").and_then(|v| v.as_str()) != Some(OSI_LIVE_V2_PROTOCOL) {
        return Err(OsiLiveV2Error::new(
            "OSI_INVALID_ENVELOPE",
            "Invalid or missing osi-live-v2 protocol field",
        ));
    }

    let envelope_id = map
        .get("envelopeId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .ok_or_else(|| {
            OsiLiveV2Error::new("OSI_INVALID_ENVELOPE", "Invalid or missing envelopeId")
        })?;

    let source_app = map
        .get("sourceApp")
        .and_then(|v| v.as_str())
        .ok_or_else(|| OsiLiveV2Error::new("OSI_APP_MISMATCH", "Missing sourceApp"))?;
    let target_app = map
        .get("targetApp")
        .and_then(|v| v.as_str())
        .ok_or_else(|| OsiLiveV2Error::new("OSI_APP_MISMATCH", "Missing targetApp"))?;

    if !OSI_LIVE_V2_APPS.contains(&source_app) {
        return Err(OsiLiveV2Error::new(
            "OSI_APP_MISMATCH",
            format!("Disallowed non-OSI sourceApp \"{source_app}\""),
        ));
    }
    if !OSI_LIVE_V2_APPS.contains(&target_app) {
        return Err(OsiLiveV2Error::new(
            "OSI_APP_MISMATCH",
            format!("Disallowed non-OSI targetApp \"{target_app}\""),
        ));
    }
    if source_app == target_app {
        return Err(OsiLiveV2Error::new(
            "OSI_APP_MISMATCH",
            "sourceApp and targetApp must differ to prevent reflection attacks",
        ));
    }

    let message_type = map
        .get("messageType")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| OsiLiveV2Error::new("OSI_INVALID_ENVELOPE", "Missing messageType"))?;

    let sent_at_iso = map
        .get("sentAtIso")
        .and_then(|v| v.as_str())
        .ok_or_else(|| OsiLiveV2Error::new("OSI_INVALID_ENVELOPE", "Missing sentAtIso"))?;
    let sent_at_ms = parse_iso8601_utc_ms(sent_at_iso).ok_or_else(|| {
        OsiLiveV2Error::new("OSI_INVALID_ENVELOPE", "Invalid sentAtIso timestamp")
    })?;

    let nonce = map
        .get("nonce")
        .and_then(|v| v.as_str())
        .filter(|s| is_valid_osi_nonce(s))
        .ok_or_else(|| OsiLiveV2Error::new("OSI_INVALID_ENVELOPE", "Invalid osi-live-v2 nonce"))?;

    if let Some(seq_val) = map.get("seq") {
        if seq_val.as_u64().is_none() {
            return Err(OsiLiveV2Error::new(
                "OSI_INVALID_ENVELOPE",
                "seq must be a non-negative integer",
            ));
        }
    }

    if map.get("hmacAlg").and_then(|v| v.as_str()) != Some("HMAC-SHA256") {
        return Err(OsiLiveV2Error::new(
            "OSI_INVALID_ENVELOPE",
            "Unsupported hmacAlg; expected HMAC-SHA256",
        ));
    }

    let provided_hex = map
        .get("hmacSha256")
        .and_then(|v| v.as_str())
        .ok_or_else(|| OsiLiveV2Error::new("OSI_INVALID_ENVELOPE", "Missing hmacSha256"))?;
    let provided_mac = hex_decode_32_lower(provided_hex).ok_or_else(|| {
        OsiLiveV2Error::new(
            "OSI_INVALID_ENVELOPE",
            "hmacSha256 must be 64 lowercase hex chars",
        )
    })?;

    let payload = map.get("payload").ok_or_else(|| {
        OsiLiveV2Error::new("OSI_INVALID_ENVELOPE", "Missing osi-live-v2 payload")
    })?;
    let payload_kind = payload
        .as_object()
        .and_then(|p| p.get("kind"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            OsiLiveV2Error::new("OSI_INVALID_ENVELOPE", "payload must be an object with string kind")
        })?;
    if payload_kind != message_type {
        return Err(OsiLiveV2Error::new(
            "OSI_INVALID_ENVELOPE",
            format!("messageType \"{message_type}\" does not match payload.kind \"{payload_kind}\""),
        ));
    }

    if now_ms - sent_at_ms > max_age_ms {
        return Err(OsiLiveV2Error::new(
            "OSI_EXPIRED_ENVELOPE",
            "osi-live-v2 envelope expired",
        ));
    }
    if sent_at_ms - now_ms > max_future_skew_ms {
        return Err(OsiLiveV2Error::new(
            "OSI_FUTURE_TIMESTAMP",
            "osi-live-v2 envelope timestamp exceeds future skew limit",
        ));
    }

    let mut unsigned_map = serde_json::Map::new();
    unsigned_map.insert("protocol".to_string(), serde_json::json!(OSI_LIVE_V2_PROTOCOL));
    unsigned_map.insert("envelopeId".to_string(), serde_json::json!(envelope_id));
    unsigned_map.insert("sourceApp".to_string(), serde_json::json!(source_app));
    unsigned_map.insert("targetApp".to_string(), serde_json::json!(target_app));
    unsigned_map.insert("messageType".to_string(), serde_json::json!(message_type));
    unsigned_map.insert("sentAtIso".to_string(), serde_json::json!(sent_at_iso));
    unsigned_map.insert("nonce".to_string(), serde_json::json!(nonce));
    if let Some(seq_val) = map.get("seq") {
        unsigned_map.insert("seq".to_string(), seq_val.clone());
    }
    unsigned_map.insert("payload".to_string(), payload.clone());

    let canonical = canonical_json_rfc8785(&serde_json::Value::Object(unsigned_map))?;
    let signing_input = format!("{OSI_LIVE_V2_PROTOCOL}\n{canonical}");
    let expected_mac = hmac_sha256(secret, signing_input.as_bytes());

    if !constant_time_eq(&expected_mac, &provided_mac) {
        return Err(OsiLiveV2Error::new(
            "OSI_INVALID_SIGNATURE",
            "HMAC-SHA256 verification failed for osi-live-v2 envelope",
        ));
    }

    // Record nonce strictly AFTER cryptographic authentication succeeds.
    if let Some(cache) = replay_cache {
        cache.record(source_app, nonce, now_ms)?;
    }

    Ok(VerifiedOsiLiveV2Summary {
        envelope_id: envelope_id.to_string(),
        source_app: source_app.to_string(),
        target_app: target_app.to_string(),
        message_type: message_type.to_string(),
    })
}

fn extract_query_token(
    uri: &tokio_tungstenite::tungstenite::http::Uri,
) -> Result<Option<&str>, ()> {
    let query = match uri.query() {
        Some(q) => q,
        None => return Ok(None),
    };
    let mut found: Option<&str> = None;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "token" {
                if v.is_empty() || found.is_some() {
                    return Err(());
                }
                found = Some(v);
            }
        }
    }
    Ok(found)
}

fn extract_subprotocol_auth(req: &Request) -> Result<(Option<&str>, bool), ()> {
    let mut token: Option<&str> = None;
    let mut has_v1 = false;
    for hdr in req.headers().get_all("sec-websocket-protocol") {
        let raw = hdr.to_str().map_err(|_| ())?;
        for part in raw.split(',') {
            let item = part.trim();
            if item == "flowcyto-v1" {
                has_v1 = true;
            } else if let Some(rest) = item.strip_prefix("flowcyto-token.") {
                if rest.is_empty() || token.is_some() {
                    return Err(());
                }
                token = Some(rest);
            }
        }
    }
    Ok((token, has_v1))
}

fn is_authorized_ws_request(req: &Request, expected_token: &str) -> bool {
    if expected_token.is_empty() {
        return false;
    }
    // P2-FC-1: Reject duplicate Authorization headers outright (never fall through to secondary headers/query)
    let mut auth_iter = req.headers().get_all("authorization").iter();
    let first_auth = auth_iter.next();
    if auth_iter.next().is_some() {
        return false;
    }
    if let Some(auth_val) = first_auth {
        let Ok(auth_str) = auth_val.to_str() else {
            return false;
        };
        let trimmed = auth_str.trim();
        if trimmed.len() <= 7 || !trimmed[..7].eq_ignore_ascii_case("bearer ") {
            return false;
        }
        let candidate = trimmed[7..].trim();
        return constant_time_eq(candidate.as_bytes(), expected_token.as_bytes());
    }
    let Ok((sub_tok, _)) = extract_subprotocol_auth(req) else {
        return false;
    };
    if let Some(candidate) = sub_tok {
        return constant_time_eq(candidate.as_bytes(), expected_token.as_bytes());
    }
    let Ok(q_tok) = extract_query_token(req.uri()) else {
        return false;
    };
    if let Some(candidate) = q_tok {
        return constant_time_eq(candidate.as_bytes(), expected_token.as_bytes());
    }
    false
}

/// Strict WebSocket `Host` header allowlist to prevent DNS rebinding attacks against the
/// localhost canvas bridge.
///
/// Allowed (case-insensitive):
/// - `127.0.0.1:<expected_port>`
/// - `localhost:<expected_port>`
/// - `[::1]:<expected_port>`
/// (and bare `127.0.0.1`, `localhost`, `[::1]` only when `expected_port == 80`).
pub fn is_allowed_host(host: Option<&str>, expected_port: u16) -> bool {
    let raw = match host {
        Some(v) => v,
        None => return false,
    };

    if raw.is_empty()
        || raw
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
        || raw.contains('/')
        || raw.contains('@')
        || raw.contains('?')
        || raw.contains('#')
    {
        return false;
    }

    let lower = raw.to_ascii_lowercase();
    let expected_v4 = format!("127.0.0.1:{expected_port}");
    let expected_lh = format!("localhost:{expected_port}");
    let expected_v6 = format!("[::1]:{expected_port}");

    if lower == expected_v4 || lower == expected_lh || lower == expected_v6 {
        return true;
    }

    if expected_port == 80 && matches!(lower.as_str(), "127.0.0.1" | "localhost" | "[::1]") {
        return true;
    }

    false
}

/// Strict WebSocket `Origin` header allowlist for the localhost `:47831` canvas bridge.
///
/// Allowed (P0-FC-3):
/// - `None` (no `Origin` header — non-browser CLI / MCP clients, still requires Bearer/query token)
/// - Packaged app origins: `tauri://localhost`, `http://tauri.localhost`, `https://tauri.localhost`, `capacitor://localhost`
/// - Exact FlowCyto local dev studio origins: `http://localhost:5173`, `http://127.0.0.1:5173`, `http://[::1]:5173`
///
/// Arbitrary localhost ports (e.g. `http://localhost:8080`, `http://localhost:3000`) and all
/// external/spoofed origins are strictly rejected.
pub fn is_allowed_origin_with_policy(origin: Option<&str>, allow_dev_origins: bool) -> bool {
    let raw = match origin {
        None => return true,
        Some(v) => v,
    };

    if raw.is_empty()
        || raw
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
        || raw.contains('@')
        || raw.contains('?')
        || raw.contains('#')
    {
        return false;
    }

    let lower = raw.to_ascii_lowercase();
    let is_packaged_origin = matches!(
        lower.as_str(),
        "tauri://localhost"
            | "http://tauri.localhost"
            | "https://tauri.localhost"
            | "capacitor://localhost"
    );
    if is_packaged_origin {
        return true;
    }
    if allow_dev_origins {
        return matches!(
            lower.as_str(),
            "http://localhost:5173" | "http://127.0.0.1:5173" | "http://[::1]:5173"
        );
    }
    false
}

pub fn is_allowed_origin(origin: Option<&str>) -> bool {
    is_allowed_origin_with_policy(origin, cfg!(debug_assertions))
}

pub fn allowed_origin_patterns() -> Vec<String> {
    #[allow(unused_mut)]
    let mut patterns = vec![
        "tauri://localhost".to_string(),
        "http://tauri.localhost".to_string(),
        "https://tauri.localhost".to_string(),
        "capacitor://localhost".to_string(),
    ];
    #[cfg(debug_assertions)]
    {
        patterns.push("http://localhost:5173".to_string());
        patterns.push("http://127.0.0.1:5173".to_string());
        patterns.push("http://[::1]:5173".to_string());
    }
    patterns
}

#[derive(Debug, Clone)]
struct BroadcastEnvelope {
    sender_id: Option<u64>,
    payload: String,
}

#[derive(Debug, Clone, Copy)]
struct WsTimeouts {
    handshake: Duration,
    write: Duration,
    read_idle: Duration,
}

impl Default for WsTimeouts {
    fn default() -> Self {
        Self {
            handshake: WS_HANDSHAKE_TIMEOUT,
            write: WS_WRITE_TIMEOUT,
            read_idle: WS_READ_IDLE_TIMEOUT,
        }
    }
}

struct ClientCounterGuard {
    counter: Arc<AtomicUsize>,
}

impl ClientCounterGuard {
    fn new(counter: Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::SeqCst);
        Self { counter }
    }
}

impl Drop for ClientCounterGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::SeqCst);
    }
}

pub struct WsBridgeHandle {
    addr: SocketAddr,
    token: Arc<String>,
    osi_hmac_secret: Option<Arc<String>>,
    running: Arc<AtomicBool>,
    connected_clients: Arc<AtomicUsize>,
    broadcast_tx: broadcast::Sender<BroadcastEnvelope>,
    shutdown_tx: watch::Sender<bool>,
    runtime_file: Option<PathBuf>,
}

impl WsBridgeHandle {
    /// Starts the localhost-only WebSocket bridge server bound strictly to `127.0.0.1:<port>`.
    /// Pass `port = 0` to bind an OS-assigned ephemeral port (useful in tests).
    pub async fn start(port: u16) -> Result<Self, std::io::Error> {
        let env_secret = std::env::var("FLOWCYTO_OSI_HMAC_SECRET")
            .ok()
            .filter(|s| s.len() >= MIN_OSI_HMAC_SECRET_BYTES);
        Self::start_inner_with_osi(port, MAX_WS_CLIENTS, WsTimeouts::default(), env_secret).await
    }

    /// Starts the localhost-only WebSocket bridge with an explicit HMAC-SHA256 shared secret
    /// for verifying live bidirectional `osi-live-v2` frames (e.g. Pixelogy <-> FlowCyto).
    pub async fn start_with_osi_secret(
        port: u16,
        osi_hmac_secret: String,
    ) -> Result<Self, std::io::Error> {
        if osi_hmac_secret.len() < MIN_OSI_HMAC_SECRET_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                format!(
                    "osi-live-v2 HMAC secret must be at least {MIN_OSI_HMAC_SECRET_BYTES} bytes"
                ),
            ));
        }
        Self::start_inner_with_osi(
            port,
            MAX_WS_CLIENTS,
            WsTimeouts::default(),
            Some(osi_hmac_secret),
        )
        .await
    }

    async fn start_inner(
        port: u16,
        max_clients: usize,
        timeouts: WsTimeouts,
    ) -> Result<Self, std::io::Error> {
        Self::start_inner_with_osi(port, max_clients, timeouts, None).await
    }

    async fn start_inner_with_osi(
        port: u16,
        max_clients: usize,
        timeouts: WsTimeouts,
        osi_hmac_secret: Option<String>,
    ) -> Result<Self, std::io::Error> {
        let bind_addr = format!("{DEFAULT_WS_HOST}:{port}");
        let listener = TcpListener::bind(&bind_addr).await?;
        let local_addr = listener.local_addr()?;
        if !local_addr.ip().is_loopback() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "Refusing non-loopback WS bridge listener address",
            ));
        }
        let bound_port = local_addr.port();

        let token = Arc::new(generate_ws_token());
        let osi_secret_arc = osi_hmac_secret.map(Arc::new);
        let replay_cache = Arc::new(Mutex::new(OsiReplayCache::default()));
        let running = Arc::new(AtomicBool::new(true));
        let connected_clients = Arc::new(AtomicUsize::new(0));
        let next_client_id = Arc::new(AtomicU64::new(1));
        let semaphore = Arc::new(Semaphore::new(max_clients));
        let reject_semaphore = Arc::new(Semaphore::new(MAX_WS_REJECT_TASKS));
        let (broadcast_tx, _) = broadcast::channel::<BroadcastEnvelope>(WS_BROADCAST_CAPACITY);
        let (shutdown_tx, mut shutdown_rx) = watch::channel::<bool>(false);

        let running_bg = Arc::clone(&running);
        let clients_bg = Arc::clone(&connected_clients);
        let next_id_bg = Arc::clone(&next_client_id);
        let token_bg = Arc::clone(&token);
        let osi_secret_bg = osi_secret_arc.clone();
        let replay_cache_bg = Arc::clone(&replay_cache);
        let tx_bg = broadcast_tx.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = wait_shutdown(&mut shutdown_rx) => {
                        break;
                    }
                    accepted = listener.accept() => {
                        let (mut stream, peer) = match accepted {
                            Ok(pair) => pair,
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(50)).await;
                                continue;
                            }
                        };
                        // Defense-in-depth loopback-only socket enforcement.
                        if !peer.ip().is_loopback() {
                            let _ = stream.shutdown().await;
                            continue;
                        }
                        let permit = match Arc::clone(&semaphore).try_acquire_owned() {
                            Ok(p) => p,
                            Err(_) => {
                                // Bound concurrent 503 rejection tasks so a connect flood cannot spawn unbounded tasks (P2-FC-1)
                                if let Ok(reject_permit) = Arc::clone(&reject_semaphore).try_acquire_owned() {
                                    tokio::spawn(async move {
                                        let _hold = reject_permit;
                                        let _ = tokio::time::timeout(
                                            Duration::from_millis(500),
                                            stream.write_all(
                                                b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                                            ),
                                        )
                                        .await;
                                        let _ = stream.shutdown().await;
                                    });
                                }
                                continue;
                            }
                        };
                        let client_id = next_id_bg.fetch_add(1, Ordering::SeqCst);
                        let clients = Arc::clone(&clients_bg);
                        let tx = tx_bg.clone();
                        let expected_token = Arc::clone(&token_bg);
                        let osi_secret = osi_secret_bg.clone();
                        let replay = Arc::clone(&replay_cache_bg);
                        let client_shutdown = shutdown_rx.clone();
                        tokio::spawn(async move {
                            handle_connection(
                                client_id,
                                bound_port,
                                expected_token,
                                osi_secret,
                                replay,
                                stream,
                                permit,
                                clients,
                                tx,
                                client_shutdown,
                                timeouts,
                            )
                            .await;
                        });
                    }
                }
            }
            running_bg.store(false, Ordering::SeqCst);
        });

        Ok(Self {
            addr: local_addr,
            token,
            osi_hmac_secret: osi_secret_arc,
            running,
            connected_clients,
            broadcast_tx,
            shutdown_tx,
            runtime_file: None,
        })
    }

    pub fn runtime_info(&self) -> WsBridgeRuntimeInfo {
        WsBridgeRuntimeInfo {
            version: 1,
            app: "flowcyto".to_string(),
            host: self.addr.ip().to_string(),
            port: self.addr.port(),
            ws_url: format!("ws://{}:{}", self.addr.ip(), self.addr.port()),
            token: self.token.as_str().to_string(),
            pid: std::process::id(),
        }
    }

    pub fn persist_runtime_in_dir(&mut self, flowcyto_dir: &Path) -> Result<PathBuf, std::io::Error> {
        let info = self.runtime_info();
        let written = write_ws_bridge_runtime_file(flowcyto_dir, &info)?;
        self.runtime_file = Some(written.clone());
        Ok(written)
    }

    pub fn persist_default_runtime(&mut self) -> Option<PathBuf> {
        let dir = resolve_default_flowcyto_dir()?;
        self.persist_runtime_in_dir(&dir).ok()
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn token(&self) -> &str {
        self.token.as_str()
    }

    pub fn osi_hmac_secret(&self) -> Option<&str> {
        self.osi_hmac_secret.as_deref().map(String::as_str)
    }

    pub fn broadcast(&self, payload: String) {
        if payload.len() > MAX_WS_PAYLOAD_BYTES {
            return;
        }
        let _ = self.broadcast_tx.send(BroadcastEnvelope {
            sender_id: None,
            payload,
        });
    }

    pub fn status(&self) -> WsBridgeStatus {
        WsBridgeStatus {
            running: self.running.load(Ordering::SeqCst),
            host: self.addr.ip().to_string(),
            port: self.addr.port(),
            url: format!("ws://{}:{}", self.addr.ip(), self.addr.port()),
            connected_clients: self.connected_clients.load(Ordering::SeqCst),
            allowed_origins: allowed_origin_patterns(),
            token: Some(self.token.as_str().to_string()),
            last_error: None,
        }
    }

    pub fn shutdown(&mut self) {
        let _ = self.shutdown_tx.send(true);
        self.running.store(false, Ordering::SeqCst);
        if let Some(runtime_path) = self.runtime_file.take() {
            remove_owned_ws_bridge_runtime_file(&runtime_path, self.addr.port(), std::process::id());
        }
    }
}

impl Drop for WsBridgeHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

async fn wait_shutdown(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_connection(
    client_id: u64,
    expected_port: u16,
    expected_token: Arc<String>,
    osi_hmac_secret: Option<Arc<String>>,
    osi_replay_cache: Arc<Mutex<OsiReplayCache>>,
    stream: tokio::net::TcpStream,
    _permit: OwnedSemaphorePermit,
    connected_clients: Arc<AtomicUsize>,
    broadcast_tx: broadcast::Sender<BroadcastEnvelope>,
    mut shutdown_rx: watch::Receiver<bool>,
    timeouts: WsTimeouts,
) {
    let mut ws_config = WebSocketConfig::default();
    ws_config.max_message_size = Some(MAX_WS_PAYLOAD_BYTES);
    ws_config.max_frame_size = Some(MAX_WS_PAYLOAD_BYTES);

    let handshake_fut = accept_hdr_async_with_config(
        stream,
        move |req: &Request, mut response: Response| -> Result<Response, ErrorResponse> {
            // 1. Validate Host header (exactly one loopback host matching expected_port).
            let mut host_iter = req.headers().get_all("host").iter();
            let first_host = host_iter.next();
            if host_iter.next().is_some() {
                let resp = Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .body(Some("Forbidden Host".to_string()))
                    .unwrap();
                return Err(resp);
            }
            let host_hdr = match first_host {
                None => None,
                Some(val) => match val.to_str() {
                    Ok(s) => Some(s),
                    Err(_) => {
                        let resp = Response::builder()
                            .status(StatusCode::FORBIDDEN)
                            .body(Some("Forbidden Host".to_string()))
                            .unwrap();
                        return Err(resp);
                    }
                },
            };
            if !is_allowed_host(host_hdr, expected_port) {
                let resp = Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .body(Some("Forbidden Host".to_string()))
                    .unwrap();
                return Err(resp);
            }

            // 2. Validate Origin header (at most one allowlisted origin).
            let mut origin_iter = req.headers().get_all("origin").iter();
            let first_origin = origin_iter.next();
            if origin_iter.next().is_some() {
                let resp = Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .body(Some("Forbidden Origin".to_string()))
                    .unwrap();
                return Err(resp);
            }

            let origin_hdr = match first_origin {
                None => None,
                Some(val) => match val.to_str() {
                    Ok(s) => Some(s),
                    Err(_) => {
                        let resp = Response::builder()
                            .status(StatusCode::FORBIDDEN)
                            .body(Some("Forbidden Origin".to_string()))
                            .unwrap();
                        return Err(resp);
                    }
                },
            };

            if !is_allowed_origin(origin_hdr) {
                let resp = Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .body(Some("Forbidden Origin".to_string()))
                    .unwrap();
                return Err(resp);
            }

            // 3. Validate mandatory per-launch Bearer, Sec-WebSocket-Protocol, or ?token= shared secret.
            if !is_authorized_ws_request(req, expected_token.as_str()) {
                let resp = Response::builder()
                    .status(StatusCode::UNAUTHORIZED)
                    .body(Some("Unauthorized: missing or invalid WS bridge token".to_string()))
                    .unwrap();
                return Err(resp);
            }

            let Ok((_, has_v1)) = extract_subprotocol_auth(req) else {
                let resp = Response::builder()
                    .status(StatusCode::UNAUTHORIZED)
                    .body(Some("Unauthorized: malformed Sec-WebSocket-Protocol token".to_string()))
                    .unwrap();
                return Err(resp);
            };
            if has_v1 {
                response.headers_mut().insert(
                    "Sec-WebSocket-Protocol",
                    tokio_tungstenite::tungstenite::http::HeaderValue::from_static("flowcyto-v1"),
                );
            }

            Ok(response)
        },
        Some(ws_config),
    );

    let ws_stream = tokio::select! {
        _ = wait_shutdown(&mut shutdown_rx) => return,
        res = tokio::time::timeout(timeouts.handshake, handshake_fut) => {
            match res {
                Ok(Ok(s)) => s,
                Ok(Err(_)) | Err(_) => return,
            }
        }
    };

    let _counter_guard = ClientCounterGuard::new(connected_clients);
    let (mut ws_sink, mut ws_source) = ws_stream.split();
    let mut rx = broadcast_tx.subscribe();
    let mut awaiting_pong = false;
    // Hoist persistent read-idle timer outside tokio::select! so outbound rx.recv() broadcasts
    // NEVER reset or starve dead-peer keepalive detection & eviction (P1-FC-3).
    let read_idle = tokio::time::sleep(timeouts.read_idle);
    tokio::pin!(read_idle);

    loop {
        tokio::select! {
            _ = wait_shutdown(&mut shutdown_rx) => {
                let _ = tokio::time::timeout(
                    Duration::from_millis(500),
                    ws_sink.send(Message::Close(None)),
                )
                .await;
                break;
            }
            () = &mut read_idle => {
                if awaiting_pong {
                    // Peer failed to answer keepalive ping within timeout window.
                    break;
                }
                awaiting_pong = true;
                let ping_res = tokio::time::timeout(
                    timeouts.write,
                    ws_sink.send(Message::Ping(Vec::new().into())),
                )
                .await;
                if !matches!(ping_res, Ok(Ok(()))) {
                    break;
                }
                read_idle.as_mut().reset(tokio::time::Instant::now() + timeouts.read_idle);
            }
            incoming = ws_source.next() => {
                read_idle.as_mut().reset(tokio::time::Instant::now() + timeouts.read_idle);
                match incoming {
                    Some(Ok(Message::Text(txt))) => {
                        awaiting_pong = false;
                        if txt.len() <= MAX_WS_PAYLOAD_BYTES {
                            let raw = txt.to_string();
                            match serde_json::from_str::<serde_json::Value>(&raw) {
                                Ok(parsed_val @ serde_json::Value::Object(_)) => {
                                    let map = parsed_val.as_object().unwrap();
                                    let is_bare_osi_live = map
                                        .get("protocol")
                                        .and_then(|v| v.as_str())
                                        == Some(OSI_LIVE_V2_PROTOCOL);
                                    let is_wrapped_osi_live = map
                                        .get("type")
                                        .and_then(|v| v.as_str())
                                        == Some(OSI_LIVE_V2_PROTOCOL);

                                    if is_bare_osi_live || is_wrapped_osi_live {
                                        let candidate = if is_bare_osi_live {
                                            &parsed_val
                                        } else {
                                            map.get("payload").unwrap_or(&serde_json::Value::Null)
                                        };
                                        let verification_res = match osi_hmac_secret.as_deref() {
                                            Some(secret_str) => {
                                                let mut cache_guard = osi_replay_cache
                                                    .lock()
                                                    .unwrap_or_else(|e| e.into_inner());
                                                verify_osi_live_v2_envelope(
                                                    candidate,
                                                    secret_str.as_bytes(),
                                                    Some(&mut cache_guard),
                                                    current_epoch_ms(),
                                                    DEFAULT_OSI_MAX_AGE_MS,
                                                    DEFAULT_OSI_MAX_FUTURE_SKEW_MS,
                                                )
                                            }
                                            None => Err(OsiLiveV2Error::new(
                                                "OSI_INVALID_SIGNATURE",
                                                "osi-live-v2 HMAC secret is not configured on desktop bridge",
                                            )),
                                        };

                                        let reply_json = match verification_res {
                                            Ok(summary) => {
                                                let _ = broadcast_tx.send(BroadcastEnvelope {
                                                    sender_id: Some(client_id),
                                                    payload: raw,
                                                });
                                                serde_json::json!({
                                                    "type": "ack",
                                                    "event": OSI_LIVE_V2_PROTOCOL,
                                                    "status": "ok",
                                                    "id": summary.envelope_id,
                                                    "payload": {
                                                        "accepted": true,
                                                        "protocol": OSI_LIVE_V2_PROTOCOL,
                                                        "messageType": summary.message_type,
                                                        "sourceApp": summary.source_app,
                                                        "targetApp": summary.target_app
                                                    }
                                                })
                                            }
                                            Err(err) => serde_json::json!({
                                                "type": "error",
                                                "status": "error",
                                                "code": err.code,
                                                "payload": {
                                                    "code": err.code,
                                                    "message": err.message
                                                }
                                            }),
                                        };
                                        let send_res = tokio::time::timeout(
                                            timeouts.write,
                                            ws_sink.send(Message::Text(reply_json.to_string().into())),
                                        )
                                        .await;
                                        if !matches!(send_res, Ok(Ok(()))) {
                                            break;
                                        }
                                        continue;
                                    }

                                    let event_type = map
                                        .get("type")
                                        .and_then(|v| v.as_str())
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty());

                                    if let Some(event_type) = event_type {
                                        let msg_id = map.get("id").and_then(|v| v.as_str());

                                        if event_type != "ping" {
                                            let _ = broadcast_tx.send(BroadcastEnvelope {
                                                sender_id: Some(client_id),
                                                payload: raw,
                                            });
                                        }

                                        let mut ack = serde_json::json!({
                                            "type": "ack",
                                            "event": event_type,
                                            "status": "ok"
                                        });
                                        if let Some(id_val) = msg_id {
                                            ack["id"] = serde_json::Value::String(id_val.to_string());
                                        }
                                        let send_res = tokio::time::timeout(
                                            timeouts.write,
                                            ws_sink.send(Message::Text(ack.to_string().into())),
                                        )
                                        .await;
                                        if !matches!(send_res, Ok(Ok(()))) {
                                            break;
                                        }
                                    } else {
                                        let err_msg = serde_json::json!({
                                            "type": "error",
                                            "status": "error",
                                            "payload": { "message": "Bridge message must be a JSON object with a non-empty string 'type'" }
                                        });
                                        let send_res = tokio::time::timeout(
                                            timeouts.write,
                                            ws_sink.send(Message::Text(err_msg.to_string().into())),
                                        )
                                        .await;
                                        if !matches!(send_res, Ok(Ok(()))) {
                                            break;
                                        }
                                    }
                                }
                                Ok(_) | Err(_) => {
                                    let err_msg = serde_json::json!({
                                        "type": "error",
                                        "status": "error",
                                    "payload": { "message": "Invalid JSON bridge message: expected JSON object" }
                                    });
                                    let send_res = tokio::time::timeout(
                                        timeouts.write,
                                        ws_sink.send(Message::Text(err_msg.to_string().into())),
                                    )
                                    .await;
                                    if !matches!(send_res, Ok(Ok(()))) {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Binary(_))) => {
                        // Reject binary WebSocket frames explicitly with RFC 6455 1003 Unsupported Data (P2-FC-1)
                        let _ = tokio::time::timeout(
                            timeouts.write,
                            ws_sink.send(Message::Close(Some(CloseFrame {
                                code: CloseCode::Unsupported,
                                reason: "Binary frames are not supported".into(),
                            }))),
                        )
                        .await;
                        break;
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        awaiting_pong = false;
                        let send_res = tokio::time::timeout(
                            timeouts.write,
                            ws_sink.send(Message::Pong(payload)),
                        )
                        .await;
                        if !matches!(send_res, Ok(Ok(()))) {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {
                        awaiting_pong = false;
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {
                        awaiting_pong = false;
                    }
                }
            }
            outbound = rx.recv() => {
                match outbound {
                    Ok(env) => {
                        // Exclude sender so clients never receive their own broadcasts echoed back.
                        if env.sender_id == Some(client_id) {
                            continue;
                        }
                        let send_res = tokio::time::timeout(
                            timeouts.write,
                            ws_sink.send(Message::Text(env.payload.into())),
                        )
                        .await;
                        if !matches!(send_res, Ok(Ok(()))) {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpStream;
    use tokio_tungstenite::connect_async;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::http::HeaderValue;

    #[test]
    fn allows_valid_localhost_tauri_and_missing_origins() {
        assert!(is_allowed_origin(None));
        assert!(is_allowed_origin(Some("http://localhost:5173")));
        assert!(is_allowed_origin(Some("http://127.0.0.1:5173")));
        assert!(is_allowed_origin(Some("http://[::1]:5173")));
        assert!(is_allowed_origin(Some("tauri://localhost")));
        assert!(is_allowed_origin(Some("http://tauri.localhost")));
        assert!(is_allowed_origin(Some("https://tauri.localhost")));
        assert!(is_allowed_origin(Some("capacitor://localhost")));
        assert!(is_allowed_origin(Some("HTTP://TAURI.LOCALHOST")));

        // P0-FC-3: Arbitrary localhost ports must be rejected
        assert!(!is_allowed_origin(Some("http://localhost")));
        assert!(!is_allowed_origin(Some("http://localhost:3000")));
        assert!(!is_allowed_origin(Some("http://localhost:8080")));
        assert!(!is_allowed_origin(Some("http://127.0.0.1:47831")));
    }

    #[test]
    fn rejects_spoofed_malicious_and_malformed_origins() {
        let rejected = [
            "",
            "null",
            "   ",
            "http://localhost.evil.com",
            "http://localhost.evil.com:5173",
            "http://127.0.0.1.evil.com:5173",
            "http://evil.localhost:5173",
            "https://evil.example",
            "https://evil.com",
            "https://localhost:5173",
            "http://tauri.localhost.evil.com",
            "tauri://localhost.evil.com",
            "https://tauri.localhost.evil.com",
            "http://localhost@evil.com",
            "http://localhost:5173/extra",
            "http://localhost:0",
            "http://localhost:99999",
            "http://localhost:abc",
            "http://0.0.0.0:5173",
            "ws://localhost:47831",
            "file://",
            "http://localhost:5173\r\nX-Injected: 1",
        ];

        for origin in rejected {
            assert!(
                !is_allowed_origin(Some(origin)),
                "Origin '{origin}' MUST be rejected"
            );
        }
    }

    #[test]
    fn validates_loopback_host_header_and_blocks_dns_rebinding() {
        assert!(is_allowed_host(Some("127.0.0.1:47831"), 47831));
        assert!(is_allowed_host(Some("localhost:47831"), 47831));
        assert!(is_allowed_host(Some("LOCALHOST:47831"), 47831));
        assert!(is_allowed_host(Some("[::1]:47831"), 47831));
        assert!(is_allowed_host(Some("localhost"), 80));

        let rejected = [
            None,
            Some(""),
            Some("evil.com:47831"),
            Some("localhost.evil.com:47831"),
            Some("127.0.0.1:9999"),
            Some("localhost"),
            Some("0.0.0.0:47831"),
            Some("127.0.0.1:47831/path"),
            Some("user@localhost:47831"),
            Some("localhost:47831\r\nX-Test: 1"),
        ];
        for host in rejected {
            assert!(
                !is_allowed_host(host, 47831),
                "Host '{host:?}' MUST be rejected"
            );
        }
    }

    #[tokio::test]
    async fn live_ws_bridge_rejects_spoofed_origin_and_host_and_broadcasts_valid_clients() {
        let mut bridge = WsBridgeHandle::start(0).await.unwrap();
        let url = bridge.status().url;
        let tok = bridge.token().to_string();
        let authed_url = format!("{url}/?token={tok}");

        // 0. Unauthenticated connection (missing or wrong token) must be rejected with 401.
        assert!(
            connect_async(url.as_str()).await.is_err(),
            "unauthenticated WS upgrade must be rejected"
        );
        assert!(
            connect_async(format!("{url}/?token=wrong-token").as_str())
                .await
                .is_err(),
            "wrong WS token must be rejected"
        );

        // 1. Spoofed origin must be rejected with HTTP 403 even with valid token.
        let mut evil_req = authed_url.as_str().into_client_request().unwrap();
        evil_req.headers_mut().insert(
            "Origin",
            HeaderValue::from_static("http://localhost.evil.com"),
        );
        assert!(
            connect_async(evil_req).await.is_err(),
            "spoofed origin handshake must fail"
        );

        let mut evil_https_req = authed_url.as_str().into_client_request().unwrap();
        evil_https_req
            .headers_mut()
            .insert("Origin", HeaderValue::from_static("https://evil.com"));
        assert!(connect_async(evil_https_req).await.is_err());

        // 1b. DNS-rebinding Host header must be rejected with HTTP 403.
        let mut rebind_req = authed_url.as_str().into_client_request().unwrap();
        rebind_req.headers_mut().insert(
            "Host",
            HeaderValue::from_str(&format!("evil.example:{}", bridge.addr().port())).unwrap(),
        );
        assert!(
            connect_async(rebind_req).await.is_err(),
            "DNS-rebinding Host header must be rejected"
        );

        // 1c. Windows Tauri v2 http://tauri.localhost origin with valid query token must be accepted.
        let mut win_tauri_req = authed_url.as_str().into_client_request().unwrap();
        win_tauri_req.headers_mut().insert(
            "Origin",
            HeaderValue::from_static("http://tauri.localhost"),
        );
        let (mut win_ws, _) = connect_async(win_tauri_req).await.unwrap();
        let _ = win_ws.close(None).await;

        // 2. Valid localhost browser origin (query token) and CLI (Bearer token, no Origin) connect and exchange events.
        let mut browser_req = authed_url.as_str().into_client_request().unwrap();
        browser_req
            .headers_mut()
            .insert("Origin", HeaderValue::from_static("http://localhost:5173"));
        let (mut browser_ws, _) = connect_async(browser_req).await.unwrap();

        let mut cli_req = url.as_str().into_client_request().unwrap();
        cli_req.headers_mut().insert(
            "Authorization",
            HeaderValue::from_str(&format!("Bearer {tok}")).unwrap(),
        );
        let (mut cli_ws, _) = connect_async(cli_req).await.unwrap();

        let payload = r#"{"type":"gate:propose","gateId":"cd3_pos"}"#;
        cli_ws
            .send(Message::Text(payload.into()))
            .await
            .unwrap();

        let received = tokio::time::timeout(
            Duration::from_secs(2),
            browser_ws.next(),
        )
        .await
        .expect("timed out waiting for broadcast")
        .expect("stream closed")
        .expect("ws error");

        assert_eq!(received.into_text().unwrap().as_str(), payload);

        // 3. Sender receives structured `ack` and NEVER receives its own broadcast echoed back.
        let ack_msg = tokio::time::timeout(Duration::from_secs(2), cli_ws.next())
            .await
            .expect("timed out waiting for ack")
            .expect("cli stream closed")
            .expect("cli ws error");
        let ack_json: serde_json::Value =
            serde_json::from_str(ack_msg.into_text().unwrap().as_str()).unwrap();
        assert_eq!(ack_json["type"], "ack");
        assert_eq!(ack_json["event"], "gate:propose");
        assert_eq!(ack_json["status"], "ok");

        // Ensure no echo arrives on sender after the ack.
        let echo_check = tokio::time::timeout(Duration::from_millis(150), cli_ws.next()).await;
        assert!(
            echo_check.is_err(),
            "sender must NOT receive its own broadcast echoed back"
        );

        // 3b. Non-object JSON or missing 'type' returns error and is NOT broadcast to peers.
        for bad_msg in [r#""primitive""#, r#"123"#, r#"{}"#, r#"{"type":""}"#] {
            cli_ws.send(Message::Text(bad_msg.into())).await.unwrap();
            let err_reply = tokio::time::timeout(Duration::from_secs(2), cli_ws.next())
                .await
                .expect("timed out waiting for error reply")
                .expect("cli stream closed")
                .expect("cli ws error");
            let err_json: serde_json::Value =
                serde_json::from_str(err_reply.into_text().unwrap().as_str()).unwrap();
            assert_eq!(err_json["type"], "error");
            assert_eq!(err_json["status"], "error");
        }
        let peer_check = tokio::time::timeout(Duration::from_millis(120), browser_ws.next()).await;
        assert!(
            peer_check.is_err(),
            "invalid non-object or untyped JSON messages must NOT be broadcast to peers"
        );

        // 4. Clean shutdown cancels active client tasks immediately.
        bridge.shutdown();
        let closed = tokio::time::timeout(Duration::from_secs(2), browser_ws.next())
            .await
            .expect("active client must receive close/disconnect on shutdown");
        assert!(
            matches!(closed, None | Some(Ok(Message::Close(_))) | Some(Err(_))),
            "expected close on shutdown, got {closed:?}"
        );
    }

    #[tokio::test]
    async fn enforces_max_clients_cap_and_handshake_timeout() {
        let timeouts = WsTimeouts {
            handshake: Duration::from_millis(200),
            write: Duration::from_secs(2),
            read_idle: Duration::from_secs(30),
        };
        let mut bridge = WsBridgeHandle::start_inner(0, 2, timeouts).await.unwrap();
        let addr = bridge.addr();
        let authed_url = format!("{}/?token={}", bridge.status().url, bridge.token());

        // Open max_clients (2) valid authenticated WebSocket connections.
        let (mut c1, _) = connect_async(authed_url.as_str()).await.unwrap();
        let (mut c2, _) = connect_async(authed_url.as_str()).await.unwrap();

        // 3rd connection must be rejected due to cap.
        assert!(
            connect_async(authed_url.as_str()).await.is_err(),
            "connection exceeding max_clients cap must be rejected"
        );

        // Close one connection, then open a stalled TCP socket (never completes WS handshake).
        let _ = c1.close(None).await;
        drop(c1);
        tokio::time::sleep(Duration::from_millis(80)).await;

        let _stalled = TcpStream::connect(addr).await.unwrap();
        // Wait past handshake timeout (200ms) so the stalled socket is evicted and permit freed.
        tokio::time::sleep(Duration::from_millis(350)).await;

        // A valid client can now connect again.
        let (mut c3, _) = connect_async(authed_url.as_str()).await.unwrap();
        assert_eq!(bridge.status().connected_clients, 2);

        bridge.shutdown();
        let _ = tokio::time::timeout(Duration::from_secs(2), c2.next()).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), c3.next()).await;
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(bridge.status().connected_clients, 0);
    }

    #[tokio::test]
    async fn subprotocol_token_handshake_succeeds_without_url_query_leakage() {
        let t1 = generate_ws_token();
        let t2 = generate_ws_token();
        assert_eq!(t1.len(), 64);
        assert_ne!(t1, t2);

        let mut bridge = WsBridgeHandle::start(0).await.unwrap();
        let url = bridge.status().url;
        let tok = bridge.token().to_string();

        // Wrong subprotocol token must be rejected with 401
        let mut bad_req = url.as_str().into_client_request().unwrap();
        bad_req.headers_mut().insert(
            "Origin",
            HeaderValue::from_static("http://localhost:5173"),
        );
        bad_req.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            HeaderValue::from_static("flowcyto-v1, flowcyto-token.wrong"),
        );
        assert!(connect_async(bad_req).await.is_err());

        // Valid subprotocol token (no ?token= in URL, no Authorization header) connects and echoes ONLY flowcyto-v1
        let mut ok_req = url.as_str().into_client_request().unwrap();
        ok_req.headers_mut().insert(
            "Origin",
            HeaderValue::from_static("http://localhost:5173"),
        );
        ok_req.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            HeaderValue::from_str(&format!("flowcyto-v1, flowcyto-token.{tok}")).unwrap(),
        );
        let (mut ws, resp) = connect_async(ok_req).await.unwrap();
        let echoed = resp
            .headers()
            .get("sec-websocket-protocol")
            .unwrap()
            .to_str()
            .unwrap();
        assert_eq!(echoed, "flowcyto-v1");
        assert!(!echoed.contains(&tok));

        let _ = ws.close(None).await;
        bridge.shutdown();
    }

    #[test]
    fn release_origin_policy_disables_vite_dev_ports_and_runtime_file_enforces_0600_nonsymlink() {
        // P2-FC-1: Release policy (allow_dev_origins = false) must block :5173 while keeping Tauri origins
        assert!(is_allowed_origin_with_policy(None, false));
        assert!(is_allowed_origin_with_policy(Some("tauri://localhost"), false));
        assert!(is_allowed_origin_with_policy(Some("http://tauri.localhost"), false));
        assert!(is_allowed_origin_with_policy(Some("https://tauri.localhost"), false));
        assert!(!is_allowed_origin_with_policy(Some("http://localhost:5173"), false));
        assert!(!is_allowed_origin_with_policy(Some("http://127.0.0.1:5173"), false));
        assert!(!is_allowed_origin_with_policy(Some("http://[::1]:5173"), false));

        // Debug policy explicitly allows exact :5173 dev studio origins
        assert!(is_allowed_origin_with_policy(Some("http://localhost:5173"), true));

        // P1-FC-3: 0600 owner-only runtime persistence & symlink refusal
        let tmp = tempfile::tempdir().unwrap();
        let fc_dir = tmp.path().join(".flowcyto");
        let info = WsBridgeRuntimeInfo {
            version: 1,
            app: "flowcyto".to_string(),
            host: "127.0.0.1".to_string(),
            port: 47831,
            ws_url: "ws://127.0.0.1:47831".to_string(),
            token: "a".repeat(64),
            pid: std::process::id(),
        };
        let written = write_ws_bridge_runtime_file(&fc_dir, &info).unwrap();
        assert!(written.is_file());

        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let dir_mode = fs::symlink_metadata(&fc_dir).unwrap().permissions().mode() & 0o777;
            let file_mode = fs::symlink_metadata(&written).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);

            let sym_dir = tmp.path().join("sym_flowcyto");
            symlink(&fc_dir, &sym_dir).unwrap();
            assert!(
                write_ws_bridge_runtime_file(&sym_dir, &info).is_err(),
                "symlinked runtime parent directory must be refused"
            );
        }
    }

    #[tokio::test]
    async fn persistent_read_idle_evicts_dead_peer_under_continuous_broadcasts_and_rejects_dup_auth_and_binary() {
        let timeouts = WsTimeouts {
            handshake: Duration::from_secs(2),
            write: Duration::from_secs(2),
            read_idle: Duration::from_millis(120),
        };
        let mut bridge = WsBridgeHandle::start_inner(0, 4, timeouts).await.unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let runtime_dir = tmp.path().join(".flowcyto");
        let runtime_file = bridge.persist_runtime_in_dir(&runtime_dir).unwrap();
        assert!(runtime_file.is_file());

        let url = bridge.status().url;
        let tok = bridge.token().to_string();

        // 1. Duplicate Authorization headers MUST be rejected with 401 (even if query token is valid!)
        let authed_url = format!("{url}/?token={tok}");
        let mut dup_auth_req = authed_url.as_str().into_client_request().unwrap();
        dup_auth_req.headers_mut().append(
            "Authorization",
            HeaderValue::from_static("Bearer wrong-token"),
        );
        dup_auth_req.headers_mut().append(
            "Authorization",
            HeaderValue::from_str(&format!("Bearer {tok}")).unwrap(),
        );
        assert!(
            connect_async(dup_auth_req).await.is_err(),
            "duplicate Authorization headers must be rejected"
        );

        // 2. Binary frames MUST be rejected with CloseCode::Unsupported (1003)
        let (mut bin_ws, _) = connect_async(authed_url.as_str()).await.unwrap();
        bin_ws
            .send(Message::Binary(vec![0xde, 0xad, 0xbe, 0xef].into()))
            .await
            .unwrap();
        let close_reply = tokio::time::timeout(Duration::from_secs(2), bin_ws.next())
            .await
            .expect("timed out waiting for 1003 close on binary frame");
        match close_reply {
            Some(Ok(Message::Close(Some(frame)))) => {
                assert_eq!(frame.code, CloseCode::Unsupported);
            }
            other => panic!("expected Close(1003 Unsupported), got {other:?}"),
        }

        // 3. Persistent read_idle timer evicts an unresponsive peer (that never reads/pongs)
        //    EVEN WHILE broadcasts fire continuously every 20ms (faster than 120ms read_idle)!
        let (stalled_ws, _) = connect_async(authed_url.as_str()).await.unwrap();
        // Hold stalled_ws without polling .next() so tungstenite never answers Ping with Pong
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(bridge.status().connected_clients, 1);

        for i in 0..25 {
            bridge.broadcast(format!(r#"{{"type":"agent_activity","seq":{i}}}"#));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            bridge.status().connected_clients,
            0,
            "dead peer ignoring Ping must be evicted despite continuous outbound broadcasts"
        );
        drop(stalled_ws);

        // 4. Shutdown cleans up owned ws-bridge.json
        bridge.shutdown();
        assert!(!runtime_file.exists());
    }

    #[test]
    fn pure_rust_sha256_and_hmac_sha256_match_rfc_vectors() {
        // NIST FIPS 180-4 SHA-256 vectors
        assert_eq!(
            bytes_to_hex_lower(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            bytes_to_hex_lower(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );

        // RFC 4231 Test Case 2: key = "Jefe", data = "what do ya want for nothing?"
        assert_eq!(
            bytes_to_hex_lower(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );

        // RFC 4231 Test Case 6: key > 64 bytes (131 bytes of 0xaa)
        let long_key = [0xaa_u8; 131];
        assert_eq!(
            bytes_to_hex_lower(&hmac_sha256(&long_key, b"Test Using Larger Than Block-Size Key - Hash Key First")),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn enforces_strict_loopback_only_osi_urls() {
        for valid in [
            "ws://127.0.0.1:47831",
            "ws://127.0.0.1:47851/osi-live-v2",
            "wss://localhost:47851",
            "http://[::1]:47831/health",
            "https://127.0.0.1:47851",
        ] {
            assert!(is_loopback_osi_url(valid), "Expected valid loopback URL: {valid}");
        }

        for invalid in [
            "",
            "ws://0.0.0.0:47851",
            "ws://192.168.1.25:47851",
            "ws://evil.example:47851",
            "ws://localhost.evil.com:47851",
            "ws://0177.0.0.1:47851",
            "ws://2130706433:47851",
            "ws://127.1:47851",
            "ws://localhost.:47851",
            "ws://[::ffff:127.0.0.1]:47851",
            "ws://user@127.0.0.1:47851",
            "ws://127.0.0.1:0",
            "ws://127.0.0.1:70000",
            "ftp://127.0.0.1:47851",
            "ws://127.0.0.1:47851\r\nX-Inject: 1",
        ] {
            assert!(!is_loopback_osi_url(invalid), "Expected non-loopback URL rejection: {invalid}");
        }
    }

    fn build_signed_test_envelope(
        secret: &[u8],
        source_app: &str,
        target_app: &str,
        nonce: &str,
        sent_at_iso: &str,
    ) -> serde_json::Value {
        let unsigned = serde_json::json!({
            "protocol": OSI_LIVE_V2_PROTOCOL,
            "envelopeId": "osi_rust_test_1",
            "sourceApp": source_app,
            "targetApp": target_app,
            "messageType": "flowcyto.push_cells.v2",
            "sentAtIso": sent_at_iso,
            "nonce": nonce,
            "payload": {
                "kind": "flowcyto.push_cells.v2",
                "studyId": "study-1",
                "imageId": "wsi-01",
                "imageSha256": "a".repeat(64),
                "pixelSizeUm": 0.325,
                "imageWidthPx": 512,
                "imageHeightPx": 512,
                "channelNames": ["CD3", "CD8"],
                "featureNames": ["CD3_mean", "CD8_mean"],
                "cellIds": [101, 102],
                "centroidsPx": [[10, 20], [30, 40]],
                "matrix": [[5000, 1200], [4800, 6400]],
                "chunkIndex": 0,
                "totalChunks": 1
            }
        });
        let mac = compute_osi_live_v2_hmac_hex(&unsigned, secret).unwrap();
        let mut signed = unsigned;
        signed["hmacAlg"] = serde_json::json!("HMAC-SHA256");
        signed["hmacSha256"] = serde_json::json!(mac);
        signed
    }

    #[test]
    fn verifies_osi_live_v2_hmac_and_rejects_tamper_replay_and_disallowed_peers() {
        let secret = b"pixelogy-flowcyto-shared-hmac-secret-32b";
        let now_ms = parse_iso8601_utc_ms("2026-05-01T12:00:00.000Z").unwrap();
        let mut replay = OsiReplayCache::default();

        let env = build_signed_test_envelope(
            secret,
            "pixelogy",
            "flowcyto",
            "nonce_valid_0123456789abcdef",
            "2026-05-01T11:59:30.000Z",
        );
        // Cross-language golden vector verified bit-identical to FlowCyto/Pixelogy TypeScript HMAC-SHA256
        assert_eq!(
            env["hmacSha256"].as_str(),
            Some("6dc2ff9c5fce326004f48767bae8cdf1ca9eb3cf42b110848367794d32b905ff")
        );

        // Tampered payload must fail BEFORE recording nonce in replay cache
        let mut tampered = env.clone();
        tampered["payload"]["studyId"] = serde_json::json!("tampered-study");
        let err = verify_osi_live_v2_envelope(
            &tampered,
            secret,
            Some(&mut replay),
            now_ms,
            DEFAULT_OSI_MAX_AGE_MS,
            DEFAULT_OSI_MAX_FUTURE_SKEW_MS,
        )
        .unwrap_err();
        assert_eq!(err.code, "OSI_INVALID_SIGNATURE");

        // Original valid envelope still succeeds (tamper attempt did not poison cache)
        let ok = verify_osi_live_v2_envelope(
            &env,
            secret,
            Some(&mut replay),
            now_ms,
            DEFAULT_OSI_MAX_AGE_MS,
            DEFAULT_OSI_MAX_FUTURE_SKEW_MS,
        )
        .unwrap();
        assert_eq!(ok.source_app, "pixelogy");
        assert_eq!(ok.target_app, "flowcyto");
        assert_eq!(ok.message_type, "flowcyto.push_cells.v2");

        // Exact replay must be rejected
        let replay_err = verify_osi_live_v2_envelope(
            &env,
            secret,
            Some(&mut replay),
            now_ms,
            DEFAULT_OSI_MAX_AGE_MS,
            DEFAULT_OSI_MAX_FUTURE_SKEW_MS,
        )
        .unwrap_err();
        assert_eq!(replay_err.code, "OSI_REPLAY_DETECTED");

        // Non-OSI peer must be rejected
        let rogue = build_signed_test_envelope(
            secret,
            "rogue-app",
            "flowcyto",
            "nonce_rogue_0123456789abcdef",
            "2026-05-01T11:59:30.000Z",
        );
        let peer_err = verify_osi_live_v2_envelope(
            &rogue,
            secret,
            Some(&mut replay),
            now_ms,
            DEFAULT_OSI_MAX_AGE_MS,
            DEFAULT_OSI_MAX_FUTURE_SKEW_MS,
        )
        .unwrap_err();
        assert_eq!(peer_err.code, "OSI_APP_MISMATCH");

        // Expired envelope must be rejected
        let expired = build_signed_test_envelope(
            secret,
            "pixelogy",
            "flowcyto",
            "nonce_old_0123456789abcdefgh",
            "2026-05-01T11:40:00.000Z",
        );
        let exp_err = verify_osi_live_v2_envelope(
            &expired,
            secret,
            Some(&mut replay),
            now_ms,
            DEFAULT_OSI_MAX_AGE_MS,
            DEFAULT_OSI_MAX_FUTURE_SKEW_MS,
        )
        .unwrap_err();
        assert_eq!(exp_err.code, "OSI_EXPIRED_ENVELOPE");
    }

    #[tokio::test]
    async fn live_ws_bridge_verifies_and_forwards_osi_live_v2_frames() {
        let osi_secret = "osi-live-v2-desktop-bridge-secret-2026";
        let mut bridge = WsBridgeHandle::start_with_osi_secret(0, osi_secret.to_string())
            .await
            .unwrap();
        let url = bridge.status().url;
        let tok = bridge.token().to_string();
        let authed_url = format!("{url}/?token={tok}");

        let (mut receiver_ws, _) = connect_async(authed_url.as_str()).await.unwrap();
        let mut sender_req = url.as_str().into_client_request().unwrap();
        sender_req.headers_mut().insert(
            "Authorization",
            HeaderValue::from_str(&format!("Bearer {tok}")).unwrap(),
        );
        let (mut sender_ws, _) = connect_async(sender_req).await.unwrap();

        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        // Format current UTC timestamp as ISO-8601 Z without external chrono crate
        let days = (now_secs / 86_400) as i64;
        let sod = now_secs % 86_400;
        let z = days + 719_468;
        let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
        let doe = (z - era * 146_097) as u64;
        let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        let y = (yoe as i64) + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = if mp < 10 { mp + 3 } else { mp - 9 };
        let year = y + if m <= 2 { 1 } else { 0 };
        let sent_iso = format!(
            "{year:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000Z",
            sod / 3600,
            (sod % 3600) / 60,
            sod % 60
        );

        let valid_env = build_signed_test_envelope(
            osi_secret.as_bytes(),
            "pixelogy",
            "flowcyto",
            "live_bridge_nonce_0123456789",
            &sent_iso,
        );
        let valid_raw = valid_env.to_string();

        // 1. Valid signed osi-live-v2 frame is ACKed and forwarded verbatim to receiver
        sender_ws
            .send(Message::Text(valid_raw.clone().into()))
            .await
            .unwrap();
        let ack_frame = tokio::time::timeout(Duration::from_secs(2), sender_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let ack_json: serde_json::Value =
            serde_json::from_str(ack_frame.into_text().unwrap().as_str()).unwrap();
        assert_eq!(ack_json["type"], "ack");
        assert_eq!(ack_json["event"], OSI_LIVE_V2_PROTOCOL);

        let fwd_frame = tokio::time::timeout(Duration::from_secs(2), receiver_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(fwd_frame.into_text().unwrap().as_str(), valid_raw);

        // 2. Replayed frame is rejected with OSI_REPLAY_DETECTED and NOT forwarded
        sender_ws
            .send(Message::Text(valid_raw.into()))
            .await
            .unwrap();
        let err_frame = tokio::time::timeout(Duration::from_secs(2), sender_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let err_json: serde_json::Value =
            serde_json::from_str(err_frame.into_text().unwrap().as_str()).unwrap();
        assert_eq!(err_json["type"], "error");
        assert_eq!(err_json["code"], "OSI_REPLAY_DETECTED");

        let no_fwd = tokio::time::timeout(Duration::from_millis(120), receiver_ws.next()).await;
        assert!(no_fwd.is_err(), "replayed osi-live-v2 frame must NOT be broadcast");

        // 3. Tampered frame is rejected with OSI_INVALID_SIGNATURE and NOT forwarded
        let mut tampered_env = valid_env;
        tampered_env["nonce"] = serde_json::json!("tampered_nonce_0123456789abcd");
        sender_ws
            .send(Message::Text(tampered_env.to_string().into()))
            .await
            .unwrap();
        let sig_err_frame = tokio::time::timeout(Duration::from_secs(2), sender_ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let sig_err_json: serde_json::Value =
            serde_json::from_str(sig_err_frame.into_text().unwrap().as_str()).unwrap();
        assert_eq!(sig_err_json["type"], "error");
        assert_eq!(sig_err_json["code"], "OSI_INVALID_SIGNATURE");

        let no_fwd2 = tokio::time::timeout(Duration::from_millis(120), receiver_ws.next()).await;
        assert!(no_fwd2.is_err(), "tampered osi-live-v2 frame must NOT be broadcast");

        bridge.shutdown();
    }
}
