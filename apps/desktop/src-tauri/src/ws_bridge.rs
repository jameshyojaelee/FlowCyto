use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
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
        Self::start_inner(port, MAX_WS_CLIENTS, WsTimeouts::default()).await
    }

    async fn start_inner(
        port: u16,
        max_clients: usize,
        timeouts: WsTimeouts,
    ) -> Result<Self, std::io::Error> {
        let bind_addr = format!("{DEFAULT_WS_HOST}:{port}");
        let listener = TcpListener::bind(&bind_addr).await?;
        let local_addr = listener.local_addr()?;
        let bound_port = local_addr.port();

        let token = Arc::new(generate_ws_token());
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
        let tx_bg = broadcast_tx.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = wait_shutdown(&mut shutdown_rx) => {
                        break;
                    }
                    accepted = listener.accept() => {
                        let (mut stream, _peer) = match accepted {
                            Ok(pair) => pair,
                            Err(_) => {
                                tokio::time::sleep(Duration::from_millis(50)).await;
                                continue;
                            }
                        };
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
                        let client_shutdown = shutdown_rx.clone();
                        tokio::spawn(async move {
                            handle_connection(
                                client_id,
                                bound_port,
                                expected_token,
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
                                Ok(serde_json::Value::Object(map)) => {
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
    async fn loop7_subprotocol_token_handshake_succeeds_without_url_query_leakage() {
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
    async fn loop10_persistent_read_idle_evicts_dead_peer_under_continuous_broadcasts_and_rejects_dup_auth_and_binary() {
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
}
