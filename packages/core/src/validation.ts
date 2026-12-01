import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, openSync, readSync, closeSync, realpathSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse, resolve, sep } from "node:path";
import type { UIElement } from "./types.js";
import {
  AppNotFoundError,
  ComputerUseError,
  InvalidArgumentError,
  TimeoutError,
} from "./errors.js";

export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const EDITABLE_ROLES = new Set([
  "textfield",
  "textarea",
  "combobox",
  "searchfield",
  "securetextfield",
]);

export const VALID_MODIFIERS = new Set([
  "cmd",
  "command",
  "meta",
  "super",
  "win",
  "windows",
  "ctrl",
  "control",
  "alt",
  "option",
  "opt",
  "shift",
]);

export const RECOGNIZED_KEY_NAMES = new Set([
  "a", "s", "d", "f", "h", "g", "z", "x", "c", "v", "b", "q", "w", "e", "r", "y", "t",
  "1", "!", "2", "@", "3", "#", "4", "$", "6", "^", "5", "%", "=", "+", "9", "(", "7", "&",
  "-", "_", "8", "*", "0", ")", "]", "}", "o", "u", "[", "{", "i", "p", "return", "enter",
  "l", "j", "'", "\"", "k", ";", ":", "\\", "|", ",", "<", "/", "?", "n", "m", ".", ">",
  "tab", "space", " ", "`", "~", "backspace", "delete", "escape", "esc",
  "rightcmd", "rightcommand", "cmd", "command", "meta", "super", "win", "windows",
  "shift", "leftshift", "capslock", "alt", "option", "opt", "leftalt", "leftoption",
  "ctrl", "control", "leftctrl", "leftcontrol", "rightshift", "rightalt", "rightoption",
  "rightctrl", "rightcontrol", "fn", "help", "ins", "insert", "home", "pageup", "pgup",
  "forwarddelete", "del", "end", "pagedown", "pgdn", "left", "arrowleft", "right", "arrowright",
  "down", "arrowdown", "up", "arrowup",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
  "f13", "f14", "f15", "f16", "f17", "f18", "f19", "f20",
  "f21", "f22", "f23", "f24",
]);

const WINDOWS_RESERVED_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const SENSITIVE_DIR_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".git",
  ".kube",
  ".docker",
]);

const FORBIDDEN_SYSTEM_PREFIXES = [
  "/etc/",
  "/private/etc/",
  "/system/",
  "/bin/",
  "/sbin/",
  "/usr/",
  "/library/launchdaemons/",
  "/library/launchagents/",
  "c:/windows/",
  "c:/program files/",
  "c:/program files (x86)/",
];

const SYSTEM_ROOT_SYMLINKS = new Set(["/tmp", "/var", "/etc"]);

const graphemeSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("en", { granularity: "grapheme" })
    : null;

/**
 * Counts user-perceived characters (Unicode extended grapheme clusters),
 * matching Swift `String.count` so multi-codepoint single-character emojis
 * (e.g. "❤️", "👨‍👩‍👧‍👦", "👍🏽") count as 1 while ASCII typos ("ArrowUpward") count > 1.
 */
export function countGraphemeClusters(input: string): number {
  if (!input) return 0;
  if (graphemeSegmenter) {
    let count = 0;
    for (const _ of graphemeSegmenter.segment(input)) {
      count++;
      if (count > 2) return count;
    }
    return count;
  }
  return [...input].length;
}

export function assertValidModifiers(modifiers: unknown, context: string): string[] {
  if (modifiers === undefined || modifiers === null) return [];
  let tokens: unknown[];
  if (typeof modifiers === "string") {
    const trimmed = modifiers.trim();
    if (!trimmed) return [];
    const split = trimmed.split("+").map((s) => s.trim());
    if (split.some((p) => p.length === 0)) {
      throw new InvalidArgumentError(`${context}: malformed modifier chord '${modifiers}'`);
    }
    tokens = split;
  } else if (Array.isArray(modifiers)) {
    tokens = modifiers;
  } else {
    throw new InvalidArgumentError(
      `${context}: modifiers must be an array of modifier strings or chord string`
    );
  }

  const out: string[] = [];
  for (const mod of tokens) {
    if (typeof mod !== "string") {
      throw new InvalidArgumentError(`${context}: modifier must be a string`);
    }
    const norm = mod.trim().toLowerCase();
    if (!VALID_MODIFIERS.has(norm)) {
      throw new InvalidArgumentError(
        `${context}: unrecognized modifier '${mod}' (expected cmd/ctrl/alt/option/shift/win)`
      );
    }
    out.push(norm);
  }
  return out;
}

