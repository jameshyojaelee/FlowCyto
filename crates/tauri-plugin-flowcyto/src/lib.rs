pub mod accel;
pub mod highdim_accel;
pub mod vault;

use accel::{
    bin_2d_parallel_with_options, summarize_fcs31_file, Bin2DResult, FcsSummary,
    MAX_FCS_FILE_BYTES_IPAD, MAX_FCS_FILE_BYTES_IPHONE,
};
use highdim_accel::{
    build_knn_nndescent_parallel, run_flowsom_parallel, FlowSomAccelResult, KnnGraphResult,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, Once};
use tauri::{Manager, Runtime};
use vault::{read_bounded_regular_file, VaultFileEntry, WorkspaceVault};

/// Maximum Rayon worker threads on mobile devices to stay within iOS thermal & RAM budgets.
pub const MOBILE_MAX_RAYON_THREADS: usize = 4;
const MAX_SIGCURVE_PAYLOAD_BYTES: usize = 16 * 1024 * 1024;

static RAYON_INIT: Once = Once::new();
static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Initializes the global Rayon pool once with a mobile-safe thread ceiling.
pub fn init_mobile_rayon_pool() {
    RAYON_INIT.call_once(|| {
        let available = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(2);
        let threads = available.clamp(1, MOBILE_MAX_RAYON_THREADS);
        let _ = rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|i| format!("flowcyto-ios-{i}"))
            .build_global();
    });
}

/// Returns the per-file FCS memory cap (`128 MiB` on iPhone, `256 MiB` on iPad).
pub fn max_fcs_file_bytes_for_device(is_ipad: bool) -> u64 {
    if is_ipad {
        MAX_FCS_FILE_BYTES_IPAD
    } else {
        MAX_FCS_FILE_BYTES_IPHONE
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenedFileEntry {
    pub path: String,
    pub name: String,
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
    pub max_fcs_file_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SigCurveSendResult {
    pub delivered: bool,
    pub transport: String,
    pub handoff_id: String,
    pub file_path: Option<String>,
}

pub fn is_supported_cytometry_file(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".fcs")
        || lower.ends_with(".lmd")
        || lower.ends_with(".acs")
        || lower.ends_with(".wsp")
        || lower.ends_with(".xit")
        || lower.ends_with(".xml")
        || lower.ends_with(".flowcyto.json")
        || lower.ends_with(".flowcyto")
}

pub fn sanitize_handoff_id(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        "flowcyto-handoff".to_string()
    } else {
        trimmed.chars().take(64).collect()
    }
}

fn write_file_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "target path has no parent directory".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("failed to create directory: {e}"))?;
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        ".flowcyto-tmp-{}-{seq}.part",
        std::process::id()
    );
    let tmp_path = parent.join(tmp_name);
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&tmp_path)
        .map_err(|e| format!("failed to open temp file: {e}"))?;
    if let Err(e) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("failed to write temp file: {e}"));
    }
    drop(file);
    if let Err(e) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("failed to rename temp file: {e}"));
    }
    Ok(())
}

/// Shared state owned by `tauri-plugin-flowcyto`.
pub struct FlowCytoPluginState {
    vault_root: Mutex<PathBuf>,
    strict_offline: AtomicBool,
    max_fcs_bytes: AtomicU64,
    pending_opened: Mutex<Vec<OpenedFileEntry>>,
    allowlisted_opened: Mutex<HashSet<PathBuf>>,
}

impl FlowCytoPluginState {
    pub fn with_vault_root(root: PathBuf, is_ipad: bool) -> Result<Self, String> {
        fs::create_dir_all(&root).map_err(|e| format!("failed to create cytometry vault: {e}"))?;
        let canon = fs::canonicalize(&root).unwrap_or(root);
        Ok(Self {
            vault_root: Mutex::new(canon),
            strict_offline: AtomicBool::new(false),
            max_fcs_bytes: AtomicU64::new(max_fcs_file_bytes_for_device(is_ipad)),
            pending_opened: Mutex::new(Vec::new()),
            allowlisted_opened: Mutex::new(HashSet::new()),
        })
    }

