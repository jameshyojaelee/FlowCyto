import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class SecurityError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 403) {
    super(message);
    this.name = 'SecurityError';
    this.statusCode = statusCode;
  }
}

const DEFAULT_ALLOWED_ORIGINS = new Set<string>([
  'tauri://localhost',
  'https://tauri.localhost',
  'http://tauri.localhost',
  'capacitor://localhost',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://[::1]:5173',
]);

/**
 * Strictly validate an HTTP/WebSocket `Origin` header.
 * Allows ONLY:
 * - Missing Origin (non-browser CLI / MCP / native clients)
 * - Packaged app origins: `tauri://localhost`, `https://tauri.localhost`, `http://tauri.localhost`, `capacitor://localhost`
 * - Exact FlowCyto local dev studio origins: `http://localhost:5173`, `http://127.0.0.1:5173`, `http://[::1]:5173`
 * - Any exact origin explicitly allowlisted via `FLOWCYTO_ALLOWED_ORIGINS` (comma-separated)
 *
 * Strictly rejects arbitrary localhost ports (e.g. `http://localhost:8080`), spoofed domains
 * (`http://localhost.evil.com`), `null`, duplicate Origin headers, userinfo `@`, paths, or external origins.
 */
export function isAllowedOrigin(rawOrigin: string | string[] | undefined): boolean {
  if (rawOrigin === undefined) return true;
  if (Array.isArray(rawOrigin)) {
    if (rawOrigin.length === 0) return true;
    if (rawOrigin.length > 1) return false;
    return isAllowedOrigin(rawOrigin[0]);
  }
  const trimmed = rawOrigin.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'null') return false;
  // Reject comma-separated duplicate origins or whitespace/userinfo tricks
  if (/[\s,@\\]/.test(trimmed)) return false;

  if (DEFAULT_ALLOWED_ORIGINS.has(trimmed)) {
    return true;
  }

  const extraEnv = process.env.FLOWCYTO_ALLOWED_ORIGINS;
  if (extraEnv && extraEnv.trim().length > 0) {
    const allowedExtra = extraEnv
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (allowedExtra.includes(trimmed)) {
      return true;
    }
  }

  return false;
}

/**
 * Strictly validate HTTP `Host` header against localhost / loopback addresses
 * to prevent DNS rebinding attacks.
 */
export function isAllowedHost(
  rawHost: string | string[] | undefined,
  expectedPort?: number,
): boolean {
  if (!rawHost) return false;
  if (Array.isArray(rawHost)) {
    if (rawHost.length !== 1) return false;
    return isAllowedHost(rawHost[0], expectedPort);
  }
  if (/[\x00-\x1f\x7f]/.test(rawHost)) return false;
  const host = rawHost.trim().toLowerCase();
  if (!host || /[\s/@?#\\]/.test(host)) return false;

  let hostname: string;
  let portStr: string | undefined;

  if (host.startsWith('[')) {
    const closeIdx = host.indexOf(']');
    if (closeIdx < 0) return false;
    const inside = host.slice(1, closeIdx);
    const rest = host.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return false;
      portStr = rest.slice(1);
    }
    try {
      const parsed = new URL(`http://[${inside}]`);
      hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    } catch {
      return false;
    }
  } else {
    const colonIdx = host.indexOf(':');
    if (colonIdx >= 0) {
      if (host.indexOf(':', colonIdx + 1) >= 0) return false;
      hostname = host.slice(0, colonIdx);
      portStr = host.slice(colonIdx + 1);
    } else {
      hostname = host;
    }
  }

  if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '::1') {
    return false;
  }

  if (portStr !== undefined) {
    if (!/^[1-9]\d{0,4}$/.test(portStr)) return false;
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    if (expectedPort !== undefined && expectedPort > 0 && port !== expectedPort) {
      return false;
    }
  }

  return true;
}

/**
 * Check raw HTTP headers array (`req.rawHeaders`) for duplicate `Origin` headers
 * (some HTTP parsers merge them or leave multiple entries).
 */
export function hasDuplicateOriginHeader(rawHeaders: readonly string[]): boolean {
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === 'origin') {
      count++;
      if (count > 1) return true;
    }
  }
  return false;
}