export function normalizeModifiersInput(modsRaw: unknown, toolName: string): string[] | undefined {
  if (modsRaw === undefined || modsRaw === null) return undefined;
  const parsed = assertValidModifiers(modsRaw, toolName);
  if (typeof modsRaw === "string" && parsed.length === 0) {
    return undefined;
  }
  return parsed;
}

export function assertNoNullBytes(value: unknown, context: string): void {
  if (typeof value === "string") {
    if (value.includes("\x00")) {
      throw new InvalidArgumentError(`${context} must not contain NUL bytes`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoNullBytes(value[i], `${context}[${i}]`);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.includes("\x00")) {
        throw new InvalidArgumentError(`${context} contains invalid NUL byte in key`);
      }
      assertNoNullBytes(v, `${context}.${k}`);
    }
  }
}

export function assertValidKeyOrChord(
  rawKey: string,
  context: string,
  options: { maxFunctionKey?: number } = {}
): void {
  if (typeof rawKey !== "string" || rawKey.length === 0) {
    throw new InvalidArgumentError(`${context}: key must be a non-empty string`);
  }
  if (/[\x00-\x1f\x7f]/.test(rawKey)) {
    throw new InvalidArgumentError(`${context}: key must not contain control or NUL characters`);
  }

  let mainKey = rawKey;
  if (rawKey !== "+" && rawKey.includes("+")) {
    if (rawKey.endsWith("++")) {
      const prefix = rawKey.slice(0, -2);
      if (!prefix) {
        throw new InvalidArgumentError(`${context}: malformed key chord '${rawKey}'`);
      }
      const modParts = prefix.split("+");
      if (modParts.some((p) => !p)) {
        throw new InvalidArgumentError(`${context}: malformed key chord '${rawKey}'`);
      }
      assertValidModifiers(modParts, context);
      mainKey = "+";
    } else {
      const parts = rawKey.split("+");
      if (parts.length < 2 || parts.some((p) => !p)) {
        throw new InvalidArgumentError(`${context}: malformed key chord '${rawKey}'`);
      }
      assertValidModifiers(parts.slice(0, -1), context);
      mainKey = parts[parts.length - 1];
    }
  }

  const lower = mainKey.toLowerCase();
  const maxFn = options.maxFunctionKey ?? 24;
  const fnMatch = /^f(\d{1,2})$/.exec(lower);
  if (fnMatch) {
    const fnNum = Number(fnMatch[1]);
    if (fnNum < 1 || fnNum > maxFn) {
      throw new InvalidArgumentError(`${context}: unsupported function key '${mainKey}'`);
    }
    return;
  }

  if (RECOGNIZED_KEY_NAMES.has(lower)) {
    return;
  }

  // Reject multi-character ASCII typos (e.g. "ArrowUpward") while allowing single-grapheme non-ASCII characters (e.g. "中", "❤️", "👨‍👩‍👧‍👦")
  if (/^[\x00-\x7f]+$/.test(mainKey) && mainKey.length > 1) {
    throw new InvalidArgumentError(`${context}: unsupported or unrecognized key '${mainKey}'`);
  }
  if (countGraphemeClusters(mainKey) !== 1) {
    throw new InvalidArgumentError(`${context}: unsupported or unrecognized key '${mainKey}'`);
  }
}

export function assertFiniteCoord(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 100_000) {
    throw new InvalidArgumentError(`${label} must be a finite number within [-100000, 100000]`);
  }
  return value;
}

export function assertPositiveWindowId(windowId: unknown): number {
  if (typeof windowId !== "number" || !Number.isInteger(windowId) || windowId <= 0) {
    throw new InvalidArgumentError(`window_id must be a positive integer (got ${String(windowId)})`);
  }
  return windowId;
}

export function isEditableElement(elem: UIElement): boolean {
  return (
    elem.capabilities.includes("editable") ||
    EDITABLE_ROLES.has((elem.role || "").toLowerCase())
  );
}