    pub fn max_fcs_bytes(&self) -> u64 {
        self.max_fcs_bytes.load(Ordering::Relaxed)
    }

    pub fn set_device_class(&self, is_ipad: bool) -> u64 {
        let cap = max_fcs_file_bytes_for_device(is_ipad);
        self.max_fcs_bytes.store(cap, Ordering::Relaxed);
        cap
    }

    pub fn is_strict_offline(&self) -> bool {
        self.strict_offline.load(Ordering::Relaxed)
    }

    pub fn set_strict_offline(&self, enabled: bool) -> bool {
        self.strict_offline.store(enabled, Ordering::Relaxed);
        enabled
    }

    pub fn get_vault_root(&self) -> Result<String, String> {
        let guard = self
            .vault_root
            .lock()
            .map_err(|_| "failed to lock vault_root".to_string())?;
        Ok(guard.to_string_lossy().to_string())
    }

    pub fn set_vault_root(&self, path: impl AsRef<Path>) -> Result<String, String> {
        let raw = path.as_ref();
        if !raw.is_absolute() {
            return Err("vault root must be an absolute path".to_string());
        }
        fs::create_dir_all(raw).map_err(|e| format!("failed to create vault root: {e}"))?;
        let canon = fs::canonicalize(raw).map_err(|e| format!("failed to canonicalize vault: {e}"))?;
        let mut guard = self
            .vault_root
            .lock()
            .map_err(|_| "failed to lock vault_root".to_string())?;
        *guard = canon.clone();
        Ok(canon.to_string_lossy().to_string())
    }

    pub fn open_vault(&self) -> Result<WorkspaceVault, String> {
        let root = self
            .vault_root
            .lock()
            .map_err(|_| "failed to lock vault_root".to_string())?
            .clone();
        WorkspaceVault::open_or_create(&root).map_err(|e| e.to_string())
    }

    pub fn read_workspace(&self, relative_path: &str) -> Result<serde_json::Value, String> {
        self.open_vault()?
            .read_workspace(relative_path)
            .map_err(|e| e.to_string())
    }

    pub fn write_workspace(
        &self,
        relative_path: &str,
        workspace: &serde_json::Value,
    ) -> Result<String, String> {
        let written = self
            .open_vault()?
            .write_workspace(relative_path, workspace)
            .map_err(|e| e.to_string())?;
        Ok(written.to_string_lossy().to_string())
    }

    pub fn list_fcs(&self) -> Result<Vec<VaultFileEntry>, String> {
        self.open_vault()?
            .list_fcs_files()
            .map_err(|e| e.to_string())
    }

    pub fn resolve_vault_cytometry_file(&self, relative_path: &str) -> Result<PathBuf, String> {
        let contained = self
            .open_vault()?
            .resolve_contained(relative_path)
            .map_err(|e| e.to_string())?;
        if !is_supported_cytometry_file(&contained) {
            return Err(format!(
                "unsupported cytometry file type: {}",
                contained.display()
            ));
        }
        Ok(contained)
    }

    pub fn allowlist_opened_file(&self, path: impl AsRef<Path>) -> Result<OpenedFileEntry, String> {
        let p = path.as_ref();
        if !is_supported_cytometry_file(p) {
            return Err(format!("unsupported cytometry file: {}", p.display()));
        }
        let canon = fs::canonicalize(p).map_err(|e| format!("cannot access file: {e}"))?;
        let name = canon
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("sample.fcs")
            .to_string();
        let entry = OpenedFileEntry {
            path: canon.to_string_lossy().to_string(),
            name,
        };
        if let Ok(mut allow) = self.allowlisted_opened.lock() {
            allow.insert(canon);
        }
        if let Ok(mut pending) = self.pending_opened.lock() {
            if !pending.iter().any(|e| e.path == entry.path) {
                pending.push(entry.clone());
            }
        }
        Ok(entry)
    }

