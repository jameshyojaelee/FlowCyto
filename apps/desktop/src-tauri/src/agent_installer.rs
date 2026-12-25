use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;
use toml_edit::{Array, DocumentMut, Item, Table};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

static INSTALL_SEQ: AtomicU64 = AtomicU64::new(1);

const MD_START_MARKER: &str = "<!-- flowcyto:start -->";
const MD_END_MARKER: &str = "<!-- flowcyto:end -->";
const BUNDLED_MCP_FILENAME: &str = "flowcyto-mcp.cjs";
const BUNDLED_CLI_FILENAME: &str = "flowcyto-cli.cjs";

#[derive(Debug, Error)]
pub enum InstallerError {
    #[error("could not resolve home directory")]
    NoHomeDir,
    #[error("failed to parse existing JSON config at {path}: {source}")]
    InvalidJson {
        path: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("existing JSON config at {0} must be a top-level object")]
    JsonNotObject(String),
    #[error("failed to parse existing TOML config at {path}: {source}")]
    InvalidToml {
        path: String,
        #[source]
        source: toml_edit::TomlError,
    },
    #[error("existing TOML config at {0} has non-table 'mcp_servers' entry")]
    TomlNotTable(String),
    #[error("at least one agent target must be specified")]
    EmptyTargets,
    #[error("refusing to follow symlink at {0}")]
    SymlinkNotAllowed(String),
    #[error("target path is not a regular file: {0}")]
    NotARegularFile(String),
    #[error("refusing to overwrite read-only configuration file: {0}")]
    ReadOnlyConfig(String),
    #[error("bundled FlowCyto MCP server script not found (refusing unpinned npx fallback)")]
    MissingBundledMcpServer,
    #[error("invalid workspace root for MCP installer: {0}")]
    InvalidWorkspaceRoot(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum AgentTarget {
    ClaudeCode,
    ClaudeDesktop,
    Codex,
    Antigravity,
    Chatgpt,
    Cursor,
    Windsurf,
    GeminiCli,
    Vscode,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ConfigFormat {
    Json,
    Toml,
    Markdown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallReport {
    pub target: AgentTarget,
    pub format: ConfigFormat,
    pub config_path: String,
    pub backup_path: Option<String>,
    pub created: bool,
    pub dry_run: bool,
    pub command: String,
    pub args: Vec<String>,
}

/// On-disk configuration status for a single AI client target.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub target: AgentTarget,
    pub configured: bool,
    pub config_path: String,
    pub command: Option<String>,
    pub mcp_script_valid: bool,
}

/// Resolved command & arguments written into AI agent MCP configuration files.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpLauncherConfig {
    pub command: String,
    pub args: Vec<String>,
    pub mcp_script: Option<PathBuf>,
    pub cli_script: Option<PathBuf>,
    pub workspace_root: Option<PathBuf>,
}

impl AgentTarget {
    pub fn all() -> Vec<Self> {
        vec![
            Self::ClaudeCode,
            Self::ClaudeDesktop,
            Self::Codex,
            Self::Antigravity,
            Self::Chatgpt,
            Self::Cursor,
            Self::Windsurf,
            Self::GeminiCli,
            Self::Vscode,
        ]
    }

    pub fn format(&self) -> ConfigFormat {
        match self {
            Self::ClaudeCode
            | Self::ClaudeDesktop
            | Self::Antigravity
            | Self::Cursor
            | Self::Windsurf
            | Self::GeminiCli
            | Self::Vscode => ConfigFormat::Json,
            Self::Codex => ConfigFormat::Toml,
            Self::Chatgpt => ConfigFormat::Markdown,
        }
    }

    /// Resolves the target configuration file path in the current user's standard OS config location.
    pub fn resolve_path(&self) -> Result<PathBuf, InstallerError> {
        let (_, path) = self.resolve_root_and_path(None)?;
        Ok(path)
    }

    #[cfg(test)]
    pub(crate) fn resolve_path_in_dir(&self, base_dir: &Path) -> PathBuf {
        self.resolve_root_and_path(Some(base_dir))
            .expect("base_dir resolution is infallible")
            .1
    }

    /// Returns `(root_dir, target_file_path)` so relative subdirectories beneath `root_dir` can be
    /// checked for symlinks without falsely flagging OS-level prefixes like `/var -> /private/var`.
    fn resolve_root_and_path(
        &self,
        base_dir: Option<&Path>,
    ) -> Result<(PathBuf, PathBuf), InstallerError> {
        if let Some(dir) = base_dir {
            let path = match self {
                Self::ClaudeCode => dir.join("claude-code").join(".claude.json"),
                Self::ClaudeDesktop => dir.join("claude-desktop").join("claude_desktop_config.json"),
                Self::Codex => dir.join("codex").join("config.toml"),
                Self::Antigravity => dir.join("antigravity").join("mcp_config.json"),
                Self::Chatgpt => dir.join("chatgpt").join("FLOWCYTO_CHATGPT.md"),
                Self::Cursor => dir.join("cursor").join("mcp.json"),
                Self::Windsurf => dir.join("windsurf").join("mcp_config.json"),
                Self::GeminiCli => dir.join("gemini-cli").join("settings.json"),
                Self::Vscode => dir.join("vscode").join("mcp.json"),
            };
            return Ok((dir.to_path_buf(), path));
        }

        let home = home_dir().ok_or(InstallerError::NoHomeDir)?;
        match self {
            Self::ClaudeCode => Ok((home.clone(), home.join(".claude.json"))),
            Self::ClaudeDesktop => {
                #[cfg(target_os = "macos")]
                {
                    Ok((
                        home.clone(),
                        home.join("Library")
                            .join("Application Support")
                            .join("Claude")
                            .join("claude_desktop_config.json"),
                    ))
                }
                #[cfg(target_os = "windows")]
                {
                    let appdata = std::env::var_os("APPDATA")
                        .map(PathBuf::from)
                        .unwrap_or_else(|| home.join("AppData").join("Roaming"));
                    let path = appdata.join("Claude").join("claude_desktop_config.json");
                    Ok((appdata, path))
                }
                #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                {
                    let xdg = xdg_config_home(&home);
                    let path = xdg.join("Claude").join("claude_desktop_config.json");
                    Ok((xdg, path))
                }
            }
            Self::Codex => {
                if let Some(codex_home) = std::env::var_os("CODEX_HOME")
                    .filter(|v| !v.is_empty())
                    .map(PathBuf::from)
                {
                    Ok((codex_home.clone(), codex_home.join("config.toml")))
                } else {
                    Ok((home.clone(), home.join(".codex").join("config.toml")))
                }
            }
            Self::Antigravity => Ok((
                home.clone(),
                home.join(".gemini")
                    .join("config")
                    .join("mcp_config.json"),
            )),
            Self::Chatgpt => Ok((
                home.clone(),
                home.join(".flowcyto").join("FLOWCYTO_CHATGPT.md"),
            )),
            Self::Cursor => Ok((home.clone(), home.join(".cursor").join("mcp.json"))),
            Self::Windsurf => Ok((
                home.clone(),
                home.join(".codeium")
                    .join("windsurf")
                    .join("mcp_config.json"),
            )),
            Self::GeminiCli => Ok((home.clone(), home.join(".gemini").join("settings.json"))),
            Self::Vscode => {
                #[cfg(target_os = "macos")]
                {
                    Ok((
                        home.clone(),
                        home.join("Library")
                            .join("Application Support")
                            .join("Code")
                            .join("User")
                            .join("mcp.json"),
                    ))
                }
                #[cfg(target_os = "windows")]
                {
                    let appdata = std::env::var_os("APPDATA")
                        .map(PathBuf::from)
                        .unwrap_or_else(|| home.join("AppData").join("Roaming"));
                    let path = appdata.join("Code").join("User").join("mcp.json");
                    Ok((appdata, path))
                }
                #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                {
                    let xdg = xdg_config_home(&home);
                    let path = xdg.join("Code").join("User").join("mcp.json");
                    Ok((xdg, path))
                }
            }
        }
    }
}

#[cfg_attr(any(target_os = "macos", target_os = "windows"), allow(dead_code))]
fn xdg_config_home(home: &Path) -> PathBuf {
    std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"))
}

fn home_dir() -> Option<PathBuf> {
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

fn clean_path_string(path: &Path) -> String {
    let raw = path.display().to_string();
    crate::strip_windows_verbatim_prefix(&raw)
}

fn find_in_path(executable: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(executable);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(target_os = "windows")]
        {
            if !executable.contains('.') {
                for ext in [".exe", ".cmd", ".bat"] {
                    let with_ext = dir.join(format!("{executable}{ext}"));
                    if with_ext.is_file() {
                        return Some(with_ext);
                    }
                }
            }
        }
    }
    None
}

