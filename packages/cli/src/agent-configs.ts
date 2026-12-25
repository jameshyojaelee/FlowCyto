import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type AgentTarget =
  | 'claude-code'
  | 'claude-desktop'
  | 'codex'
  | 'antigravity'
  | 'chatgpt'
  | 'cursor'
  | 'windsurf'
  | 'gemini-cli'
  | 'vscode';

export const ALL_AGENT_TARGETS: readonly AgentTarget[] = [
  'claude-code',
  'claude-desktop',
  'codex',
  'antigravity',
  'chatgpt',
  'cursor',
  'windsurf',
  'gemini-cli',
  'vscode',
];

export interface InstallAgentFileResult {
  target: AgentTarget;
  configPath: string;
  backupPath?: string;
  action: 'created' | 'updated' | 'dry-run';
  format: 'json' | 'toml' | 'markdown';
  command?: string;
  args?: string[];
  warning?: string;
}

export interface McpLaunchSpec {
  command: string;
  args: string[];
  workspaceRoot: string;
  warning?: string;
}

function timestampSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function assertNotSymlink(filePath: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to operate on symbolic link: "${filePath}"`);
    }
    return st;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function ensureNoSymlinkSubdirs(rootDir: string, targetPath: string): void {
  const root = path.resolve(rootDir);
  const parent = path.dirname(path.resolve(targetPath));
  const rel = path.relative(root, parent);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return;
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to traverse symbolic link directory: "${cur}"`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Expected directory at "${cur}"`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break;
      throw err;
    }
  }
}

function readRegularFileNoFollow(filePath: string): Buffer {
  const st = assertNotSymlink(filePath);
  if (!st || !st.isFile()) {
    throw new Error(`Expected regular file at "${filePath}"`);
  }
  const oNoFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const oNonBlock = typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | oNoFollow | oNonBlock);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Refusing to read non-regular file: "${filePath}"`);
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function assertWritableFile0444Guard(filePath: string, st: fs.Stats): void {
  if (process.platform !== 'win32' && (st.mode & 0o222) === 0) {
    throw new Error(`READ_ONLY_REFUSED: Target file is read-only (mode ${(st.mode & 0o777).toString(8)}): "${filePath}"`);
  }
  fs.accessSync(filePath, fs.constants.W_OK);
}