    pub fn take_pending_opened_files(&self) -> Result<Vec<OpenedFileEntry>, String> {
        let mut pending = self
            .pending_opened
            .lock()
            .map_err(|_| "failed to lock pending_opened".to_string())?;
        Ok(std::mem::take(&mut *pending))
    }

    pub fn read_opened_file(&self, path: &str) -> Result<Vec<u8>, String> {
        let target = PathBuf::from(path);
        let canon = fs::canonicalize(&target).map_err(|e| format!("file not found: {e}"))?;
        if !is_supported_cytometry_file(&canon) {
            return Err("unsupported cytometry file extension".to_string());
        }
        let allowed = {
            let allow = self
                .allowlisted_opened
                .lock()
                .map_err(|_| "failed to lock allowlist".to_string())?;
            let in_allowlist = allow.contains(&canon);
            let vault_root = self
                .vault_root
                .lock()
                .map_err(|_| "failed to lock vault_root".to_string())?;
            in_allowlist || canon.starts_with(&*vault_root)
        };
        if !allowed {
            return Err("file is outside the FlowCyto vault and opened-file allowlist".to_string());
        }
        read_bounded_regular_file(&canon, self.max_fcs_bytes()).map_err(|e| e.to_string())
    }

    /// Writes a `.pzfx` (when present) and JSON handoff payload under `<vault_parent>/Handoff/<id>/`
    /// for SigCurve pickup on iOS/iPadOS.
    pub fn write_sigcurve_handoff(&self, payload_json: &str) -> Result<SigCurveSendResult, String> {
        if payload_json.len() > MAX_SIGCURVE_PAYLOAD_BYTES {
            return Err(format!(
                "SigCurve handoff payload exceeds {} bytes",
                MAX_SIGCURVE_PAYLOAD_BYTES
            ));
        }
        let parsed: serde_json::Value = serde_json::from_str(payload_json)
            .map_err(|e| format!("invalid SigCurve handoff JSON: {e}"))?;
        let raw_id = parsed
            .get("handoffId")
            .and_then(|v| v.as_str())
            .unwrap_or("flowcyto-handoff");
        let handoff_id = sanitize_handoff_id(raw_id);

        let vault_root = self
            .vault_root
            .lock()
            .map_err(|_| "failed to lock vault_root".to_string())?
            .clone();
        let handoff_dir = vault_root
            .parent()
            .unwrap_or(&vault_root)
            .join("Handoff")
            .join(&handoff_id);

        // Prefer writing the .pzfx payload alongside the structured JSON handoff.
        let json_path = handoff_dir.join(format!("{handoff_id}.sigcurve.json"));
        write_file_atomic(&json_path, payload_json.as_bytes())?;

        let primary_path = if let Some(pzfx_xml) = parsed.get("pzfxXml").and_then(|v| v.as_str()) {
            let pzfx_path = handoff_dir.join(format!("{handoff_id}.pzfx"));
            write_file_atomic(&pzfx_path, pzfx_xml.as_bytes())?;
            pzfx_path
        } else {
            json_path
        };

        Ok(SigCurveSendResult {
            delivered: true,
            transport: "osi-handoff".to_string(),
            handoff_id,
            file_path: Some(primary_path.to_string_lossy().to_string()),
        })
    }
}

#[tauri::command]
fn vault_get_root(state: tauri::State<'_, FlowCytoPluginState>) -> Result<String, String> {
    state.get_vault_root()
}

#[tauri::command]
fn vault_set_root(
    state: tauri::State<'_, FlowCytoPluginState>,
    path: String,
) -> Result<String, String> {
    state.set_vault_root(path)
}

#[tauri::command]
fn vault_read_workspace(
    state: tauri::State<'_, FlowCytoPluginState>,
    relative_path: String,
) -> Result<serde_json::Value, String> {
    state.read_workspace(&relative_path)
}

#[tauri::command]
fn vault_write_workspace(
    state: tauri::State<'_, FlowCytoPluginState>,
    relative_path: String,
    workspace: serde_json::Value,
) -> Result<String, String> {
    state.write_workspace(&relative_path, &workspace)
}