/// Resolves an absolute `node` binary path (searching `PATH` plus common macOS/Linux/Windows
/// Node version manager and system install paths because GUI apps inherit minimal `launchd` PATH),
/// falling back to `"node"`.
pub fn find_node_binary() -> String {
    #[cfg(target_os = "windows")]
    let exe_name = "node.exe";
    #[cfg(not(target_os = "windows"))]
    let exe_name = "node";

    if let Some(found) = find_in_path(exe_name) {
        return clean_path_string(&found);
    }

    #[cfg(not(target_os = "windows"))]
    {
        let mut candidates = vec![
            PathBuf::from("/opt/homebrew/bin/node"),
            PathBuf::from("/usr/local/bin/node"),
            PathBuf::from("/usr/bin/node"),
        ];
        if let Some(home) = home_dir() {
            candidates.push(home.join(".volta").join("bin").join("node"));
            candidates.push(home.join(".fnm").join("current").join("bin").join("node"));
            candidates.push(home.join(".asdf").join("shims").join("node"));
            let nvm_dir = home.join(".nvm").join("versions").join("node");
            if let Ok(rd) = fs::read_dir(&nvm_dir) {
                let mut versions: Vec<PathBuf> = rd
                    .flatten()
                    .map(|e| e.path().join("bin").join("node"))
                    .filter(|p| p.is_file())
                    .collect();
                versions.sort();
                versions.reverse();
                candidates.extend(versions);
            }
        }
        for c in candidates {
            if c.is_file() {
                return clean_path_string(&c);
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        let mut candidates = vec![PathBuf::from(r"C:\Program Files\nodejs\node.exe")];
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            candidates.push(local_app_data.join("Programs").join("nodejs").join("node.exe"));
        }
        for c in candidates {
            if c.is_file() {
                return clean_path_string(&c);
            }
        }
    }

    "node".to_string()
}

fn collect_bundle_resource_roots(
    resource_dir: Option<&Path>,
    exe_path: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(res_dir) = resource_dir {
        roots.push(res_dir.to_path_buf());
    }
    if let Some(exe_dir) = exe_path.and_then(Path::parent) {
        roots.push(exe_dir.to_path_buf());
        roots.push(exe_dir.join("resources"));
        #[cfg(target_os = "macos")]
        if let Some(contents_dir) = exe_dir.parent() {
            roots.push(contents_dir.join("Resources"));
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        if let Some(prefix_dir) = exe_dir.parent() {
            roots.push(prefix_dir.join("lib").join("FlowCyto"));
            roots.push(prefix_dir.join("lib").join("flowcyto-desktop"));
        }
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        if let Ok(appdir) = std::env::var("APPDIR") {
            let trimmed = appdir.trim();
            if !trimmed.is_empty() {
                roots.push(PathBuf::from(trimmed).join("usr/lib/FlowCyto"));
                roots.push(PathBuf::from(trimmed).join("usr/lib/flowcyto-desktop"));
            }
        }
        roots.push(PathBuf::from("/usr/lib/FlowCyto"));
        roots.push(PathBuf::from("/usr/lib/flowcyto-desktop"));
    }
    roots
}

#[cfg(debug_assertions)]
fn collect_dev_workspace_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    roots.push(manifest_dir.clone());
    if let Some(repo_root) = manifest_dir
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
    {
        roots.push(repo_root.to_path_buf());
    }
    if let Ok(cwd) = std::env::current_dir() {
        let mut cur = Some(cwd);
        for _ in 0..5 {
            if let Some(dir) = cur {
                roots.push(dir.clone());
                cur = dir.parent().map(Path::to_path_buf);
            } else {
                break;
            }
        }
    }
    roots
}

#[cfg(not(debug_assertions))]
fn collect_dev_workspace_roots() -> Vec<PathBuf> {
    Vec::new()
}

fn find_script_in_roots(roots: &[PathBuf], rel_paths: &[&str]) -> Option<PathBuf> {
    for root in roots {
        for rel in rel_paths {
            let candidate = root.join(rel);
            if candidate.is_file() {
                return Some(candidate.canonicalize().unwrap_or(candidate));
            }
        }
    }
    None
}

fn resolve_bundled_script(
    resource_dir: Option<&Path>,
    bundled_filename: &str,
    dev_dist_rel: &str,
) -> Option<PathBuf> {
    let exe_path = std::env::current_exe().ok();
    let bundle_roots = collect_bundle_resource_roots(resource_dir, exe_path.as_deref());
    let bundle_rel_nested = format!("resources/{bundled_filename}");
    let bundle_rels = [bundle_rel_nested.as_str(), bundled_filename];
    if let Some(found) = find_script_in_roots(&bundle_roots, &bundle_rels) {
        return Some(found);
    }

    let dev_roots = collect_dev_workspace_roots();
    let dev_rel_app = format!("apps/desktop/src-tauri/resources/{bundled_filename}");
    let dev_rels = [
        dev_rel_app.as_str(),
        bundle_rel_nested.as_str(),
        bundled_filename,
        dev_dist_rel,
    ];
    find_script_in_roots(&dev_roots, &dev_rels)
}

/// Validates an explicit `workspace_root` for the MCP installer (P0-FC-5 / P0-FC-2 / P0-XS-2).
/// Refuses missing/empty roots, filesystem roots (`/` or `C:\`), `$HOME`, `/tmp`, `/etc`, and
/// sensitive dotfile trees (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config`).
pub fn validate_workspace_root(workspace_root: Option<&Path>) -> Result<PathBuf, InstallerError> {
    let raw = workspace_root
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| {
            InstallerError::InvalidWorkspaceRoot(
                "an explicit non-home workspace_root is required".to_string(),
            )
        })?;
    let raw_str = raw.to_string_lossy();
    if raw_str.trim().is_empty() || raw_str.contains('\0') {
        return Err(InstallerError::InvalidWorkspaceRoot(
            "workspace_root must not be empty or contain NUL bytes".to_string(),
        ));
    }
    if crate::is_forbidden_vault_root_str(&raw_str) {
        return Err(InstallerError::InvalidWorkspaceRoot(format!(
            "refusing unsafe or forbidden directory as workspace_root: {}",
            clean_path_string(raw)
        )));
    }
    let normalized = fs::canonicalize(raw).unwrap_or_else(|_| raw.to_path_buf());
    if normalized.parent().is_none()
        || crate::is_forbidden_vault_root_str(&normalized.to_string_lossy())
    {
        return Err(InstallerError::InvalidWorkspaceRoot(format!(
            "refusing unsafe or forbidden directory as workspace_root: {}",
            clean_path_string(&normalized)
        )));
    }
    if let Some(home) = home_dir() {
        let canon_home = fs::canonicalize(&home).unwrap_or(home);
        if normalized == canon_home {
            return Err(InstallerError::InvalidWorkspaceRoot(format!(
                "refusing $HOME as workspace_root ({}); specify a dedicated vault or study directory",
                clean_path_string(&normalized)
            )));
        }
    }
    Ok(raw.to_path_buf())
}

const MAX_INSTALLER_CONFIG_BYTES: u64 = 8 * 1024 * 1024;