/** Generate a cryptographically random 256-bit (64-hex-char) per-launch bearer/WS token. */
export function generateLaunchToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/** Write a secret token file with strict 0600 permissions (owner read/write only) and symlink refusal. */
export function writeSecretFile0600(filePath: string, secret: string): string {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  const dirExisted = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new SecurityError(`Refusing to write secret file inside symlink or non-directory "${dir}"`, 400);
  }
  if (!dirExisted && process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore on restricted filesystems
    }
  }
  try {
    const existing = fs.lstatSync(resolved);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new SecurityError(
        `SYMLINK_REFUSED: Refusing to overwrite symlink or non-regular secret file "${resolved}"`,
        400,
      );
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }

  const tmpPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const oNoFollow =
    typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | oNoFollow;
  let fd = -1;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
    const payload = Buffer.from(`${secret}\n`, 'utf8');
    fs.writeSync(fd, payload, 0, payload.byteLength, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    // Re-check destination for TOCTOU symlink race before atomic rename
    try {
      const preRename = fs.lstatSync(resolved);
      if (preRename.isSymbolicLink() || !preRename.isFile()) {
        throw new SecurityError(
          `SYMLINK_REFUSED: Refusing to overwrite symlink or non-regular secret file "${resolved}"`,
          400,
        );
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    fs.renameSync(tmpPath, resolved);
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
      // ignore
    }
    throw err;
  }
  return resolved;
}