function ensurePrivateDir0700(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to operate inside symlink or non-directory "${dirPath}"`);
  }
}

function atomicWrite(filePath: string, content: string, mode = 0o600): void {
  const existingStat = assertNotSymlink(filePath);
  if (existingStat) {
    if (!existingStat.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file "${filePath}"`);
    }
    // Respect read-only permissions (e.g. 0444) instead of silently bypassing via rename.
    assertWritableFile0444Guard(filePath, existingStat);
  }
  const parentDir = path.dirname(filePath);
  ensurePrivateDir0700(parentDir);
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${rand}.tmp`;
  const oNoFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | oNoFollow;
  let fd = -1;
  try {
    fd = fs.openSync(tmpPath, flags, mode);
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, mode);
    }
    const buf = Buffer.from(content, 'utf8');
    fs.writeSync(fd, buf, 0, buf.byteLength, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    assertNotSymlink(filePath);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function backupIfExists(filePath: string): string | undefined {
  const st = assertNotSymlink(filePath);
  if (!st) return undefined;
  assertWritableFile0444Guard(filePath, st);
  fs.accessSync(path.dirname(filePath), fs.constants.W_OK);
  const rand = crypto.randomBytes(4).toString('hex');
  const bak = `${filePath}.${timestampSlug()}.${rand}.bak`;
  const data = readRegularFileNoFollow(filePath);
  const oNoFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | oNoFollow;
  const fd = fs.openSync(bak, flags, 0o600);
  try {
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
    fs.writeSync(fd, data, 0, data.byteLength, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return bak;
}

export function validateSafeWorkspaceRoot(rawRoot: string, homeDir = os.homedir()): string {
  const trimmed = rawRoot.trim();
  if (!trimmed) {
    throw new Error('FORBIDDEN_WORKSPACE_ROOT: Workspace root must not be empty');
  }
  const resolved = path.resolve(trimmed);
  const homeResolved = path.resolve(homeDir);
  const tmpResolved = path.resolve(os.tmpdir());
  let realCandidate = resolved;
  try {
    if (fs.existsSync(resolved)) {
      const lst = fs.lstatSync(resolved);
      if (lst.isSymbolicLink()) {
        throw new Error(`FORBIDDEN_WORKSPACE_ROOT: Workspace root must not be a symbolic link ("${resolved}")`);
      }
      realCandidate = fs.realpathSync(resolved);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('FORBIDDEN_WORKSPACE_ROOT:')) throw err;
  }
  let realHome = homeResolved;
  try {
    if (fs.existsSync(homeResolved)) realHome = fs.realpathSync(homeResolved);
  } catch {
    // ignore
  }
  let realTmp = tmpResolved;
  try {
    if (fs.existsSync(tmpResolved)) realTmp = fs.realpathSync(tmpResolved);
  } catch {
    // ignore
  }

  for (const cand of [resolved, realCandidate]) {
    const parsed = path.parse(cand);
    if (cand === parsed.root) {
      throw new Error(`FORBIDDEN_WORKSPACE_ROOT: Refusing filesystem root "${cand}" as MCP workspace root`);
    }
    if (cand === homeResolved || cand === realHome) {
      throw new Error(
        `FORBIDDEN_WORKSPACE_ROOT: Refusing full user home directory "${cand}" as MCP workspace root; use a dedicated subdirectory such as ~/OSI-Vault`,
      );
    }
    if (
      cand === '/tmp' ||
      cand === '/private/tmp' ||
      cand === tmpResolved ||
      cand === realTmp ||
      cand === '/etc' ||
      cand === '/private/etc' ||
      cand === '/var' ||
      cand === '/private/var' ||
      cand === '/usr' ||
      cand === '/System' ||
      cand.startsWith('/etc/') ||
      cand.startsWith('/private/etc/')
    ) {
      throw new Error(`FORBIDDEN_WORKSPACE_ROOT: Refusing system/shared root "${cand}" as MCP workspace root`);
    }
    for (const sensitiveSub of ['.ssh', '.aws', '.gnupg', '.config', '.kube']) {
      for (const h of [homeResolved, realHome]) {
        const subRoot = path.join(h, sensitiveSub);
        if (cand === subRoot || cand.startsWith(subRoot + path.sep)) {
          throw new Error(
            `FORBIDDEN_WORKSPACE_ROOT: Refusing sensitive credential/config directory "${cand}" as MCP workspace root`,
          );
        }
      }
    }
  }
  return resolved;
}

/**
 * Resolve an executable absolute MCP server launch specification (`node` + resolved
 * `@flowcyto/mcp-server` entrypoint + `['--workspace-root', resolvedRoot]`) so GUI hosts
 * (Claude Desktop, Cursor, Windsurf, VS Code, Antigravity) and Windows never fail with ENOENT
 * or `cwd = "/"`.
 */
export function resolveMcpLaunchSpec(options: {
  workspaceRoot?: string;
  mcpBin?: string;
  homeDir?: string;
} = {}): McpLaunchSpec {
  const home = options.homeDir ?? os.homedir();
  const workspaceRoot = validateSafeWorkspaceRoot(
    options.workspaceRoot && options.workspaceRoot.trim().length > 0
      ? options.workspaceRoot
      : path.join(home, 'OSI-Vault'),
    home,
  );

  if (options.mcpBin && options.mcpBin.trim().length > 0) {
    const rawBin = options.mcpBin.trim();
    if (/\.(?:c|m)?js$/i.test(rawBin)) {
      const resolvedScript = path.resolve(rawBin);
      return {
        command: process.execPath,
        args: [resolvedScript, '--workspace-root', workspaceRoot],
        workspaceRoot,
      };
    }
    return {
      command: rawBin,
      args: ['--workspace-root', workspaceRoot],
      workspaceRoot,
    };
  }

  let mcpEntrypoint: string | undefined;
  try {
    const req = createRequire(import.meta.url);
    const resolved = req.resolve('@flowcyto/mcp-server');
    mcpEntrypoint = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
  } catch {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const siblingBundled = path.resolve(here, 'flowcyto-mcp.cjs');
    const siblingDist = path.resolve(here, '../../mcp-server/dist/index.js');
    if (fs.existsSync(siblingBundled)) {
      mcpEntrypoint = fs.realpathSync(siblingBundled);
    } else if (fs.existsSync(siblingDist)) {
      mcpEntrypoint = fs.realpathSync(siblingDist);
    }
  }

  if (mcpEntrypoint) {
    const isEphemeralNpx =
      mcpEntrypoint.includes(`${path.sep}_npx${path.sep}`) ||
      mcpEntrypoint.includes('/_npx/');
    return {
      command: process.execPath,
      args: [mcpEntrypoint, '--workspace-root', workspaceRoot],
      workspaceRoot,
      ...(isEphemeralNpx
        ? {
            warning:
              'Resolved @flowcyto/mcp-server inside an ephemeral _npx cache; install globally or pass --mcp-bin for persistent agent configs.',
          }
        : {}),
    };
  }

  // Fallback to invoking the CLI binary's `mcp` subcommand with absolute Node binary
  const here = path.dirname(fileURLToPath(import.meta.url));
  const cliEntry = path.resolve(here, 'index.js');
  return {
    command: process.execPath,
    args: [cliEntry, 'mcp', '--workspace-root', workspaceRoot],
    workspaceRoot,
  };
}

function defaultTargetRootAndPath(
  target: AgentTarget,
  configDirOverride?: string,
): { rootDir: string; configPath: string } {
  const home = os.homedir();
  if (configDirOverride) {
    const base = path.resolve(configDirOverride);
    switch (target) {
      case 'claude-code':
        return { rootDir: base, configPath: path.join(base, 'claude-code', 'mcp.json') };
      case 'claude-desktop':
        return {
          rootDir: base,
          configPath: path.join(base, 'claude-desktop', 'claude_desktop_config.json'),
        };
      case 'codex':
        return { rootDir: base, configPath: path.join(base, 'codex', 'config.toml') };
      case 'antigravity':
        return { rootDir: base, configPath: path.join(base, 'antigravity', 'mcp_config.json') };
      case 'chatgpt':
        return { rootDir: base, configPath: path.join(base, 'chatgpt', 'flowcyto_connector.md') };
      case 'cursor':
        return { rootDir: base, configPath: path.join(base, 'cursor', 'mcp.json') };
      case 'windsurf':
        return { rootDir: base, configPath: path.join(base, 'windsurf', 'mcp_config.json') };
      case 'gemini-cli':
        return { rootDir: base, configPath: path.join(base, 'gemini-cli', 'settings.json') };
      case 'vscode':
        return { rootDir: base, configPath: path.join(base, 'vscode', 'mcp.json') };
    }
  }

  const platform = process.platform;
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const winAppData =
    process.env.APPDATA && process.env.APPDATA.trim().length > 0
      ? process.env.APPDATA
      : path.join(home, 'AppData', 'Roaming');

  switch (target) {
    case 'claude-code':
      return { rootDir: home, configPath: path.join(home, '.claude.json') };
    case 'claude-desktop':
      if (platform === 'darwin') {
        return {
          rootDir: home,
          configPath: path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
        };
      }
      if (platform === 'win32') {
        return {
          rootDir: winAppData,
          configPath: path.join(winAppData, 'Claude', 'claude_desktop_config.json'),
        };
      }
      return {
        rootDir: xdgConfig,
        configPath: path.join(xdgConfig, 'Claude', 'claude_desktop_config.json'),
      };
    case 'codex': {
      const codexHome =
        process.env.CODEX_HOME && process.env.CODEX_HOME.trim().length > 0
          ? path.resolve(process.env.CODEX_HOME)
          : path.join(home, '.codex');
      return { rootDir: path.dirname(codexHome), configPath: path.join(codexHome, 'config.toml') };
    }
    case 'antigravity':
      return {
        rootDir: home,
        configPath: path.join(home, '.gemini', 'config', 'mcp_config.json'),
      };
    case 'chatgpt':
      return {
        rootDir: xdgConfig,
        configPath: path.join(xdgConfig, 'flowcyto', 'chatgpt_connector.md'),
      };
    case 'cursor':
      return { rootDir: home, configPath: path.join(home, '.cursor', 'mcp.json') };
    case 'windsurf':
      return { rootDir: home, configPath: path.join(home, '.codeium', 'windsurf', 'mcp_config.json') };
    case 'gemini-cli':
      return { rootDir: home, configPath: path.join(home, '.gemini', 'settings.json') };
    case 'vscode':
      if (platform === 'darwin') {
        return {
          rootDir: home,
          configPath: path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json'),
        };
      }
      if (platform === 'win32') {
        return {
          rootDir: winAppData,
          configPath: path.join(winAppData, 'Code', 'User', 'mcp.json'),
        };
      }
      return {
        rootDir: xdgConfig,
        configPath: path.join(xdgConfig, 'Code', 'User', 'mcp.json'),
      };
  }
}

/**
 * Strip `//` line comments, `/* ... *\/` block comments, and trailing commas outside string
 * literals so VS Code / Cursor / Windsurf JSONC config files parse cleanly.
 */