/// Strips JSONC `//` line comments, `/* ... */` block comments, and trailing commas before
/// `}` or `]` while preserving JSON string literals verbatim (P1-XS-2).
pub(crate) fn strip_jsonc(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut no_comments = String::with_capacity(raw.len());
    let mut i = 0usize;
    let mut in_str = false;
    while i < bytes.len() {
        if in_str {
            let ch = raw[i..].chars().next().unwrap();
            no_comments.push(ch);
            if ch == '\\' {
                i += 1;
                if i < bytes.len() {
                    let next_ch = raw[i..].chars().next().unwrap();
                    no_comments.push(next_ch);
                    i += next_ch.len_utf8();
                }
                continue;
            }
            if ch == '"' {
                in_str = false;
            }
            i += ch.len_utf8();
            continue;
        }
        if bytes[i] == b'"' {
            in_str = true;
            no_comments.push('"');
            i += 1;
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            if let Some(end_rel) = raw[i + 2..].find("*/") {
                for ch in raw[i + 2..i + 2 + end_rel].chars() {
                    if ch == '\n' {
                        no_comments.push('\n');
                    }
                }
                i += 2 + end_rel + 2;
                continue;
            }
            // Unterminated block comment: leave remainder so serde_json reports syntax error.
            no_comments.push_str(&raw[i..]);
            break;
        }
        let ch = raw[i..].chars().next().unwrap();
        no_comments.push(ch);
        i += ch.len_utf8();
    }

    // Second string-aware pass: drop trailing commas followed only by whitespace before `}` or `]`.
    let nc_bytes = no_comments.as_bytes();
    let mut out = String::with_capacity(no_comments.len());
    let mut j = 0usize;
    let mut in_str2 = false;
    while j < nc_bytes.len() {
        if in_str2 {
            let ch = no_comments[j..].chars().next().unwrap();
            out.push(ch);
            if ch == '\\' {
                j += 1;
                if j < nc_bytes.len() {
                    let next_ch = no_comments[j..].chars().next().unwrap();
                    out.push(next_ch);
                    j += next_ch.len_utf8();
                }
                continue;
            }
            if ch == '"' {
                in_str2 = false;
            }
            j += ch.len_utf8();
            continue;
        }
        if nc_bytes[j] == b'"' {
            in_str2 = true;
            out.push('"');
            j += 1;
            continue;
        }
        if nc_bytes[j] == b',' {
            let mut look = j + 1;
            while look < nc_bytes.len() && nc_bytes[look].is_ascii_whitespace() {
                look += 1;
            }
            if look < nc_bytes.len() && (nc_bytes[look] == b'}' || nc_bytes[look] == b']') {
                j += 1;
                continue;
            }
        }
        let ch = no_comments[j..].chars().next().unwrap();
        out.push(ch);
        j += ch.len_utf8();
    }
    out
}

fn read_config_file_nofollow(path: &Path) -> Result<String, InstallerError> {
    let bytes = crate::vault::read_bounded_regular_file(path, MAX_INSTALLER_CONFIG_BYTES)
        .map_err(|e| match e {
            crate::vault::VaultError::OutsideVault(p) => InstallerError::SymlinkNotAllowed(p),
            crate::vault::VaultError::InvalidPath(p) => InstallerError::NotARegularFile(p),
            crate::vault::VaultError::Io(io_err) => InstallerError::Io(io_err),
            other => InstallerError::Io(std::io::Error::other(other.to_string())),
        })?;
    String::from_utf8(bytes)
        .map_err(|e| InstallerError::Io(std::io::Error::new(ErrorKind::InvalidData, e)))
}

fn ensure_target_writable(path: &Path, path_label: &str) -> Result<(), InstallerError> {
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() {
        return Err(InstallerError::SymlinkNotAllowed(path_label.to_string()));
    }
    if meta.permissions().readonly() {
        return Err(InstallerError::ReadOnlyConfig(path_label.to_string()));
    }
    #[cfg(unix)]
    if (meta.permissions().mode() & 0o222) == 0 {
        return Err(InstallerError::ReadOnlyConfig(path_label.to_string()));
    }
    Ok(())
}

/// Resolves the MCP launcher configuration strictly from Tauri's bundled `resources/flowcyto-mcp.cjs`
/// (or local dev workspace / installed `flowcyto-mcp` binary).
/// Security (P0-FC-5): NEVER falls back to unpinned `npx -y ...` and NEVER defaults
/// `workspace_root` to `$HOME` — fails closed with `InstallerError` instead.
pub fn resolve_mcp_launcher(
    resource_dir: Option<&Path>,
    workspace_root: Option<&Path>,
) -> Result<McpLauncherConfig, InstallerError> {
    let effective_root = validate_workspace_root(workspace_root)?;
    resolve_mcp_launcher_inner(resource_dir, &effective_root, true)
}

fn resolve_mcp_launcher_inner(
    resource_dir: Option<&Path>,
    effective_root: &Path,
    allow_dev_fallback: bool,
) -> Result<McpLauncherConfig, InstallerError> {
    let mcp_script = if allow_dev_fallback {
        resolve_bundled_script(
            resource_dir,
            BUNDLED_MCP_FILENAME,
            "packages/mcp-server/dist/index.js",
        )
    } else {
        resource_dir.and_then(|dir| {
            let nested = format!("resources/{BUNDLED_MCP_FILENAME}");
            find_script_in_roots(&[dir.to_path_buf()], &[nested.as_str(), BUNDLED_MCP_FILENAME])
        })
    };
    let cli_script = if allow_dev_fallback {
        resolve_bundled_script(
            resource_dir,
            BUNDLED_CLI_FILENAME,
            "packages/cli/dist/index.js",
        )
    } else {
        resource_dir.and_then(|dir| {
            let nested = format!("resources/{BUNDLED_CLI_FILENAME}");
            find_script_in_roots(&[dir.to_path_buf()], &[nested.as_str(), BUNDLED_CLI_FILENAME])
        })
    };

    let (command, mut args) = if let Some(ref script_path) = mcp_script {
        (find_node_binary(), vec![clean_path_string(script_path)])
    } else if allow_dev_fallback {
        if let Some(installed_bin) = find_in_path("flowcyto-mcp") {
            (clean_path_string(&installed_bin), Vec::new())
        } else {
            return Err(InstallerError::MissingBundledMcpServer);
        }
    } else {
        return Err(InstallerError::MissingBundledMcpServer);
    };

    args.push("--workspace-root".to_string());
    args.push(clean_path_string(effective_root));

    Ok(McpLauncherConfig {
        command,
        args,
        mcp_script,
        cli_script,
        workspace_root: Some(effective_root.to_path_buf()),
    })
}

/// Non-destructively merges `servers.flowcyto` into VS Code's `mcp.json`, preserving all other entries.
pub fn merge_vscode_mcp_config(
    existing: Option<&str>,
    path_label: &str,
    workspace_root: Option<&Path>,
) -> Result<String, InstallerError> {
    let launcher = resolve_mcp_launcher(None, workspace_root)?;
    merge_vscode_mcp_config_with_launcher(existing, path_label, &launcher)
}

pub fn merge_vscode_mcp_config_with_launcher(
    existing: Option<&str>,
    path_label: &str,
    launcher: &McpLauncherConfig,
) -> Result<String, InstallerError> {
    let mut root_obj: Map<String, Value> = match existing {
        Some(raw) if !raw.trim().is_empty() => {
            let cleaned = strip_jsonc(raw);
            let parsed: Value =
                serde_json::from_str(&cleaned).map_err(|source| InstallerError::InvalidJson {
                    path: path_label.to_string(),
                    source,
                })?;
            match parsed {
                Value::Object(map) => map,
                _ => return Err(InstallerError::JsonNotObject(path_label.to_string())),
            }
        }
        _ => Map::new(),
    };

    let servers_entry = root_obj
        .entry("servers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));

    if !servers_entry.is_object() {
        return Err(InstallerError::JsonNotObject(format!(
            "{path_label} (servers)"
        )));
    }

    let servers_map = servers_entry.as_object_mut().unwrap();
    servers_map.insert(
        "flowcyto".to_string(),
        json!({
            "type": "stdio",
            "command": launcher.command,
            "args": launcher.args,
            "env": {
                "FLOWCYTO_WS_PORT": "47831",
                "FLOWCYTO_WS_URL": "ws://127.0.0.1:47831"
            }
        }),
    );

    let mut out = serde_json::to_string_pretty(&Value::Object(root_obj)).map_err(|source| {
        InstallerError::InvalidJson {
            path: path_label.to_string(),
            source,
        }
    })?;
    out.push('\n');
    Ok(out)
}

/// Non-destructively merges `mcpServers.flowcyto` into a JSON object string, preserving all
/// existing top-level keys and all other entries inside `mcpServers`.
pub fn merge_json_mcp_config(
    existing: Option<&str>,
    path_label: &str,
    workspace_root: Option<&Path>,
) -> Result<String, InstallerError> {
    let launcher = resolve_mcp_launcher(None, workspace_root)?;
    merge_json_mcp_config_with_launcher(existing, path_label, &launcher)
}

pub fn merge_json_mcp_config_with_launcher(
    existing: Option<&str>,
    path_label: &str,
    launcher: &McpLauncherConfig,
) -> Result<String, InstallerError> {
    let mut root_obj: Map<String, Value> = match existing {
        Some(raw) if !raw.trim().is_empty() => {
            let cleaned = strip_jsonc(raw);
            let parsed: Value =
                serde_json::from_str(&cleaned).map_err(|source| InstallerError::InvalidJson {
                    path: path_label.to_string(),
                    source,
                })?;
            match parsed {
                Value::Object(map) => map,
                _ => return Err(InstallerError::JsonNotObject(path_label.to_string())),
            }
        }
        _ => Map::new(),
    };

    let servers_entry = root_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));

    if !servers_entry.is_object() {
        return Err(InstallerError::JsonNotObject(format!(
            "{path_label} (mcpServers)"
        )));
    }

    let servers_map = servers_entry.as_object_mut().unwrap();
    servers_map.insert(
        "flowcyto".to_string(),
        json!({
            "command": launcher.command,
            "args": launcher.args,
            "env": {
                "FLOWCYTO_WS_PORT": "47831",
                "FLOWCYTO_WS_URL": "ws://127.0.0.1:47831"
            }
        }),
    );

    let mut out = serde_json::to_string_pretty(&Value::Object(root_obj)).map_err(|source| {
        InstallerError::InvalidJson {
            path: path_label.to_string(),
            source,
        }
    })?;
    out.push('\n');
    Ok(out)
}