export function rethrowWithMutatedState(
  err: any,
  mutatedOs: boolean,
  actionName = "type_text",
  timeoutMs = 15000
): never {
  if (!mutatedOs) {
    throw err;
  }
  if (err instanceof TimeoutError) {
    if (err.actionSent) throw err;
    throw new TimeoutError(actionName, timeoutMs, true);
  }
  if (err instanceof AppNotFoundError) {
    if (err.actionSent) throw err;
    throw new AppNotFoundError(err.message.replace(/^Application not found or not running:\s*/i, ""), true);
  }
  if (err instanceof ComputerUseError) {
    if (err.actionSent) throw err;
    throw new ComputerUseError(err.message, err.code, err.recoverable, true);
  }
  throw new ComputerUseError(err?.message || String(err), "operation_failed", false, true);
}

export function parsePngDimensions(buffer: Buffer, sourceLabel = "screenshot"): { width: number; height: number } {
  if (
    !Buffer.isBuffer(buffer) ||
    buffer.length < 24 ||
    !buffer.subarray(0, 8).equals(PNG_MAGIC) ||
    buffer.toString("ascii", 12, 16) !== "IHDR"
  ) {
    throw new ComputerUseError(
      `${sourceLabel} did not produce a valid PNG image`,
      "operation_failed",
      false,
      false
    );
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0) {
    throw new ComputerUseError(
      `${sourceLabel} produced invalid zero-dimension PNG (${width}x${height})`,
      "operation_failed",
      false,
      false
    );
  }
  return { width, height };
}

function fileHasPngHeader(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const hdr = Buffer.alloc(8);
    const bytesRead = readSync(fd, hdr, 0, 8, 0);
    return bytesRead === 8 && hdr.equals(PNG_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function isWithinSystemTmpDir(resolvedTarget: string): boolean {
  const rawTmp = resolve(tmpdir());
  let realTmp = rawTmp;
  try {
    realTmp = realpathSync(rawTmp);
  } catch {}

  let targetRealParent = dirname(resolvedTarget);
  try {
    if (existsSync(targetRealParent)) {
      targetRealParent = realpathSync(targetRealParent);
    }
  } catch {}
  const normalizedTarget = join(targetRealParent, basename(resolvedTarget));

  const prefixes = new Set([
    rawTmp.endsWith(sep) ? rawTmp : rawTmp + sep,
    realTmp.endsWith(sep) ? realTmp : realTmp + sep,
  ]);
  if (process.platform !== "win32") {
    prefixes.add("/tmp/");
    prefixes.add("/private/tmp/");
  }

  for (const pfx of prefixes) {
    if (resolvedTarget.startsWith(pfx) || normalizedTarget.startsWith(pfx)) {
      return true;
    }
  }
  return false;
}

function assertNoUserAncestorSymlinks(resolvedPath: string): void {
  const parsed = parse(resolvedPath);
  const rel = resolvedPath.slice(parsed.root.length);
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cur = parsed.root;
  // Walk ancestor directories (excluding final filename, checked separately)
  for (let i = 0; i < parts.length - 1; i++) {
    cur = isAbsolute(cur) ? join(cur, parts[i]) : resolve(cur, parts[i]);
    const posixCur = cur.replace(/\\/g, "/");
    if (SYSTEM_ROOT_SYMLINKS.has(posixCur)) {
      continue;
    }
    let st;
    try {
      st = lstatSync(cur);
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        break;
      }
      throw new InvalidArgumentError(`Cannot inspect output_path directory '${cur}': ${err?.message || String(err)}`);
    }
    if (st.isSymbolicLink()) {
      throw new InvalidArgumentError(
        `output_path must not traverse symbolic link directory '${cur}'`
      );
    }
    if (!st.isDirectory()) {
      throw new InvalidArgumentError(
        `output_path ancestor '${cur}' is not a directory`
      );
    }
  }
}

/**
 * Validates `screenshot.output_path` before capturing or writing:
 * 1. Non-empty string free of NUL / ASCII control characters.
 * 2. Rejects any `..` path traversal segments.
 * 3. Enforces `.png` extension with non-empty stem.
 * 4. Blocks sensitive dot-directories (`.ssh`, `.gnupg`, `.aws`, `.git`, `.kube`).
 * 5. Rejects symbolic link targets and user-created symbolic link parent directories.
 * 6. Refuses to overwrite pre-existing files outside `os.tmpdir()` or pre-existing non-PNG files.
 */
export function validateSafeOutputPath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new InvalidArgumentError("output_path must be a non-empty .png file path string");
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new InvalidArgumentError("output_path must not contain control or NUL characters");
  }

  const trimmedRaw = rawPath.trim();
  const pathWithoutDrive = /^[A-Za-z]:[\\/]/.test(trimmedRaw) ? trimmedRaw.slice(2) : trimmedRaw;
  if (pathWithoutDrive.includes(":")) {
    throw new InvalidArgumentError("output_path must not contain ':' stream or device separators");
  }

  const rawSegments = trimmedRaw.split(/[\\/]+/);
  if (rawSegments.includes("..")) {
    throw new InvalidArgumentError("output_path must not contain '..' path traversal segments");
  }
  for (const seg of rawSegments) {
    if (!seg) continue;
    if (seg.endsWith(" ") || (seg.endsWith(".") && seg !== ".")) {
      throw new InvalidArgumentError(`output_path segment '${seg}' must not end with a space or dot`);
    }
    if (SENSITIVE_DIR_SEGMENTS.has(seg.toLowerCase())) {
      throw new InvalidArgumentError(`output_path must not target protected directory '${seg}'`);
    }
    if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) {
      throw new InvalidArgumentError(`output_path must not use reserved device name '${seg}'`);
    }
  }

  const resolved = resolve(trimmedRaw);
  const resolvedPosixLower = resolved.replace(/\\/g, "/").toLowerCase();
  for (const sysPrefix of FORBIDDEN_SYSTEM_PREFIXES) {
    if (resolvedPosixLower.startsWith(sysPrefix)) {
      throw new InvalidArgumentError(`output_path must not target protected system directory '${sysPrefix}'`);
    }
  }
  for (const seg of resolved.split(/[\\/]+/)) {
    if (SENSITIVE_DIR_SEGMENTS.has(seg.toLowerCase())) {
      throw new InvalidArgumentError(`output_path must not target protected directory '${seg}'`);
    }
  }
  const base = basename(resolved);
  if (extname(base).toLowerCase() !== ".png" || base.length <= 4 || base.startsWith(".")) {
    throw new InvalidArgumentError("output_path must end with a valid '<name>.png' filename");
  }

  assertNoUserAncestorSymlinks(resolved);

  let st;
  try {
    st = lstatSync(resolved);
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      throw new InvalidArgumentError(`Invalid output_path '${rawPath}': ${err?.message || String(err)}`);
    }
    st = null;
  }

  if (st) {
    if (st.isSymbolicLink()) {
      throw new InvalidArgumentError("Refusing to write screenshot to a symbolic link target");
    }
    if (!st.isFile()) {
      throw new InvalidArgumentError("output_path points to an existing non-file entry (e.g. directory)");
    }
    if (!isWithinSystemTmpDir(resolved)) {
      throw new InvalidArgumentError(
        `Refusing to overwrite existing file '${resolved}' outside system temporary directory; specify a new .png path`
      );
    }
    if (st.size > 0 && !fileHasPngHeader(resolved)) {
      throw new InvalidArgumentError(
        `Refusing to overwrite existing non-PNG file '${resolved}'`
      );
    }
  }

  return resolved;
}