function parseJsoncObject(raw: string): Record<string, unknown> {
  let stripped = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; ) {
    const ch = raw[i];
    if (inString) {
      stripped += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
      i++;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i < raw.length) {
        if (raw[i] === '*' && raw[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error('Malformed JSONC: unclosed block comment');
      }
      continue;
    }
    stripped += ch;
    i++;
  }

  // Remove trailing commas before `}` or `]` outside strings
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j])) j++;
      if (stripped[j] === '}' || stripped[j] === ']') {
        continue;
      }
    }
    cleaned += ch;
  }

  const parsed: unknown = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Existing JSON config root must be an object');
  }
  return parsed as Record<string, unknown>;
}

/** Non-destructively merge `mcpServers.flowcyto` into a JSON/JSONC config file, preserving all existing keys. */
function mergeJsonMcpConfig(existingContent: string | null, launch: McpLaunchSpec): string {
  let obj: Record<string, unknown> = {};
  if (existingContent !== null && existingContent.trim().length > 0) {
    obj = parseJsoncObject(existingContent);
  }
  if (
    obj.mcpServers !== undefined &&
    (!obj.mcpServers || typeof obj.mcpServers !== 'object' || Array.isArray(obj.mcpServers))
  ) {
    throw new Error('Existing JSON config "mcpServers" field must be an object');
  }
  const existingServers = (obj.mcpServers as Record<string, unknown> | undefined) ?? {};

  obj.mcpServers = {
    ...existingServers,
    flowcyto: {
      command: launch.command,
      args: [...launch.args],
      env: {
        FLOWCYTO_WS_PORT: '47831',
        FLOWCYTO_WS_URL: 'ws://127.0.0.1:47831',
      },
    },
  };
  return JSON.stringify(obj, null, 2) + '\n';
}