#[tauri::command]
async fn vault_list_fcs(
    state: tauri::State<'_, FlowCytoPluginState>,
) -> Result<Vec<VaultFileEntry>, String> {
    let vault = state.open_vault()?;
    tauri::async_runtime::spawn_blocking(move || vault.list_fcs_files().map_err(|e| e.to_string()))
        .await
        .map_err(|e| format!("failed to join vault_list_fcs task: {e}"))?
}

#[tauri::command]
async fn vault_read_fcs(
    state: tauri::State<'_, FlowCytoPluginState>,
    relative_path: String,
) -> Result<tauri::ipc::Response, String> {
    let contained = state.resolve_vault_cytometry_file(&relative_path)?;
    let max_bytes = state.max_fcs_bytes();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_bounded_regular_file(&contained, max_bytes).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("failed to join vault_read_fcs task: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn accel_parse_fcs_summary(
    state: tauri::State<'_, FlowCytoPluginState>,
    relative_path: String,
) -> Result<FcsSummary, String> {
    init_mobile_rayon_pool();
    let contained = state.resolve_vault_cytometry_file(&relative_path)?;
    tauri::async_runtime::spawn_blocking(move || {
        summarize_fcs31_file(&contained).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("failed to join accel_parse_fcs_summary task: {e}"))?
}

#[tauri::command]
async fn accel_bin_2d(
    x: Vec<f32>,
    y: Vec<f32>,
    mask: Option<Vec<u8>>,
    bins: usize,
    x_range: Option<(f32, f32)>,
    y_range: Option<(f32, f32)>,
    clamp_out_of_range: Option<bool>,
) -> Result<Bin2DResult, String> {
    init_mobile_rayon_pool();
    let clamp = clamp_out_of_range.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        bin_2d_parallel_with_options(&x, &y, mask.as_deref(), bins, x_range, y_range, clamp)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("failed to join accel_bin_2d task: {e}"))?
}

#[tauri::command]
async fn accel_flowsom(
    features: Vec<f32>,
    n_events: usize,
    n_dims: usize,
    grid_size: Option<usize>,
    meta_clusters: Option<usize>,
    epochs: Option<usize>,
    seed: Option<u64>,
) -> Result<FlowSomAccelResult, String> {
    init_mobile_rayon_pool();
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
async fn accel_knn_graph(
    features: Vec<f32>,
    n_events: usize,
    n_dims: usize,
    k: usize,
    seed: Option<u64>,
) -> Result<KnnGraphResult, String> {
    init_mobile_rayon_pool();
    let seed = seed.unwrap_or(42);
    tauri::async_runtime::spawn_blocking(move || {
        build_knn_nndescent_parallel(&features, n_events, n_dims, k, seed)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("failed to join accel_knn_graph task: {e}"))?
}

#[tauri::command]
fn get_strict_offline_mode(state: tauri::State<'_, FlowCytoPluginState>) -> Result<bool, String> {
    Ok(state.is_strict_offline())
}

#[tauri::command]
fn set_strict_offline_mode(
    state: tauri::State<'_, FlowCytoPluginState>,
    enabled: bool,
) -> Result<bool, String> {
    Ok(state.set_strict_offline(enabled))
}

#[tauri::command]
fn get_opened_files(
    state: tauri::State<'_, FlowCytoPluginState>,
) -> Result<Vec<OpenedFileEntry>, String> {
    state.take_pending_opened_files()
}

#[tauri::command]
async fn read_opened_file(
    state: tauri::State<'_, FlowCytoPluginState>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let bytes = state.read_opened_file(&path)?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
fn get_platform_info(state: tauri::State<'_, FlowCytoPluginState>) -> PlatformInfo {
    PlatformInfo {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        display_server: if cfg!(target_os = "ios") {
            "uikit".to_string()
        } else {
            "osi-mobile".to_string()
        },
        node_available: false,
        node_path: None,
        max_fcs_file_bytes: state.max_fcs_bytes(),
    }
}

#[tauri::command]
fn send_to_sigcurve(
    state: tauri::State<'_, FlowCytoPluginState>,
    payload_json: String,
) -> Result<SigCurveSendResult, String> {
    state.write_sigcurve_handoff(&payload_json)
}

/// Initializes the decoupled FlowCyto Tauri v2 plugin (`plugin:flowcyto|*`).
pub fn init<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    init_mobile_rayon_pool();
    tauri::plugin::Builder::new("flowcyto")
        .setup(|app, _api| {
            let base = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("flowcyto-osi"));
            let vault_dir = base.join("OSI-Vault").join("Cytometry");
            let state = FlowCytoPluginState::with_vault_root(vault_dir, false)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            vault_get_root,
            vault_set_root,
            vault_read_workspace,
            vault_write_workspace,
            vault_list_fcs,
            vault_read_fcs,
            accel_parse_fcs_summary,
            accel_bin_2d,
            accel_flowsom,
            accel_knn_graph,
            get_strict_offline_mode,
            set_strict_offline_mode,
            get_opened_files,
            read_opened_file,
            get_platform_info,
            send_to_sigcurve,
        ])
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn ios_memory_caps_match_device_class() {
        assert_eq!(max_fcs_file_bytes_for_device(false), 128 * 1024 * 1024);
        assert_eq!(max_fcs_file_bytes_for_device(true), 256 * 1024 * 1024);
    }

    #[test]
    fn vault_workspace_and_strict_offline_roundtrip() {
        let dir = TempDir::new().unwrap();
        let vault_path = dir.path().join("OSI-Vault").join("Cytometry");
        let state = FlowCytoPluginState::with_vault_root(vault_path, true).unwrap();

        assert_eq!(state.max_fcs_bytes(), 256 * 1024 * 1024);
        assert!(!state.is_strict_offline());
        assert!(state.set_strict_offline(true));
        assert!(state.is_strict_offline());

        let ws = serde_json::json!({ "schemaVersion": 1, "name": "iPad Study", "gates": [] });
        state.write_workspace("study.flowcyto.json", &ws).unwrap();
        let loaded = state.read_workspace("study.flowcyto.json").unwrap();
        assert_eq!(loaded["name"], "iPad Study");

        // Escape attempts must be blocked
        assert!(state.read_workspace("../escape.flowcyto.json").is_err());
    }

    #[test]
    fn sigcurve_handoff_writes_pzfx_and_json_atomically() {
        let dir = TempDir::new().unwrap();
        let vault_path = dir.path().join("OSI-Vault").join("Cytometry");
        let state = FlowCytoPluginState::with_vault_root(vault_path, false).unwrap();

        let payload = serde_json::json!({
            "protocol": "sigcurve-handoff-v1",
            "handoffId": "fc-demo-01",
            "pzfxXml": "<GraphPadPrismFile><Table/></GraphPadPrismFile>"
        });
        let res = state.write_sigcurve_handoff(&payload.to_string()).unwrap();
        assert!(res.delivered);
        assert_eq!(res.transport, "osi-handoff");
        assert_eq!(res.handoff_id, "fc-demo-01");
        let pzfx_path = PathBuf::from(res.file_path.unwrap());
        assert!(pzfx_path.extension().and_then(|e| e.to_str()) == Some("pzfx"));
        assert!(fs::read_to_string(&pzfx_path).unwrap().contains("GraphPadPrismFile"));
    }

    #[test]
    fn accel_bin_2d_runs_under_mobile_rayon_pool() {
        init_mobile_rayon_pool();
        let x = vec![0.1f32, 0.5, 0.9, 0.5];
        let y = vec![0.1f32, 0.5, 0.9, 0.5];
        let res = bin_2d_parallel_with_options(&x, &y, None, 16, Some((0.0, 1.0)), Some((0.0, 1.0)), true).unwrap();
        assert_eq!(res.total_binned, 4);
        assert_eq!(res.max_count, 2);
    }
}