/// Non-destructively merges `[mcp_servers.flowcyto]` into a TOML document (OpenAI Codex),
/// preserving all comments, formatting, top-level keys, and other MCP server entries.
pub fn merge_toml_codex_config(
    existing: Option<&str>,
    path_label: &str,
    workspace_root: Option<&Path>,
) -> Result<String, InstallerError> {
    let launcher = resolve_mcp_launcher(None, workspace_root)?;
    merge_toml_codex_config_with_launcher(existing, path_label, &launcher)
}

pub fn merge_toml_codex_config_with_launcher(
    existing: Option<&str>,
    path_label: &str,
    launcher: &McpLauncherConfig,
) -> Result<String, InstallerError> {
    let mut doc: DocumentMut = match existing {
        Some(raw) if !raw.trim().is_empty() => {
            raw.parse::<DocumentMut>()
                .map_err(|source| InstallerError::InvalidToml {
                    path: path_label.to_string(),
                    source,
                })?
        }
        _ => DocumentMut::new(),
    };

    if !doc.contains_key("mcp_servers") {
        let mut servers = Table::new();
        servers.set_implicit(true);
        doc["mcp_servers"] = Item::Table(servers);
    }

    let servers_table = doc
        .get_mut("mcp_servers")
        .and_then(|item| item.as_table_mut())
        .ok_or_else(|| InstallerError::TomlNotTable(path_label.to_string()))?;

    let mut flowcyto = Table::new();
    flowcyto["command"] = toml_edit::value(launcher.command.as_str());
    let mut args = Array::new();
    for arg in &launcher.args {
        args.push(arg.as_str());
    }
    flowcyto["args"] = toml_edit::value(args);

    let mut env_tbl = Table::new();
    env_tbl["FLOWCYTO_WS_PORT"] = toml_edit::value("47831");
    env_tbl["FLOWCYTO_WS_URL"] = toml_edit::value("ws://127.0.0.1:47831");
    flowcyto["env"] = Item::Table(env_tbl);

    servers_table.insert("flowcyto", Item::Table(flowcyto));

    let mut rendered = doc.to_string();
    if !rendered.ends_with('\n') {
        rendered.push('\n');
    }
    Ok(rendered)
}

/// Non-destructively merges a delimited FlowCyto MCP / CLI block into a Markdown file
/// (used for ChatGPT connector instructions and agent docs). Re-running replaces only the
/// `<!-- flowcyto:start --> ... <!-- flowcyto:end -->` region while keeping all user text intact.
pub fn merge_markdown_config(
    existing: Option<&str>,
    workspace_root: Option<&Path>,
) -> Result<String, InstallerError> {
    let launcher = resolve_mcp_launcher(None, workspace_root)?;
    Ok(merge_markdown_config_with_launcher(existing, &launcher))
}

pub fn merge_markdown_config_with_launcher(
    existing: Option<&str>,
    launcher: &McpLauncherConfig,
) -> String {
    let root_flag = launcher
        .workspace_root
        .as_ref()
        .map(|r| format!(" --workspace-root \"{}\"", clean_path_string(r)))
        .unwrap_or_default();
    let mcp_http_cmd = if let Some(ref script) = launcher.mcp_script {
        let script_str = clean_path_string(script);
        format!(
            "\"{}\" \"{}\" --http --port 47832{root_flag}",
            launcher.command, script_str
        )
    } else {
        format!("\"{}\" --http --port 47832{root_flag}", launcher.command)
    };

    let cli_inspect_cmd = if let Some(ref cli) = launcher.cli_script {
        format!(
            "\"{}\" \"{}\" inspect <file.fcs> --json",
            find_node_binary(),
            clean_path_string(cli)
        )
    } else {
        "flowcyto inspect <file.fcs> --json".to_string()
    };

    let section = format!(
        "{MD_START_MARKER}\n\
## FlowCyto Local MCP & CLI Connector\n\n\
- **Streamable HTTP MCP Endpoint**: `http://127.0.0.1:47832/mcp`\n\
- **Start MCP HTTP Server**: `{mcp_http_cmd}`\n\
- **Live Canvas Bridge**: `ws://127.0.0.1:47831` (localhost-only, strict Origin validation)\n\
- **CLI Quickstart**: `{cli_inspect_cmd}`\n\
{MD_END_MARKER}"
    );

    let raw = match existing {
        Some(s) if !s.trim().is_empty() => s,
        _ => return format!("{section}\n"),
    };

    if let (Some(start_idx), Some(end_rel)) = (raw.find(MD_START_MARKER), raw.find(MD_END_MARKER)) {
        if end_rel >= start_idx {
            let after_end = end_rel + MD_END_MARKER.len();
            let prefix = &raw[..start_idx];
            let suffix = &raw[after_end..];
            let mut combined = format!("{prefix}{section}{suffix}");
            if !combined.ends_with('\n') {
                combined.push('\n');
            }
            return combined;
        }
    }

    let trimmed = raw.trim_end();
    format!("{trimmed}\n\n{section}\n")
}

/// Rejects symlinks in any relative subdirectory between `root` and `target`'s parent.
fn ensure_no_symlink_subdirs(root: &Path, target: &Path) -> Result<(), InstallerError> {
    let parent = match target.parent() {
        Some(p) => p,
        None => return Ok(()),
    };
    let rel = match parent.strip_prefix(root) {
        Ok(r) => r,
        Err(_) => return Ok(()),
    };
    let mut cur = root.to_path_buf();
    for comp in rel.components() {
        cur.push(comp);
        match fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(InstallerError::SymlinkNotAllowed(cur.display().to_string()));
                }
                if !meta.file_type().is_dir() {
                    return Err(InstallerError::NotARegularFile(cur.display().to_string()));
                }
            }
            Err(e) if e.kind() == ErrorKind::NotFound => break,
            Err(e) => return Err(InstallerError::Io(e)),
        }
    }
    Ok(())
}

/// Checks `path` using `symlink_metadata` so both live and dangling symlinks are refused.
/// Returns `Ok(true)` if `path` is an existing regular file, `Ok(false)` if it does not exist.
fn check_target_not_symlink(path: &Path) -> Result<bool, InstallerError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(InstallerError::SymlinkNotAllowed(path.display().to_string()));
            }
            if !meta.file_type().is_file() {
                return Err(InstallerError::NotARegularFile(path.display().to_string()));
            }
            Ok(true)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(InstallerError::Io(e)),
    }
}

/// Installs/merges FlowCyto configuration for a single agent target at its standard OS config path.
pub fn install_target(
    target: AgentTarget,
    workspace_root: Option<&Path>,
    dry_run: bool,
) -> Result<InstallReport, InstallerError> {
    let launcher = resolve_mcp_launcher(None, workspace_root)?;
    install_target_inner(target, None, &launcher, dry_run)
}

/// Installs/merges FlowCyto configuration for one or more explicit agent targets at their standard
/// OS config paths. Rejects empty `targets` instead of silently installing all targets.
pub fn install_targets(
    targets: &[AgentTarget],
    workspace_root: Option<&Path>,
    dry_run: bool,
) -> Result<Vec<InstallReport>, InstallerError> {
    install_targets_with_context(targets, None, workspace_root, dry_run)
}

/// Installs/merges FlowCyto configuration using an explicit Tauri `resource_dir` and pinned
/// `workspace_root` (vault directory) so packaged apps write absolute bundled MCP paths.
pub fn install_targets_with_context(
    targets: &[AgentTarget],
    resource_dir: Option<&Path>,
    workspace_root: Option<&Path>,
    dry_run: bool,
) -> Result<Vec<InstallReport>, InstallerError> {
    if targets.is_empty() {
        return Err(InstallerError::EmptyTargets);
    }
    let launcher = resolve_mcp_launcher(resource_dir, workspace_root)?;
    install_targets_inner(targets, None, &launcher, dry_run)
}