/** Non-destructively merge `servers.flowcyto` into VS Code's User `mcp.json` (JSONC-aware). */
function mergeVsCodeMcpConfig(existingContent: string | null, launch: McpLaunchSpec): string {
  let obj: Record<string, unknown> = {};
  if (existingContent !== null && existingContent.trim().length > 0) {
    obj = parseJsoncObject(existingContent);
  }
  if (
    obj.servers !== undefined &&
    (!obj.servers || typeof obj.servers !== 'object' || Array.isArray(obj.servers))
  ) {
    throw new Error('Existing VS Code mcp.json "servers" field must be an object');
  }
  const existingServers = (obj.servers as Record<string, unknown> | undefined) ?? {};

  obj.servers = {
    ...existingServers,
    flowcyto: {
      type: 'stdio',
      command: launch.command,
      args: [...launch.args],
      env: {
        FLOWCYTO_WS_PORT: '47831',
        FLOWCYTO_WS_URL: 'ws://127.0.0.1:47831',
      },
    },
  };
  return JSON.stringify(obj, null, 2) + '\n';
}

/** Strip trailing TOML `#` comment while respecting basic (`"..."`) and literal (`'...'`) strings. */
function stripTomlComment(line: string): string {
  let inQuote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      if (inQuote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (inQuote === '"' && ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '#') {
      return line.slice(0, i).trim();
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    }
  }
  return line.trim();
}

/** Find end position after closing 3..5 consecutive quote delimiter in TOML multiline string. */
function findMultilineQuoteClose(raw: string, start: number, quoteChar: '"' | "'"): number {
  let escaped = false;
  for (let j = start; j < raw.length; j++) {
    if (quoteChar === '"') {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (raw[j] === '\\') {
        escaped = true;
        continue;
      }
    }
    if (raw[j] === quoteChar) {
      let runEnd = j;
      while (runEnd < raw.length && raw[runEnd] === quoteChar) runEnd++;
      const runLen = runEnd - j;
      if (runLen >= 3) {
        // TOML allows 1 or 2 quotes immediately before the closing triple-quote (4 or 5 total quotes)
        return Math.min(runEnd, j + 5);
      }
      j = runEnd - 1;
    }
  }
  return -1;
}

interface TomlLineState {
  multiline: '"""' | "'''" | null;
  bracketDepth: number;
}

/** Validate basic TOML structural integrity before merging so malformed files or conflicting keys are rejected. */
function validateTomlStructure(content: string): void {
  const lines = content.split(/\r?\n/);
  let bracketDepth = 0;
  let multilineQuote: '"""' | "'''" | null = null;
  let currentSection = '';

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    let pos = 0;

    if (multilineQuote !== null) {
      const q = multilineQuote[0] as '"' | "'";
      const closedAt = findMultilineQuoteClose(raw, 0, q);
      if (closedAt < 0) continue;
      pos = closedAt;
      multilineQuote = null;
    }

    if (pos === 0) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      if (bracketDepth === 0 && trimmed.startsWith('[')) {
        const noComment = stripTomlComment(trimmed);
        if (
          (noComment.startsWith('[[') && !noComment.endsWith(']]')) ||
          (!noComment.startsWith('[[') && !noComment.endsWith(']'))
        ) {
          throw new Error(`Malformed TOML table header at line ${i + 1}`);
        }
        currentSection = noComment
          .replace(/^\[+|\]+$/g, '')
          .split('.')
          .map((p) => p.trim().replace(/^["']|["']$/g, ''))
          .join('.');
        continue;
      }

      if (bracketDepth === 0) {
        if (
          (!currentSection &&
            /^(?:mcp_servers|"mcp_servers"|'mcp_servers')(?:\s*=|\s*\.\s*(?:flowcyto|"flowcyto"|'flowcyto')(?:\s*=|\s*\.))/.test(
              trimmed,
            )) ||
          (currentSection === 'mcp_servers' &&
            /^(?:flowcyto|"flowcyto"|'flowcyto')(?:\s*=|\s*\.)/.test(trimmed))
        ) {
          throw new Error(
            `Invalid TOML at line ${i + 1}: conflicting inline/dotted "mcp_servers.flowcyto" definition (expected [mcp_servers.flowcyto] table)`,
          );
        }
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx < 0) {
          throw new Error(`Malformed TOML line ${i + 1}: expected key = value or [table]`);
        }
      }
    }

    let inSingleQuote: '"' | "'" | null = null;
    let esc = false;
    for (let j = pos; j < raw.length; ) {
      const ch = raw[j];
      if (multilineQuote !== null) {
        const q = multilineQuote[0] as '"' | "'";
        const closedAt = findMultilineQuoteClose(raw, j, q);
        if (closedAt < 0) break;
        multilineQuote = null;
        j = closedAt;
        continue;
      }

      if (inSingleQuote !== null) {
        if (inSingleQuote === '"' && esc) {
          esc = false;
          j++;
          continue;
        }
        if (inSingleQuote === '"' && ch === '\\') {
          esc = true;
          j++;
          continue;
        }
        if (ch === inSingleQuote) {
          inSingleQuote = null;
        }
        j++;
        continue;
      }

      if (ch === '#') break;
      if (raw.startsWith('"""', j)) {
        multilineQuote = '"""';
        j += 3;
        continue;
      }
      if (raw.startsWith("'''", j)) {
        multilineQuote = "'''";
        j += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inSingleQuote = ch;
        j++;
        continue;
      }
      if (ch === '[' || ch === '{') bracketDepth++;
      else if (ch === ']' || ch === '}') bracketDepth = Math.max(0, bracketDepth - 1);
      j++;
    }
    if (inSingleQuote !== null) {
      throw new Error(`Malformed TOML at line ${i + 1}: unclosed string literal`);
    }
  }

  if (multilineQuote !== null || bracketDepth !== 0) {
    throw new Error('Malformed TOML: unclosed multiline string or bracket/brace');
  }
}