/** Constant-time raw token equality check (fails closed on empty expected token). */
export function verifyTokenConstantTime(
  provided: string | undefined,
  expected: string | undefined,
): boolean {
  if (!expected || expected.trim().length === 0) return false;
  if (!provided || provided.length === 0) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Constant-time bearer token check for Streamable HTTP MCP endpoints. */
export function verifyBearerToken(
  authHeader: string | string[] | undefined,
  expectedToken: string | undefined,
): boolean {
  if (expectedToken === undefined) return false;
  // Fail closed when token is configured as empty or whitespace-only (e.g. FLOWCYTO_MCP_TOKEN="").
  if (expectedToken.trim().length === 0) return false;
  if (!authHeader || Array.isArray(authHeader)) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  return verifyTokenConstantTime(match[1], expectedToken);
}

/**
 * Resolve a directory path to its canonical realpath, walking up to the nearest existing
 * ancestor when the target does not yet exist (e.g. non-existent roots under macOS `/tmp`).
 */
export function resolveCanonicalPath(targetPath: string): string {
  const raw = path.resolve(targetPath);
  if (fs.existsSync(raw)) {
    return fs.realpathSync(raw);
  }
  let cur = path.dirname(raw);
  const tail: string[] = [path.basename(raw)];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const realAncestor = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return path.join(realAncestor, ...tail);
}

/**
 * Resolve a user-supplied file path safely inside `rootDir`, preventing directory traversal (`..`),
 * NUL bytes, external absolute paths, and symlink escapes outside `rootDir`.
 */
export function resolveSafeWorkspacePath(rootDir: string, userPath: string): string {
  if (!userPath || userPath.includes('\0')) {
    throw new SecurityError('Invalid file path: empty or contains NUL byte', 400);
  }
  const rawRoot = path.resolve(rootDir);
  const canonicalRoot = resolveCanonicalPath(rawRoot);

  let candidate = path.isAbsolute(userPath)
    ? path.resolve(userPath)
    : path.resolve(canonicalRoot, userPath);

  const canonicalPrefix = canonicalRoot.endsWith(path.sep)
    ? canonicalRoot
    : canonicalRoot + path.sep;
  const rawPrefix = rawRoot.endsWith(path.sep) ? rawRoot : rawRoot + path.sep;

  const isInside = (target: string): boolean =>
    target === canonicalRoot || target.startsWith(canonicalPrefix);

  // If rootDir itself traverses a symlink (e.g. macOS /tmp -> /private/tmp) and the caller
  // supplied an absolute path through that same symlinked root, map it onto canonicalRoot
  // before containment checks (all subsequent lstat/realpath checks still enforce containment).
  if (
    !isInside(candidate) &&
    path.isAbsolute(userPath) &&
    rawRoot !== canonicalRoot &&
    (candidate === rawRoot || candidate.startsWith(rawPrefix))
  ) {
    candidate = path.join(canonicalRoot, path.relative(rawRoot, candidate));
  }

  if (!isInside(candidate)) {
    throw new SecurityError(
      `Path traversal blocked: "${userPath}" resolves outside workspace root`,
      403,
    );
  }

  // Check lstat first so dangling symlinks pointing outside rootDir cannot slip past existsSync()
  let lstat: fs.Stats | null = null;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    lstat = null;
  }

  if (lstat !== null) {
    if (lstat.isSymbolicLink() && !fs.existsSync(candidate)) {
      const linkTarget = fs.readlinkSync(candidate);
      const resolvedLink = path.resolve(path.dirname(candidate), linkTarget);
      if (!isInside(resolvedLink)) {
        throw new SecurityError(
          `Dangling symlink escape blocked: "${userPath}" points outside workspace root`,
          403,
        );
      }
      throw new SecurityError(
        `Dangling symlink blocked: "${userPath}" target does not exist`,
        403,
      );
    }
    const realTarget = fs.realpathSync(candidate);
    if (!isInside(realTarget)) {
      throw new SecurityError(
        `Symlink escape blocked: "${userPath}" points outside workspace root`,
        403,
      );
    }
    return realTarget;
  }

  // For non-existent write targets, resolve nearest existing ancestor to prevent symlink dir escape
  let cur = path.dirname(candidate);
  const tail: string[] = [path.basename(candidate)];
  while (!fs.existsSync(cur)) {
    // Also reject dangling symlink intermediate directories
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new SecurityError(
          `Dangling symlink ancestor blocked: "${userPath}"`,
          403,
        );
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const realAncestor = fs.existsSync(cur) ? fs.realpathSync(cur) : path.resolve(cur);
  const resolved = path.join(realAncestor, ...tail);
  if (!isInside(resolved)) {
    throw new SecurityError(
      `Path traversal blocked: "${userPath}" ancestor escapes workspace root`,
      403,
    );
  }
  return resolved;
}

/**
 * Validate that an MCP workspace root is not a broad filesystem/system/home/credential directory
 * (`/` , `os.homedir()`, `/tmp`, `/etc`, `/var`, `/usr`, `~/.ssh`, etc.).
 * Throws `SecurityError` with `FORBIDDEN_WORKSPACE_ROOT:` unless `allowUnsafeWorkspaceRoot: true`.
 */
export function validateSafeWorkspaceRoot(
  rawRoot: string,
  options: { homeDir?: string; allowUnsafeWorkspaceRoot?: boolean } = {},
): string {
  const trimmed = rawRoot.trim();
  if (!trimmed) {
    throw new SecurityError('FORBIDDEN_WORKSPACE_ROOT: Workspace root must not be empty', 400);
  }
  const resolved = path.resolve(trimmed);
  if (options.allowUnsafeWorkspaceRoot === true) {
    return resolved;
  }

  const homeResolved = path.resolve(options.homeDir ?? os.homedir());
  const tmpResolved = path.resolve(os.tmpdir());
  const realCandidate = resolveCanonicalPath(resolved);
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
      throw new SecurityError(
        `FORBIDDEN_WORKSPACE_ROOT: Refusing filesystem root "${cand}" as MCP workspace root`,
        403,
      );
    }
    if (cand === homeResolved || cand === realHome) {
      throw new SecurityError(
        `FORBIDDEN_WORKSPACE_ROOT: Refusing full user home directory "${cand}" as MCP workspace root; use a dedicated subdirectory such as ~/OSI-Vault`,
        403,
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
      throw new SecurityError(
        `FORBIDDEN_WORKSPACE_ROOT: Refusing system/shared root "${cand}" as MCP workspace root`,
        403,
      );
    }
    for (const sensitiveSub of ['.ssh', '.aws', '.gnupg', '.config', '.kube']) {
      for (const h of [homeResolved, realHome]) {
        const subRoot = path.join(h, sensitiveSub);
        if (cand === subRoot || cand.startsWith(subRoot + path.sep)) {
          throw new SecurityError(
            `FORBIDDEN_WORKSPACE_ROOT: Refusing sensitive credential/config directory "${cand}" as MCP workspace root`,
            403,
          );
        }
      }
    }
  }
  return resolved;
}