#[cfg(test)]
pub(crate) fn install_target_in_dir(
    target: AgentTarget,
    base_dir: &Path,
    dry_run: bool,
) -> Result<InstallReport, InstallerError> {
    let vault = base_dir.join("vault");
    let _ = fs::create_dir_all(&vault);
    let launcher = resolve_mcp_launcher(None, Some(&vault))?;
    install_target_inner(target, Some(base_dir), &launcher, dry_run)
}

#[cfg(test)]
pub(crate) fn install_targets_in_dir(
    targets: &[AgentTarget],
    base_dir: &Path,
    dry_run: bool,
) -> Result<Vec<InstallReport>, InstallerError> {
    if targets.is_empty() {
        return Err(InstallerError::EmptyTargets);
    }
    let vault = base_dir.join("vault");
    let _ = fs::create_dir_all(&vault);
    let launcher = resolve_mcp_launcher(None, Some(&vault))?;
    install_targets_inner(targets, Some(base_dir), &launcher, dry_run)
}

#[cfg(test)]
pub(crate) fn install_targets_in_dir_with_context(
    targets: &[AgentTarget],
    base_dir: &Path,
    resource_dir: Option<&Path>,
    workspace_root: Option<&Path>,
    dry_run: bool,
) -> Result<Vec<InstallReport>, InstallerError> {
    if targets.is_empty() {
        return Err(InstallerError::EmptyTargets);
    }
    let launcher = resolve_mcp_launcher(resource_dir, workspace_root)?;
    install_targets_inner(targets, Some(base_dir), &launcher, dry_run)
}

fn install_target_inner(
    target: AgentTarget,
    base_dir: Option<&Path>,
    launcher: &McpLauncherConfig,
    dry_run: bool,
) -> Result<InstallReport, InstallerError> {
    let (root_dir, path) = target.resolve_root_and_path(base_dir)?;
    let path_label = clean_path_string(&path);

    ensure_no_symlink_subdirs(&root_dir, &path)?;
    let existed = check_target_not_symlink(&path)?;
    if existed && !dry_run {
        ensure_target_writable(&path, &path_label)?;
    }
    let existing_content = if existed {
        Some(read_config_file_nofollow(&path)?)
    } else {
        None
    };

    let format = target.format();
    let merged = match (target, format) {
        (AgentTarget::Vscode, _) => {
            merge_vscode_mcp_config_with_launcher(existing_content.as_deref(), &path_label, launcher)?
        }
        (_, ConfigFormat::Json) => {
            merge_json_mcp_config_with_launcher(existing_content.as_deref(), &path_label, launcher)?
        }
        (_, ConfigFormat::Toml) => {
            merge_toml_codex_config_with_launcher(existing_content.as_deref(), &path_label, launcher)?
        }
        (_, ConfigFormat::Markdown) => {
            merge_markdown_config_with_launcher(existing_content.as_deref(), launcher)
        }
    };

    let mut backup_path_out: Option<String> = None;

    if !dry_run {
        ensure_no_symlink_subdirs(&root_dir, &path)?;
        if let Some(parent) = path.parent() {
            crate::vault::create_dir_all_0700(parent)?;
        }

        if existed {
            ensure_target_writable(&path, &path_label)?;
            let backup_path = create_timestamped_backup(&path)?;
            backup_path_out = Some(clean_path_string(&backup_path));
        }

        write_atomic(&path, merged.as_bytes())?;
    }

    Ok(InstallReport {
        target,
        format,
        config_path: path_label,
        backup_path: backup_path_out,
        created: !existed,
        dry_run,
        command: launcher.command.clone(),
        args: launcher.args.clone(),
    })
}

fn validate_mcp_entry_paths(command: Option<&str>, args: &[String]) -> bool {
    let Some(cmd) = command.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let cmd_path = Path::new(cmd);
    if cmd_path.is_absolute() && !cmd_path.is_file() {
        return false;
    }
    if let Some(first_arg) = args.first().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let arg_path = Path::new(first_arg);
        if arg_path.is_absolute() && !arg_path.is_file() {
            return false;
        }
    }
    true
}