function advanceTomlLineState(line: string, state: TomlLineState): TomlLineState {
  let multiline = state.multiline;
  let bracketDepth = state.bracketDepth;
  let inSingle: '"' | "'" | null = null;
  let esc = false;
  let j = 0;

  if (multiline !== null) {
    const q = multiline[0] as '"' | "'";
    const closedAt = findMultilineQuoteClose(line, 0, q);
    if (closedAt < 0) return { multiline, bracketDepth };
    multiline = null;
    j = closedAt;
  }

  // Skip table header line bracket tracking when at top level
  if (j === 0 && bracketDepth === 0 && line.trim().startsWith('[')) {
    return { multiline: null, bracketDepth: 0 };
  }

  for (; j < line.length; ) {
    const ch = line[j];
    if (multiline !== null) {
      const q = multiline[0] as '"' | "'";
      const closedAt = findMultilineQuoteClose(line, j, q);
      if (closedAt < 0) break;
      multiline = null;
      j = closedAt;
      continue;
    }
    if (inSingle !== null) {
      if (inSingle === '"' && esc) {
        esc = false;
        j++;
        continue;
      }
      if (inSingle === '"' && ch === '\\') {
        esc = true;
        j++;
        continue;
      }
      if (ch === inSingle) inSingle = null;
      j++;
      continue;
    }
    if (ch === '#') break;
    if (line.startsWith('"""', j)) {
      multiline = '"""';
      j += 3;
      continue;
    }
    if (line.startsWith("'''", j)) {
      multiline = "'''";
      j += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inSingle = ch;
      j++;
      continue;
    }
    if (ch === '[' || ch === '{') bracketDepth++;
    else if (ch === ']' || ch === '}') bracketDepth = Math.max(0, bracketDepth - 1);
    j++;
  }
  return { multiline, bracketDepth };
}