/**
 * Safely writes verified PNG bytes to `rawPath` using atomic `wx` exclusive creation
 * (preventing symlink / overwrite TOCTOU races).
 */
export async function writePngOutputSafe(rawPath: string, pngBuffer: Buffer): Promise<string> {
  parsePngDimensions(pngBuffer, "writePngOutputSafe");
  const resolved = validateSafeOutputPath(rawPath);
  const parentDir = dirname(resolved);
  await mkdir(parentDir, { recursive: true });
  assertNoUserAncestorSymlinks(resolved);

  try {
    await writeFile(resolved, pngBuffer, { flag: "wx" });
    return resolved;
  } catch (err: any) {
    if (err?.code !== "EEXIST") {
      throw err;
    }
    // File exists: re-validate strict tmpdir + non-symlink + PNG header policy before atomic replace
    const rechecked = validateSafeOutputPath(rawPath);
    const tmpSibling = `${rechecked}.tmp-${randomUUID()}`;
    await writeFile(tmpSibling, pngBuffer, { flag: "wx" });
    try {
      const finalStat = lstatSync(rechecked);
      if (finalStat.isSymbolicLink() || !finalStat.isFile()) {
        throw new InvalidArgumentError("Refusing to overwrite symbolic link or non-file target");
      }
      await rename(tmpSibling, rechecked);
      return rechecked;
    } catch (replaceErr) {
      await unlink(tmpSibling).catch(() => {});
      throw replaceErr;
    }
  }
}