fn inspect_target_status(
    target: AgentTarget,
    base_dir: Option<&Path>,
) -> Result<AgentStatus, InstallerError> {
    let (root_dir, path) = target.resolve_root_and_path(base_dir)?;
    let config_path = clean_path_string(&path);

    if ensure_no_symlink_subdirs(&root_dir, &path).is_err() {
        return Ok(AgentStatus {
            target,
            configured: false,
            config_path,
            command: None,
            mcp_script_valid: false,
        });
    }

    let existed = match check_target_not_symlink(&path) {
        Ok(flag) => flag,
        Err(_) => {
            return Ok(AgentStatus {
                target,
                configured: false,
                config_path,
                command: None,
                mcp_script_valid: false,
            });
        }
    };

    if !existed {
        return Ok(AgentStatus {
            target,
            configured: false,
            config_path,
            command: None,
            mcp_script_valid: false,
        });
    }

    let Ok(raw) = read_config_file_nofollow(&path) else {
        return Ok(AgentStatus {
            target,
            configured: false,
            config_path,
            command: None,
            mcp_script_valid: false,
        });
    };

    match (target, target.format()) {
        (AgentTarget::Vscode, _) => {
            let cleaned = strip_jsonc(&raw);
            let entry = serde_json::from_str::<Value>(&cleaned)
                .ok()
                .and_then(|v| v.get("servers")?.get("flowcyto").cloned());
            let cmd = entry
                .as_ref()
                .and_then(|e| e.get("command")?.as_str())
                .map(|s| s.to_string());
            let args: Vec<String> = entry
                .as_ref()
                .and_then(|e| e.get("args")?.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let configured = cmd.as_deref().is_some_and(|s| !s.trim().is_empty());
            let mcp_script_valid = configured && validate_mcp_entry_paths(cmd.as_deref(), &args);
            Ok(AgentStatus {
                target,
                configured,
                config_path,
                command: cmd,
                mcp_script_valid,
            })
        }
        (_, ConfigFormat::Json) => {
            let cleaned = strip_jsonc(&raw);
            let entry = serde_json::from_str::<Value>(&cleaned)
                .ok()
                .and_then(|v| v.get("mcpServers")?.get("flowcyto").cloned());
            let cmd = entry
                .as_ref()
                .and_then(|e| e.get("command")?.as_str())
                .map(|s| s.to_string());
            let args: Vec<String> = entry
                .as_ref()
                .and_then(|e| e.get("args")?.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let configured = cmd.as_deref().is_some_and(|s| !s.trim().is_empty());
            let mcp_script_valid = configured && validate_mcp_entry_paths(cmd.as_deref(), &args);
            Ok(AgentStatus {
                target,
                configured,
                config_path,
                command: cmd,
                mcp_script_valid,
            })
        }
        (_, ConfigFormat::Toml) => {
            let doc = raw.parse::<DocumentMut>().ok();
            let entry = doc
                .as_ref()
                .and_then(|d| d.get("mcp_servers")?.as_table()?.get("flowcyto")?.as_table());
            let cmd = entry
                .and_then(|t| t.get("command")?.as_str())
                .map(|s| s.to_string());
            let args: Vec<String> = entry
                .and_then(|t| t.get("args")?.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let configured = cmd.as_deref().is_some_and(|s| !s.trim().is_empty());
            let mcp_script_valid = configured && validate_mcp_entry_paths(cmd.as_deref(), &args);
            Ok(AgentStatus {
                target,
                configured,
                config_path,
                command: cmd,
                mcp_script_valid,
            })
        }
        (_, ConfigFormat::Markdown) => {
            let configured = raw.contains(MD_START_MARKER) && raw.contains(MD_END_MARKER);
            Ok(AgentStatus {
                target,
                configured,
                config_path,
                command: None,
                mcp_script_valid: configured,
            })
        }
    }
}

/// Inspects on-disk configuration status for every supported AI client target without mutating files.
pub fn inspect_agent_statuses() -> Result<Vec<AgentStatus>, InstallerError> {
    let mut out = Vec::with_capacity(AgentTarget::all().len());
    for target in AgentTarget::all() {
        out.push(inspect_target_status(target, None)?);
    }
    Ok(out)
}

#[cfg(test)]
pub fn inspect_agent_statuses_in_dir(base_dir: &Path) -> Result<Vec<AgentStatus>, InstallerError> {
    let mut out = Vec::with_capacity(AgentTarget::all().len());
    for target in AgentTarget::all() {
        out.push(inspect_target_status(target, Some(base_dir))?);
    }
    Ok(out)
}

fn install_targets_inner(
    targets: &[AgentTarget],
    base_dir: Option<&Path>,
    launcher: &McpLauncherConfig,
    dry_run: bool,
) -> Result<Vec<InstallReport>, InstallerError> {
    if targets.is_empty() {
        return Err(InstallerError::EmptyTargets);
    }

    let mut reports = Vec::with_capacity(targets.len());
    for &target in targets {
        reports.push(install_target_inner(target, base_dir, launcher, dry_run)?);
    }
    Ok(reports)
}

fn open_private_new_file(path: &Path) -> Result<File, std::io::Error> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
        if crate::vault::UNIX_O_NOFOLLOW_NONBLOCK != 0 {
            opts.custom_flags(crate::vault::UNIX_O_NOFOLLOW_NONBLOCK);
        }
    }
    let file = opts.open(path)?;
    #[cfg(unix)]
    {
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(file)
}

fn create_timestamped_backup(original: &Path) -> Result<PathBuf, InstallerError> {
    // Refuse symlinks (including dangling symlinks) on the original file.
    if !check_target_not_symlink(original)? {
        return Err(InstallerError::Io(std::io::Error::new(
            ErrorKind::NotFound,
            format!("original file not found: {}", original.display()),
        )));
    }

    let stamp = utc_compact_timestamp();
    let file_name = original
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("config");
    let parent = original.parent().unwrap_or_else(|| Path::new("."));

    // Read original bytes once via O_NOFOLLOW | O_NONBLOCK bounded regular-file read.
    let orig_bytes =
        crate::vault::read_bounded_regular_file(original, MAX_INSTALLER_CONFIG_BYTES).map_err(
            |e| match e {
                crate::vault::VaultError::OutsideVault(p) => InstallerError::SymlinkNotAllowed(p),
                crate::vault::VaultError::InvalidPath(p) => InstallerError::NotARegularFile(p),
                crate::vault::VaultError::Io(io_err) => InstallerError::Io(io_err),
                other => InstallerError::Io(std::io::Error::other(other.to_string())),
            },
        )?;

    let mut attempt = 0u32;
    let (backup_path, mut backup_file) = loop {
        let candidate_name = if attempt == 0 {
            format!("{file_name}.{stamp}.bak")
        } else {
            format!("{file_name}.{stamp}.{attempt}.bak")
        };
        let candidate = parent.join(candidate_name);

        // Use symlink_metadata (never .exists()) so dangling symlinks are detected and skipped.
        match fs::symlink_metadata(&candidate) {
            Ok(_) => {
                attempt = attempt
                    .checked_add(1)
                    .ok_or_else(|| InstallerError::Io(std::io::Error::other("backup attempt overflow")))?;
                continue;
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(InstallerError::Io(e)),
        }

        // create_new(true) uses O_CREAT | O_EXCL with 0o600 permissions on Unix,
        // atomically refusing to follow any symlink and keeping user API keys private.
        match open_private_new_file(&candidate) {
            Ok(f) => break (candidate, f),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                attempt = attempt
                    .checked_add(1)
                    .ok_or_else(|| InstallerError::Io(std::io::Error::other("backup attempt overflow")))?;
                continue;
            }
            Err(e) => return Err(InstallerError::Io(e)),
        }
    };

    let res = (|| -> Result<(), std::io::Error> {
        backup_file.write_all(&orig_bytes)?;
        backup_file.flush()?;
        backup_file.sync_all()?;
        Ok(())
    })();
    drop(backup_file);

    if let Err(err) = res {
        let _ = fs::remove_file(&backup_path);
        return Err(InstallerError::Io(err));
    }

    Ok(backup_path)
}

fn write_atomic(target: &Path, bytes: &[u8]) -> Result<(), InstallerError> {
    // Refuse writing if target is a symlink (including dangling symlink) or non-regular file.
    let _ = check_target_not_symlink(target)?;

    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let file_name = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("config");
    let pid = std::process::id();

    let (tmp_path, mut tmp_file) = loop {
        let seq = INSTALL_SEQ.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".{file_name}.{pid}.{seq}.tmp"));
        match fs::symlink_metadata(&candidate) {
            Ok(_) => continue,
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(InstallerError::Io(e)),
        }
        match open_private_new_file(&candidate) {
            Ok(f) => break (candidate, f),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(InstallerError::Io(e)),
        }
    };

    let res = (|| -> Result<(), std::io::Error> {
        tmp_file.write_all(bytes)?;
        tmp_file.flush()?;
        tmp_file.sync_all()?;
        Ok(())
    })();
    drop(tmp_file);

    if let Err(err) = res {
        let _ = fs::remove_file(&tmp_path);
        return Err(InstallerError::Io(err));
    }

    // Re-check target is not a symlink right before rename.
    if let Err(err) = check_target_not_symlink(target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(err) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(InstallerError::Io(err));
    }

    Ok(())
}