function parseTomlHeaderSegments(innerHeader: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let esc = false;
  for (let i = 0; i < innerHeader.length; i++) {
    const ch = innerHeader[i];
    if (quote !== null) {
      if (quote === '"' && esc) {
        cur += ch;
        esc = false;
        continue;
      }
      if (quote === '"' && ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '.') {
      segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  segments.push(cur.trim());
  return segments;
}

/** Non-destructively merge `[mcp_servers.flowcyto]` into a TOML config file preserving existing comments & tables. */
function mergeCodexTomlConfig(existingContent: string | null, launch: McpLaunchSpec): string {
  const argsToml = `[${launch.args.map((a) => JSON.stringify(a)).join(', ')}]`;
  const blockLines = [
    '[mcp_servers.flowcyto]',
    `command = ${JSON.stringify(launch.command)}`,
    `args = ${argsToml}`,
    '',
    '[mcp_servers.flowcyto.env]',
    'FLOWCYTO_WS_PORT = "47831"',
    'FLOWCYTO_WS_URL = "ws://127.0.0.1:47831"',
    '',
  ];
  const block = blockLines.join('\n');

  if (!existingContent || existingContent.trim().length === 0) {
    return `# FlowCyto MCP server configuration for OpenAI Codex\n${block}`;
  }

  validateTomlStructure(existingContent);

  const lines = existingContent.split(/\r?\n/);
  const outLines: string[] = [];
  let state: TomlLineState = { multiline: null, bracketDepth: 0 };
  let skippingSection: 'flowcyto' | 'env' | null = null;
  let insertedBlock = false;

  for (const line of lines) {
    if (state.multiline === null && state.bracketDepth === 0) {
      const trimmed = line.trim();
      if (trimmed.startsWith('[')) {
        const header = stripTomlComment(trimmed);
        if (header.startsWith('[') && !header.startsWith('[[') && header.endsWith(']')) {
          const segs = parseTomlHeaderSegments(header.slice(1, -1));
          const isExactFlowcyto =
            segs.length === 2 && segs[0] === 'mcp_servers' && segs[1] === 'flowcyto';
          const isFlowcytoSubtable =
            segs.length >= 3 && segs[0] === 'mcp_servers' && segs[1] === 'flowcyto';
          if (isExactFlowcyto) {
            skippingSection = 'flowcyto';
            if (!insertedBlock) {
              outLines.push(...blockLines);
              insertedBlock = true;
            }
            state = advanceTomlLineState(line, state);
            continue;
          }
          if (isFlowcytoSubtable) {
            skippingSection = 'env';
            state = advanceTomlLineState(line, state);
            continue;
          }
          skippingSection = null;
        } else if (header.startsWith('[[')) {
          skippingSection = null;
        }
      }
    }

    state = advanceTomlLineState(line, state);
    if (skippingSection !== null) {
      continue;
    }
    outLines.push(line);
  }

  if (insertedBlock) {
    return outLines.join('\n').trimEnd() + '\n';
  }
  const joined = outLines.join('\n').trimEnd();
  return joined ? `${joined}\n\n${block}` : block;
}

/** Non-destructively merge a managed FlowCyto connector block into a Markdown guide for ChatGPT MCP. */
function mergeChatGptMarkdownConfig(existingContent: string | null, launch: McpLaunchSpec): string {
  const startMarker = '<!-- flowcyto:mcp:start -->';
  const endMarker = '<!-- flowcyto:mcp:end -->';
  const block = [
    startMarker,
    '## FlowCyto Local MCP Connector (ChatGPT Desktop / Streamable HTTP)',
    '',
    'Start the local Streamable HTTP MCP endpoint with a Bearer token:',
    '',
    '```bash',
    'export FLOWCYTO_MCP_TOKEN="replace-with-a-random-secret"',
    `flowcyto mcp --http --port 47832 --token "$FLOWCYTO_MCP_TOKEN" --workspace-root ${JSON.stringify(launch.workspaceRoot)}`,
    '```',
    '',
    '- **Endpoint URL**: `http://127.0.0.1:47832/mcp`',
    '- **Health Check**: `http://127.0.0.1:47832/health`',
    '- **Canvas WS Bridge**: `ws://127.0.0.1:47831` *(Desktop App or local `npm run dev:web` Studio)*',
    endMarker,
  ].join('\n');

  if (!existingContent || existingContent.trim().length === 0) {
    return block + '\n';
  }
  const regex = new RegExp(`${startMarker}[\\s\\S]*?${endMarker}`, 'm');
  if (regex.test(existingContent)) {
    return existingContent.replace(regex, block).trimEnd() + '\n';
  }
  return existingContent.trimEnd() + '\n\n' + block + '\n';
}

export function installAgentConfigs(options: {
  targets: readonly AgentTarget[];
  dryRun?: boolean;
  configDir?: string;
  workspaceRoot?: string;
  mcpBin?: string;
}): InstallAgentFileResult[] {
  const launch = resolveMcpLaunchSpec({
    workspaceRoot: options.workspaceRoot,
    mcpBin: options.mcpBin,
  });

  // Phase 1: Pre-validate and plan all targets before mutating any file (prevents partial writes on --target all)
  const plans: Array<{
    target: AgentTarget;
    rootDir: string;
    configPath: string;
    exists: boolean;
    format: 'json' | 'toml' | 'markdown';
    nextContent: string;
  }> = [];

  for (const target of options.targets) {
    const { rootDir, configPath } = defaultTargetRootAndPath(target, options.configDir);
    ensureNoSymlinkSubdirs(rootDir, configPath);
    const st = assertNotSymlink(configPath);
    if (st && !st.isFile()) {
      throw new Error(`Target path is not a regular file: "${configPath}"`);
    }
    const exists = st !== null;
    if (exists && !options.dryRun) {
      assertWritableFile0444Guard(configPath, st!);
      fs.accessSync(path.dirname(configPath), fs.constants.W_OK);
    }
    const existing = exists ? readRegularFileNoFollow(configPath).toString('utf8') : null;

    let format: 'json' | 'toml' | 'markdown';
    let nextContent: string;
    if (target === 'codex') {
      format = 'toml';
      nextContent = mergeCodexTomlConfig(existing, launch);
    } else if (target === 'chatgpt') {
      format = 'markdown';
      nextContent = mergeChatGptMarkdownConfig(existing, launch);
    } else if (target === 'vscode') {
      format = 'json';
      nextContent = mergeVsCodeMcpConfig(existing, launch);
    } else {
      format = 'json';
      nextContent = mergeJsonMcpConfig(existing, launch);
    }

    plans.push({ target, rootDir, configPath, exists, format, nextContent });
  }

  // Phase 2: Execute writes only after every target passed validation
  const results: InstallAgentFileResult[] = [];
  for (const plan of plans) {
    const commandMeta =
      plan.format === 'markdown'
        ? {}
        : {
            command: launch.command,
            args: [...launch.args],
            ...(launch.warning ? { warning: launch.warning } : {}),
          };

    if (options.dryRun) {
      results.push({
        target: plan.target,
        configPath: plan.configPath,
        action: 'dry-run',
        format: plan.format,
        ...commandMeta,
      });
      continue;
    }

    ensureNoSymlinkSubdirs(plan.rootDir, plan.configPath);
    if (plan.exists) {
      fs.accessSync(plan.configPath, fs.constants.W_OK);
      fs.accessSync(path.dirname(plan.configPath), fs.constants.W_OK);
    }
    const backupPath = backupIfExists(plan.configPath);
    atomicWrite(plan.configPath, plan.nextContent, 0o600);
    results.push({
      target: plan.target,
      configPath: plan.configPath,
      backupPath,
      action: plan.exists ? 'updated' : 'created',
      format: plan.format,
      ...commandMeta,
    });
  }

  return results;
}

/** Resolve `.git/config` path cleanly for standard repos as well as Git worktrees/submodules (`gitdir:` file). */
function resolveGitConfigPath(repoDir: string): string | null {
  const dotGit = path.join(repoDir, '.git');
  if (!fs.existsSync(dotGit)) return null;
  const st = fs.lstatSync(dotGit);
  if (st.isSymbolicLink()) return null;
  if (st.isDirectory()) {
    const cfg = path.join(dotGit, 'config');
    return fs.existsSync(cfg) ? cfg : null;
  }
  if (st.isFile()) {
    const content = fs.readFileSync(dotGit, 'utf8').trim();
    const match = /^gitdir:\s*(.+)$/i.exec(content);
    if (!match) return null;
    const gitDir = path.resolve(repoDir, match[1].trim());
    const directCfg = path.join(gitDir, 'config');
    if (fs.existsSync(directCfg)) return directCfg;
    const commondirFile = path.join(gitDir, 'commondir');
    if (fs.existsSync(commondirFile)) {
      const commonDir = path.resolve(gitDir, fs.readFileSync(commondirFile, 'utf8').trim());
      const commonCfg = path.join(commonDir, 'config');
      if (fs.existsSync(commonCfg)) return commonCfg;
    }
  }
  return null;
}

/** Configure `.gitattributes` and local `.git/config` semantic diff drivers for `.fcs` and `.flowcyto.json`. */
export function runGitInit(targetDir: string): {
  dir: string;
  gitattributesPath: string;
  gitConfigUpdated: boolean;
} {
  const dir = path.resolve(targetDir);
  fs.mkdirSync(dir, { recursive: true });

  const attrPath = path.join(dir, '.gitattributes');
  ensureNoSymlinkSubdirs(dir, attrPath);
  const existingAttr = fs.existsSync(attrPath) ? fs.readFileSync(attrPath, 'utf8') : '';
  const requiredLines = [
    '*.fcs diff=flowcyto-fcs',
    '*.FCS diff=flowcyto-fcs',
    '*.lmd diff=flowcyto-fcs',
    '*.LMD diff=flowcyto-fcs',
    '*.flowcyto.json diff=flowcyto-workspace',
    '*.flowcyto diff=flowcyto-workspace',
  ];
  const lines = existingAttr
    ? existingAttr.split(/\r?\n/)
    : ['# FlowCyto semantic cytometry Git diff attributes'];
  for (const line of requiredLines) {
    if (!lines.includes(line)) lines.push(line);
  }
  atomicWrite(attrPath, lines.join('\n').trimEnd() + '\n', 0o644);

  const gitConfigPath = resolveGitConfigPath(dir);
  let gitConfigUpdated = false;
  if (gitConfigPath && fs.existsSync(gitConfigPath)) {
    ensureNoSymlinkSubdirs(dir, gitConfigPath);
    assertNotSymlink(gitConfigPath);
    const existingCfg = fs.readFileSync(gitConfigPath, 'utf8');
    let nextCfg = existingCfg;
    if (!nextCfg.includes('[diff "flowcyto-fcs"]')) {
      nextCfg =
        nextCfg.trimEnd() +
        '\n\n[diff "flowcyto-fcs"]\n\ttextconv = flowcyto inspect --json --textconv --\n';
    }
    if (!nextCfg.includes('[diff "flowcyto-workspace"]')) {
      nextCfg =
        nextCfg.trimEnd() +
        '\n\n[diff "flowcyto-workspace"]\n\tcommand = flowcyto diff --\n';
    }
    if (nextCfg !== existingCfg) {
      fs.accessSync(gitConfigPath, fs.constants.W_OK);
      fs.accessSync(path.dirname(gitConfigPath), fs.constants.W_OK);
      backupIfExists(gitConfigPath);
      atomicWrite(gitConfigPath, nextCfg, 0o644);
      gitConfigUpdated = true;
    }
  }

  return { dir, gitattributesPath: attrPath, gitConfigUpdated };
}

function mergeDelimitedMarkdown(
  existingContent: string | null,
  fullFreshContent: string,
  managedSectionBody: string,
): string {
  const startMarker = '<!-- flowcyto:start -->';
  const endMarker = '<!-- flowcyto:end -->';
  const managedBlock = `${startMarker}\n${managedSectionBody.trim()}\n${endMarker}`;

  if (!existingContent || existingContent.trim().length === 0) {
    return fullFreshContent.trimEnd() + '\n';
  }
  const regex = new RegExp(`${startMarker}[\\s\\S]*?${endMarker}`, 'm');
  if (regex.test(existingContent)) {
    return existingContent.replace(regex, managedBlock).trimEnd() + '\n';
  }
  return existingContent.trimEnd() + '\n\n' + managedBlock + '\n';
}

/**
 * Non-destructively generate or update `SKILL.md` and `AGENTS.md` for AI cytometry workflows.
 * Existing files are backed up (`.bak`) and merged via delimited `<!-- flowcyto:start --> ... <!-- flowcyto:end -->` blocks.
 */
export function runInitAgent(
  targetDir: string,
  options: { dryRun?: boolean } = {},
): {
  dir: string;
  skillPath: string;
  agentsPath: string;
  skillAction: 'created' | 'updated' | 'dry-run';
  agentsAction: 'created' | 'updated' | 'dry-run';
  skillBackupPath?: string;
  agentsBackupPath?: string;
} {
  const dir = path.resolve(targetDir);
  if (!options.dryRun) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const skillPath = path.join(dir, 'SKILL.md');
  const agentsPath = path.join(dir, 'AGENTS.md');

  const skillBody = `# FlowCyto Cytometry Skill

Use FlowCyto's deterministic tools (\`flowcyto\` CLI with \`--json\` or \`flowcyto-mcp\`) for all flow, spectral, and CyTOF analyses:

1. **End-to-End Study Pipeline**: \`flowcyto analyze *.fcs --workspace study.flowcyto.json --json --sync\` (runs QC, compensation, auto-gating, FMO validation, cohort comparison, and panel diagnostics in one call).
2. **Inspect & Diagnose**:
   - \`flowcyto inspect <file.fcs> --json\`
   - \`flowcyto diagnose <file.fcs> --controls <dir> --json\` (checks margin saturation, spillover condition number, SSM hotspots, transforms, missing FMO controls).
3. **Quality Control & Cohort Comparison**:
   - \`flowcyto qc <files...> --min-good 0.85 --json\` (exit code \`3\` on QC failure)
   - \`flowcyto compare *.fcs --workspace study.flowcyto.json --baseline Healthy --treatment Stimulated --json\`
4. **Compensation / Spectral Unmixing**:
   - Conventional: \`flowcyto compensate <sample.fcs> --controls <dir> --out comp.fcs\`
   - Full-Spectrum: \`flowcyto unmix <sample.fcs> --controls <dir> --method nnls --autofluorescence\`
5. **Gating & FMO Audit**:
   - Propose gates: \`flowcyto gate <sample.fcs> --propose --workspace study.flowcyto.json\`
   - Validate FMO leakage (\`<= 1%\`): \`flowcyto gate <sample.fcs> --fmo FMO.fcs --workspace study.flowcyto.json\`
   - Batch templating: \`flowcyto apply-template *.fcs --template pbmc-10color-standard --out results/\`
6. **Notion ELN & Publication Exports**:
   - \`flowcyto notion export *.fcs --workspace study.flowcyto.json --out report.md\`
   - \`flowcyto notion publish *.fcs --workspace study.flowcyto.json --parent-page <id> --plots\`
   - \`flowcyto stats *.fcs --workspace study.flowcyto.json --format prism\`
   - \`flowcyto plot <sample.fcs> --x FSC-A --y SSC-A --format png --out plot.png\` (MCP \`plot\` returns native multimodal 512x512 PNG image blocks with axes and gate overlays)
   - \`flowcyto convert <sample.fcs> --to wsp|gatingml|anndata|r-script|acs\`
   - \`flowcyto schema [tool]\` to inspect machine-readable JSON Schemas before invoking any tool.`;

  const freshSkillContent = `---
name: flowcyto-cytometry
description: Deterministic AI-native flow, spectral, and mass cytometry analysis via FlowCyto CLI and MCP tools.
---

<!-- flowcyto:start -->
${skillBody}
<!-- flowcyto:end -->
`;

  const agentsBody = `# FlowCyto Repository Agent Instructions

- Treat \`.fcs\` and \`.lmd\` raw acquisition files as immutable inputs.
- Persist all gating hierarchies, transforms, compensation/unmixing matrices, and provenance in version-controlled \`.flowcyto.json\` workspace files.
- Always run \`flowcyto qc --min-good 0.85 --json\` and \`flowcyto diagnose\` before downstream population statistics or clustering.
- Validate positive gate boundaries against FMO controls whenever FMO tubes are present.
- Use \`flowcyto schema <tool>\` when verifying parameter shapes and use \`--sync\` when Desktop or local Web Studio (\`http://localhost:5173\`) is open on \`ws://127.0.0.1:47831\`.
- Export reproducible Electronic Lab Notebook records to Notion via \`flowcyto notion export\` or \`notion_publish\` (using \`NOTION_TOKEN\`).`;

  const freshAgentsContent = `<!-- flowcyto:start -->
${agentsBody}
<!-- flowcyto:end -->
`;

  // Pre-validate both files before mutating either
  ensureNoSymlinkSubdirs(dir, skillPath);
  ensureNoSymlinkSubdirs(dir, agentsPath);
  const skillStat = assertNotSymlink(skillPath);
  const agentsStat = assertNotSymlink(agentsPath);
  if (skillStat && !skillStat.isFile()) {
    throw new Error(`Target path is not a regular file: "${skillPath}"`);
  }
  if (agentsStat && !agentsStat.isFile()) {
    throw new Error(`Target path is not a regular file: "${agentsPath}"`);
  }

  const existingSkill = skillStat ? fs.readFileSync(skillPath, 'utf8') : null;
  const existingAgents = agentsStat ? fs.readFileSync(agentsPath, 'utf8') : null;

  const nextSkill = mergeDelimitedMarkdown(existingSkill, freshSkillContent, skillBody);
  const nextAgents = mergeDelimitedMarkdown(existingAgents, freshAgentsContent, agentsBody);

  if (options.dryRun) {
    return {
      dir,
      skillPath,
      agentsPath,
      skillAction: 'dry-run',
      agentsAction: 'dry-run',
    };
  }

  const skillBackupPath = backupIfExists(skillPath);
  const agentsBackupPath = backupIfExists(agentsPath);
  atomicWrite(skillPath, nextSkill, 0o644);
  atomicWrite(agentsPath, nextAgents, 0o644);

  return {
    dir,
    skillPath,
    agentsPath,
    skillAction: skillStat ? 'updated' : 'created',
    agentsAction: agentsStat ? 'updated' : 'created',
    skillBackupPath,
    agentsBackupPath,
  };
}