fn utc_compact_timestamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;

    // Howard Hinnant's civil-from-days algorithm (UTC).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}{m:02}{d:02}T{hour:02}{min:02}{sec:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn json_merge_preserves_existing_keys_and_creates_timestamped_bak() {
        let dir = tempdir().unwrap();
        let target_path = AgentTarget::ClaudeDesktop.resolve_path_in_dir(dir.path());
        fs::create_dir_all(target_path.parent().unwrap()).unwrap();

        let original = r#"{
  "theme": "dark",
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/data"]
    }
  }
}
"#;
        fs::write(&target_path, original).unwrap();

        let report = install_target_in_dir(AgentTarget::ClaudeDesktop, dir.path(), false).unwrap();
        assert!(!report.created);
        let bak_path = PathBuf::from(report.backup_path.expect("backup must be created"));
        assert!(bak_path.exists());
        assert!(bak_path.to_string_lossy().ends_with(".bak"));
        assert_eq!(fs::read_to_string(&bak_path).unwrap(), original);

        let merged: Value = serde_json::from_str(&fs::read_to_string(&target_path).unwrap()).unwrap();
        assert_eq!(merged["theme"], "dark");
        assert_eq!(merged["mcpServers"]["filesystem"]["command"], "npx");
        let cmd = merged["mcpServers"]["flowcyto"]["command"].as_str().unwrap();
        let args = merged["mcpServers"]["flowcyto"]["args"].as_array().unwrap();
        assert_ne!(cmd, "flowcyto-mcp", "must never write bare flowcyto-mcp command");
        assert!(!args.is_empty(), "MCP launcher args must not be empty");
        assert_eq!(cmd, report.command);
        assert_eq!(
            merged["mcpServers"]["flowcyto"]["env"]["FLOWCYTO_WS_PORT"],
            "47831"
        );
        assert_eq!(
            merged["mcpServers"]["flowcyto"]["env"]["FLOWCYTO_WS_URL"],
            "ws://127.0.0.1:47831"
        );

        #[cfg(unix)]
        {
            let cfg_mode = fs::metadata(&target_path).unwrap().permissions().mode() & 0o777;
            let bak_mode = fs::metadata(&bak_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(cfg_mode, 0o600, "merged config must be 0o600 on Unix");
            assert_eq!(bak_mode, 0o600, "backup config must be 0o600 on Unix");
        }
    }

    #[test]
    fn toml_merge_preserves_comments_and_existing_servers_with_bak() {
        let dir = tempdir().unwrap();
        let target_path = AgentTarget::Codex.resolve_path_in_dir(dir.path());
        fs::create_dir_all(target_path.parent().unwrap()).unwrap();

        let original = r#"# User Codex configuration
model = "gpt-5"

[mcp_servers.github]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-github"]
"#;
        fs::write(&target_path, original).unwrap();

        let report = install_target_in_dir(AgentTarget::Codex, dir.path(), false).unwrap();
        let bak = PathBuf::from(report.backup_path.expect("TOML backup must be created"));
        assert!(bak.exists());
        assert_eq!(fs::read_to_string(&bak).unwrap(), original);

        let updated = fs::read_to_string(&target_path).unwrap();
        assert!(updated.contains("# User Codex configuration"));
        assert!(updated.contains("model = \"gpt-5\""));
        assert!(updated.contains("[mcp_servers.github]"));
        assert!(updated.contains("[mcp_servers.flowcyto]"));
        assert!(!updated.contains("command = \"flowcyto-mcp\""));
        assert!(updated.contains(&format!("command = \"{}\"", report.command)));
        assert!(updated.contains("FLOWCYTO_WS_PORT = \"47831\""));
        assert!(updated.contains("FLOWCYTO_WS_URL = \"ws://127.0.0.1:47831\""));
    }

    #[test]
    fn toml_merge_returns_error_when_mcp_servers_is_not_a_table() {
        let vault = tempdir().unwrap();
        for bad_toml in [
            "mcp_servers = \"not-a-table\"\n",
            "mcp_servers = 42\n",
            "mcp_servers = []\n",
            "mcp_servers = true\n",
        ] {
            let err =
                merge_toml_codex_config(Some(bad_toml), "config.toml", Some(vault.path()))
                    .unwrap_err();
            assert!(
                matches!(err, InstallerError::TomlNotTable(_)),
                "expected TomlNotTable for {bad_toml:?}, got {err:?}"
            );
        }
    }

    #[test]
    fn markdown_merge_is_idempotent_and_preserves_user_notes_with_bak() {
        let dir = tempdir().unwrap();
        let target_path = AgentTarget::Chatgpt.resolve_path_in_dir(dir.path());
        fs::create_dir_all(target_path.parent().unwrap()).unwrap();

        let original = "# My Lab Cytometry Notes\n\nKeep compensation beads at 4C.\n";
        fs::write(&target_path, original).unwrap();

        let r1 = install_target_in_dir(AgentTarget::Chatgpt, dir.path(), false).unwrap();
        assert!(r1.backup_path.is_some());
        let first_pass = fs::read_to_string(&target_path).unwrap();
        assert!(first_pass.contains("# My Lab Cytometry Notes"));
        assert!(first_pass.contains("Keep compensation beads at 4C."));
        assert!(first_pass.contains("http://127.0.0.1:47832/mcp"));

        // Second run must replace in-place without duplicating the FlowCyto block.
        let r2 = install_target_in_dir(AgentTarget::Chatgpt, dir.path(), false).unwrap();
        assert!(r2.backup_path.is_some());
        let second_pass = fs::read_to_string(&target_path).unwrap();
        assert_eq!(second_pass.matches(MD_START_MARKER).count(), 1);
        assert_eq!(second_pass.matches(MD_END_MARKER).count(), 1);
        assert!(second_pass.contains("Keep compensation beads at 4C."));
    }

    #[test]
    fn rejects_empty_targets_and_installs_explicit_five_targets_with_dry_run() {
        let dir = tempdir().unwrap();
        let err = install_targets_in_dir(&[], dir.path(), false).unwrap_err();
        assert!(matches!(err, InstallerError::EmptyTargets));
        let err_dry = install_targets_in_dir(&[], dir.path(), true).unwrap_err();
        assert!(matches!(err_dry, InstallerError::EmptyTargets));

        let all = AgentTarget::all();
        let dry_reports = install_targets_in_dir(&all, dir.path(), true).unwrap();
        assert_eq!(dry_reports.len(), 9);
        for rep in &dry_reports {
            assert!(rep.dry_run);
            assert!(!Path::new(&rep.config_path).exists());
        }

        let live_reports = install_targets_in_dir(&all, dir.path(), false).unwrap();
        assert_eq!(live_reports.len(), 9);
        for rep in &live_reports {
            assert!(rep.created);
            assert!(rep.backup_path.is_none());
            assert!(Path::new(&rep.config_path).exists());
        }

        let vscode_raw = fs::read_to_string(AgentTarget::Vscode.resolve_path_in_dir(dir.path())).unwrap();
        let vscode_val: Value = serde_json::from_str(&vscode_raw).unwrap();
        assert_eq!(vscode_val["servers"]["flowcyto"]["type"], "stdio");
        assert_ne!(vscode_val["servers"]["flowcyto"]["command"], "flowcyto-mcp");
        assert!(!vscode_val["servers"]["flowcyto"]["args"].as_array().unwrap().is_empty());

        // Markdown must never emit unscoped `npx flowcyto`!
        let md_raw = fs::read_to_string(AgentTarget::Chatgpt.resolve_path_in_dir(dir.path())).unwrap();
        assert!(
            !md_raw.contains("npx flowcyto "),
            "Markdown instructions must never reference unscoped 'npx flowcyto'"
        );
    }

    #[test]
    fn resolves_bundled_resource_dir_mcp_script_and_vault_workspace_root() {
        let res_dir = tempdir().unwrap();
        let vault_dir = tempdir().unwrap();
        let cfg_dir = tempdir().unwrap();

        let nested_res = res_dir.path().join("resources");
        fs::create_dir_all(&nested_res).unwrap();
        let mcp_bundle = nested_res.join(BUNDLED_MCP_FILENAME);
        let cli_bundle = nested_res.join(BUNDLED_CLI_FILENAME);
        fs::write(&mcp_bundle, "// bundled mcp").unwrap();
        fs::write(&cli_bundle, "// bundled cli").unwrap();

        let reports = install_targets_in_dir_with_context(
            &[AgentTarget::ClaudeDesktop, AgentTarget::Codex, AgentTarget::Chatgpt],
            cfg_dir.path(),
            Some(res_dir.path()),
            Some(vault_dir.path()),
            false,
        )
        .unwrap();

        let expected_mcp = clean_path_string(&mcp_bundle.canonicalize().unwrap());
        let expected_vault = clean_path_string(vault_dir.path());

        let claude_path = AgentTarget::ClaudeDesktop.resolve_path_in_dir(cfg_dir.path());
        let claude_val: Value =
            serde_json::from_str(&fs::read_to_string(&claude_path).unwrap()).unwrap();
        let cmd = claude_val["mcpServers"]["flowcyto"]["command"].as_str().unwrap();
        assert!(
            cmd == "node" || cmd.ends_with("node") || cmd.ends_with("node.exe"),
            "expected resolved node executable, got {cmd}"
        );
        assert_eq!(
            claude_val["mcpServers"]["flowcyto"]["args"],
            json!([expected_mcp, "--workspace-root", expected_vault])
        );
        assert_eq!(reports[0].args[0], expected_mcp);
        assert_eq!(reports[0].args[1], "--workspace-root");
        assert_eq!(reports[0].args[2], expected_vault);

        let codex_raw =
            fs::read_to_string(AgentTarget::Codex.resolve_path_in_dir(cfg_dir.path())).unwrap();
        assert!(codex_raw.contains(&expected_mcp));
        assert!(codex_raw.contains("--workspace-root"));

        let md_raw =
            fs::read_to_string(AgentTarget::Chatgpt.resolve_path_in_dir(cfg_dir.path())).unwrap();
        assert!(md_raw.contains(&expected_mcp));
        assert!(!md_raw.contains("npx flowcyto "));
    }

    #[test]
    fn refuses_to_overwrite_malformed_json() {
        let dir = tempdir().unwrap();
        let target_path = AgentTarget::Antigravity.resolve_path_in_dir(dir.path());
        fs::create_dir_all(target_path.parent().unwrap()).unwrap();
        fs::write(&target_path, "{ broken json ").unwrap();

        let err = install_target_in_dir(AgentTarget::Antigravity, dir.path(), false).unwrap_err();
        assert!(matches!(err, InstallerError::InvalidJson { .. }));
        assert_eq!(fs::read_to_string(&target_path).unwrap(), "{ broken json ");
    }

    #[cfg(unix)]
    #[test]
    fn refuses_live_and_dangling_symlinks_on_target_parent_and_backup() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let outside = tempdir().unwrap();

        // 1. Live symlink target must be rejected without touching the pointed-to file.
        let outside_file = outside.path().join("victim.json");
        fs::write(&outside_file, r#"{"keep": true}"#).unwrap();
        let claude_path = AgentTarget::ClaudeCode.resolve_path_in_dir(dir.path());
        fs::create_dir_all(claude_path.parent().unwrap()).unwrap();
        symlink(&outside_file, &claude_path).unwrap();

        let err = install_target_in_dir(AgentTarget::ClaudeCode, dir.path(), false).unwrap_err();
        assert!(matches!(err, InstallerError::SymlinkNotAllowed(_)));
        assert_eq!(fs::read_to_string(&outside_file).unwrap(), r#"{"keep": true}"#);

        // 2. Dangling symlink target must be rejected without creating outside target.
        let dangling_outside = outside.path().join("should_not_be_created.toml");
        let codex_path = AgentTarget::Codex.resolve_path_in_dir(dir.path());
        fs::create_dir_all(codex_path.parent().unwrap()).unwrap();
        symlink(&dangling_outside, &codex_path).unwrap();

        let err = install_target_in_dir(AgentTarget::Codex, dir.path(), false).unwrap_err();
        assert!(matches!(err, InstallerError::SymlinkNotAllowed(_)));
        assert!(!dangling_outside.exists());

        // 3. Symlink parent config subdir must be rejected.
        let antigravity_dir = dir.path().join("antigravity");
        symlink(outside.path(), &antigravity_dir).unwrap();
        let err = install_target_in_dir(AgentTarget::Antigravity, dir.path(), false).unwrap_err();
        assert!(matches!(err, InstallerError::SymlinkNotAllowed(_)));

        // 4. Dangling symlink at candidate backup path must NOT be followed by create_timestamped_backup.
        let bak_dir = tempdir().unwrap();
        let orig = bak_dir.path().join("config.json");
        fs::write(&orig, r#"{"original": true}"#).unwrap();
        let stamp = utc_compact_timestamp();
        let dangling_bak_target = outside.path().join("pwned.bak");
        let trap_bak = bak_dir.path().join(format!("config.json.{stamp}.bak"));
        symlink(&dangling_bak_target, &trap_bak).unwrap();

        let actual_bak = create_timestamped_backup(&orig).unwrap();
        assert_ne!(actual_bak, trap_bak);
        assert!(!dangling_bak_target.exists());
        assert_eq!(fs::read_to_string(&actual_bak).unwrap(), r#"{"original": true}"#);
    }

    #[test]
    fn inspects_agent_statuses_across_json_vscode_toml_markdown_and_broken_paths() {
        let dir = tempdir().unwrap();
        let res_dir = tempdir().unwrap();
        let nested_res = res_dir.path().join("resources");
        fs::create_dir_all(&nested_res).unwrap();
        let mcp_bundle = nested_res.join(BUNDLED_MCP_FILENAME);
        fs::write(&mcp_bundle, "// bundled mcp").unwrap();

        let before = inspect_agent_statuses_in_dir(dir.path()).unwrap();
        assert_eq!(before.len(), AgentTarget::all().len());
        assert!(before.iter().all(|s| !s.configured && !s.mcp_script_valid));

        let vault_dir = tempdir().unwrap();
        install_targets_in_dir_with_context(
            &[
                AgentTarget::GeminiCli,
                AgentTarget::ClaudeDesktop,
                AgentTarget::Vscode,
                AgentTarget::Codex,
                AgentTarget::Chatgpt,
            ],
            dir.path(),
            Some(res_dir.path()),
            Some(vault_dir.path()),
            false,
        )
        .unwrap();

        let after = inspect_agent_statuses_in_dir(dir.path()).unwrap();
        for target in [
            AgentTarget::GeminiCli,
            AgentTarget::ClaudeDesktop,
            AgentTarget::Vscode,
            AgentTarget::Codex,
            AgentTarget::Chatgpt,
        ] {
            let st = after.iter().find(|s| s.target == target).unwrap();
            assert!(st.configured, "{target:?} should be configured");
            assert!(st.mcp_script_valid, "{target:?} script path should be valid");
        }
        let cursor = after.iter().find(|s| s.target == AgentTarget::Cursor).unwrap();
        assert!(!cursor.configured);

        // Removing the bundled script flags mcp_script_valid=false while keeping configured=true
        fs::remove_file(&mcp_bundle).unwrap();
        let broken = inspect_agent_statuses_in_dir(dir.path()).unwrap();
        let gemini = broken.iter().find(|s| s.target == AgentTarget::GeminiCli).unwrap();
        assert!(gemini.configured);
        assert!(!gemini.mcp_script_valid);
    }

    #[test]
    fn p0_fc_5_fails_closed_without_bundled_binary_and_rejects_root_or_home_workspace() {
        let empty_res = tempdir().unwrap();
        let valid_vault = tempdir().unwrap();

        // 1. Missing bundled binary must fail closed (never fall back to unpinned npx)
        let missing_err =
            resolve_mcp_launcher_inner(Some(empty_res.path()), valid_vault.path(), false)
                .unwrap_err();
        assert!(matches!(missing_err, InstallerError::MissingBundledMcpServer));

        // 2. Missing workspace_root, filesystem root (/), and $HOME must all be rejected
        assert!(matches!(
            validate_workspace_root(None),
            Err(InstallerError::InvalidWorkspaceRoot(_))
        ));
        #[cfg(unix)]
        assert!(matches!(
            validate_workspace_root(Some(Path::new("/"))),
            Err(InstallerError::InvalidWorkspaceRoot(_))
        ));
        if let Some(home) = home_dir() {
            assert!(matches!(
                validate_workspace_root(Some(&home)),
                Err(InstallerError::InvalidWorkspaceRoot(_))
            ));
        }

        // 3. Markdown output must never contain unpinned `npx -y`
        let launcher = McpLauncherConfig {
            command: "/usr/local/bin/flowcyto-mcp".to_string(),
            args: vec!["--workspace-root".to_string(), clean_path_string(valid_vault.path())],
            mcp_script: None,
            cli_script: None,
            workspace_root: Some(valid_vault.path().to_path_buf()),
        };
        let md = merge_markdown_config_with_launcher(None, &launcher);
        assert!(!md.contains("npx"), "Markdown must never emit unpinned npx: {md}");
    }

    #[test]
    fn loop7_installer_jsonc_readonly_antigravity_path_and_forbidden_roots() {
        let dir = tempdir().unwrap();
        let vault = dir.path().join("vault");
        fs::create_dir_all(&vault).unwrap();
        let launcher = McpLauncherConfig {
            command: "/usr/local/bin/node".to_string(),
            args: vec![
                "/app/flowcyto-mcp.cjs".to_string(),
                "--workspace-root".to_string(),
                clean_path_string(&vault),
            ],
            mcp_script: Some(PathBuf::from("/app/flowcyto-mcp.cjs")),
            cli_script: None,
            workspace_root: Some(vault.clone()),
        };

        // 1. JSONC comments + trailing commas + URL strings with // merge cleanly
        let jsonc = r#"{
  // User VS Code / Cursor comments
  "mcpServers": {
    /* keep existing entry */
    "other": {
      "command": "node",
      "url": "http://127.0.0.1:8080",
    },
  },
}"#;
        let merged = merge_json_mcp_config_with_launcher(Some(jsonc), "mcp.json", &launcher).unwrap();
        let parsed: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(parsed["mcpServers"]["other"]["url"], "http://127.0.0.1:8080");
        assert_eq!(parsed["mcpServers"]["flowcyto"]["command"], "/usr/local/bin/node");

        // 2. Antigravity resolves to ~/.gemini/config/mcp_config.json
        if let Ok(agy_path) = AgentTarget::Antigravity.resolve_path() {
            let norm = agy_path.to_string_lossy().replace('\\', "/");
            assert!(
                norm.ends_with("/.gemini/config/mcp_config.json"),
                "expected ~/.gemini/config/mcp_config.json, got {norm}"
            );
        }

        // 3. Forbidden roots (/tmp, /etc, ~/.ssh, ~/.config) rejected by validate_workspace_root
        for bad in ["/tmp", "/etc"] {
            assert!(matches!(
                validate_workspace_root(Some(Path::new(bad))),
                Err(InstallerError::InvalidWorkspaceRoot(_))
            ));
        }
        if let Some(home) = home_dir() {
            for sub in [".ssh", ".aws", ".gnupg", ".config"] {
                assert!(matches!(
                    validate_workspace_root(Some(&home.join(sub))),
                    Err(InstallerError::InvalidWorkspaceRoot(_))
                ));
            }
        }

        // 4. 0444 read-only config file refused BEFORE creating any .bak file
        #[cfg(unix)]
        {
            let target_path = AgentTarget::Cursor.resolve_path_in_dir(dir.path());
            fs::create_dir_all(target_path.parent().unwrap()).unwrap();
            let orig = "{\"mcpServers\":{\"locked\":{\"command\":\"x\"}}}\n";
            fs::write(&target_path, orig).unwrap();
            fs::set_permissions(&target_path, fs::Permissions::from_mode(0o444)).unwrap();

            let res = install_target_in_dir(AgentTarget::Cursor, dir.path(), false);
            // Restore permissions immediately for TempDir cleanup
            let _ = fs::set_permissions(&target_path, fs::Permissions::from_mode(0o600));
            assert!(matches!(res, Err(InstallerError::ReadOnlyConfig(_))));
            assert_eq!(fs::read_to_string(&target_path).unwrap(), orig);
            let baks: Vec<_> = fs::read_dir(target_path.parent().unwrap())
                .unwrap()
                .filter_map(|e| e.ok())
                .filter(|e| e.file_name().to_string_lossy().ends_with(".bak"))
                .collect();
            assert!(baks.is_empty(), "read-only refusal must not leave .bak files");
        }
    }
}
