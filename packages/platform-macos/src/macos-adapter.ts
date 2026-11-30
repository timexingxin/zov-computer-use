import { execFile as execFileCallback, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  type ActionResult,
  type AppInfo,
  type AppRef,
  type AppState,
  type ClickOptions,
  type KeyOptions,
  type PermissionReport,
  type PlatformAdapter,
  type Rectangle,
  type ScreenshotMetadata,
  type ScreenshotOptions,
  type ScreenshotResult,
  type ScrollOptions,
  type Target,
  type TypeOptions,
  type UIElement,
  type WindowInfo,
  AmbiguousElementError,
  AppNotFoundError,
  ComputerUseError,
  ElementNotFoundError,
  InvalidArgumentError,
  PermissionDeniedError,
  StaleHandleError,
  TimeoutError,
  WindowNotFoundError,
  assignHandlesToTree,
  resolveElementWithAmbiguity,
} from "@zov/core";

const execFile = promisify(execFileCallback);
const MAX_RETAINED_STATES = 64;
const EDITABLE_ROLES = new Set([
  "textfield",
  "textarea",
  "combobox",
  "searchfield",
  "securetextfield",
]);
const VALID_MODIFIERS = new Set([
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

const RECOGNIZED_MACOS_KEYS = new Set([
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
]);

const CANONICAL_MACOS_BUNDLE_ALIASES: Record<string, string> = {
  finder: "com.apple.finder",
  "访达": "com.apple.finder",
  textedit: "com.apple.textedit",
  "文本编辑": "com.apple.textedit",
  calculator: "com.apple.calculator",
  "计算器": "com.apple.calculator",
  calendar: "com.apple.ical",
  "日历": "com.apple.ical",
  notes: "com.apple.notes",
  "备忘录": "com.apple.notes",
  preview: "com.apple.preview",
  "预览": "com.apple.preview",
  "system settings": "com.apple.systempreferences",
  "system preferences": "com.apple.systempreferences",
  "系统设置": "com.apple.systempreferences",
};

function assertValidModifiers(modifiers: unknown, context: string): string[] {
  if (modifiers === undefined || modifiers === null) return [];
  let tokens: unknown[];
  if (typeof modifiers === "string") {
    const trimmed = modifiers.trim();
    if (!trimmed) return [];
    tokens = trimmed.split("+");
  } else if (Array.isArray(modifiers)) {
    tokens = modifiers;
  } else {
    throw new InvalidArgumentError(`${context}: modifiers must be an array of modifier strings`);
  }

  const out: string[] = [];
  for (const mod of tokens) {
    if (typeof mod !== "string") {
      throw new InvalidArgumentError(`${context}: modifier must be a string`);
    }
    const norm = mod.trim().toLowerCase();
    if (!VALID_MODIFIERS.has(norm)) {
      throw new InvalidArgumentError(
        `${context}: unrecognized modifier '${mod}' (expected cmd/ctrl/alt/option/shift)`
      );
    }
    out.push(norm);
  }
  return out;
}

function assertValidMacOSKeyOrChord(rawKey: string, context: string): void {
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
  if (!RECOGNIZED_MACOS_KEYS.has(lower) && [...mainKey].length > 1) {
    throw new InvalidArgumentError(`${context}: unsupported or unrecognized key '${mainKey}'`);
  }
}

function resolveNativeHelperPath(): string {
  const distDir = dirname(fileURLToPath(import.meta.url));
  return join(distDir, "bin", "macos-ax-helper");
}

function assertFiniteCoord(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 100_000) {
    throw new InvalidArgumentError(`${label} must be a finite number within [-100000, 100000]`);
  }
  return value;
}

function isEditableElement(elem: UIElement): boolean {
  return (
    elem.capabilities.includes("editable") ||
    EDITABLE_ROLES.has((elem.role || "").toLowerCase())
  );
}

function rethrowWithMutatedState(err: any, mutatedOs: boolean): never {
  if (!mutatedOs) {
    throw err;
  }
  if (err instanceof TimeoutError) {
    if (err.actionSent) throw err;
    throw new TimeoutError("type_text", 15000, true);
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

function appCandidateNames(app: AppInfo): string[] {
  const raw = [app.name, app.bundle_name, app.executable_name, ...(app.aliases || [])];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim().toLowerCase());
    }
  }
  return out;
}

export class MacOSAdapter implements PlatformAdapter {
  readonly platform = "darwin" as const;
  readonly status = "verified" as const;

  /** @internal */
  public activeStates = new Map<string, { appRef: AppRef; tree: UIElement[] }>();
  /** @internal */
  public helperPath = resolveNativeHelperPath();
  /** @internal */
  public helperArgsPrefix: string[] = [];

  private heldMouseButtons = new Set<"left" | "right" | "middle">();
  private heldKeys = new Map<string, { key: string; modifiers: string[]; pid?: number; window_id?: number }>();
  private activeChildPids = new Set<number>();
  private activeTempFiles = new Set<string>();

  /** @internal */
  public async runHelper<T>(args: string[], timeoutMs = 15000, isMutating = false): Promise<T> {
    if (!existsSync(this.helperPath)) {
      throw new ComputerUseError(
        `Native macOS AX helper binary not found at ${this.helperPath}. Run 'npm run build' on macOS with Xcode Command Line Tools installed.`,
        "operation_failed",
        false,
        false
      );
    }

    const actionLabel = args[0] || "helper";
    const fullArgs = [...this.helperArgsPrefix, ...args];

    return new Promise<T>((resolvePromise, rejectPromise) => {
      const child = spawn(this.helperPath, fullArgs, {
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });

      const pid = child.pid;
      if (pid) this.activeChildPids.add(pid);

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let killEscalationTimer: NodeJS.Timeout | undefined;

      const terminateChildGroup = (sig: NodeJS.Signals) => {
        if (!pid) return;
        try {
          if (process.platform !== "win32") {
            process.kill(-pid, sig);
          } else {
            child.kill(sig);
          }
        } catch {
          try {
            child.kill(sig);
          } catch {}
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildGroup("SIGTERM");
        killEscalationTimer = setTimeout(() => terminateChildGroup("SIGKILL"), 250);
        killEscalationTimer.unref?.();
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < 16 * 1024 * 1024) {
          stdout += chunk.toString("utf8");
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 256 * 1024) {
          stderr += chunk.toString("utf8");
        }
      });

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killEscalationTimer) clearTimeout(killEscalationTimer);
        if (pid) this.activeChildPids.delete(pid);
        fn();
      };

      child.on("error", (err) => {
        finish(() => {
          rejectPromise(
            new ComputerUseError(`macOS AX helper failed to spawn: ${err.message}`, "operation_failed", false, false)
          );
        });
      });

      child.on("close", (code, signal) => {
        finish(() => {
          if (timedOut) {
            rejectPromise(new TimeoutError(actionLabel, timeoutMs, isMutating));
            return;
          }
          if (signal) {
            rejectPromise(
              new ComputerUseError(
                `macOS AX helper terminated by signal ${signal} (${actionLabel})`,
                "operation_cancelled",
                true,
                isMutating
              )
            );
            return;
          }

          const trimmed = stdout.trim();
          if (code === 0) {
            if (!trimmed) {
              resolvePromise(undefined as unknown as T);
              return;
            }
            try {
              resolvePromise(JSON.parse(trimmed) as T);
              return;
            } catch (parseErr: any) {
              rejectPromise(
                new ComputerUseError(
                  `Invalid JSON from macOS AX helper (${actionLabel}): ${parseErr.message}`,
                  "operation_failed",
                  false,
                  isMutating
                )
              );
              return;
            }
          }

          if (trimmed) {
            try {
              const parsed = JSON.parse(trimmed);
              if (parsed && typeof parsed === "object" && parsed.error) {
                const errMsg = String(parsed.error);
                const errSent = Boolean(parsed.action_sent);
                switch (parsed.code) {
                  case "stale_handle":
                    rejectPromise(new StaleHandleError("ax_path", undefined));
                    return;
                  case "app_not_found":
                    rejectPromise(new AppNotFoundError(errMsg, errSent));
                    return;
                  case "window_not_found":
                    rejectPromise(new WindowNotFoundError(errMsg));
                    return;
                  case "invalid_argument":
                    rejectPromise(new InvalidArgumentError(errMsg));
                    return;
                  case "permission_denied":
                    rejectPromise(new PermissionDeniedError(errMsg));
                    return;
                  default:
                    rejectPromise(
                      new ComputerUseError(
                        errMsg,
                        String(parsed.code || "operation_failed"),
                        Boolean(parsed.recoverable),
                        errSent
                      )
                    );
                    return;
                }
              }
            } catch {
              // Fall through to generic failure below
            }
          }

          const detail = stderr.trim() || trimmed || `exit code ${code ?? "null"}`;
          rejectPromise(
            new ComputerUseError(`macOS AX helper failed (${actionLabel}): ${detail}`, "operation_failed", false, isMutating)
          );
        });
      });
    });
  }

  async releaseHeldInputs(): Promise<void> {
    for (const pid of [...this.activeChildPids]) {
      try {
        if (process.platform !== "win32") {
          process.kill(-pid, "SIGTERM");
        } else {
          process.kill(pid, "SIGTERM");
        }
      } catch {}
      this.activeChildPids.delete(pid);
    }

    for (const tmp of [...this.activeTempFiles]) {
      try {
        unlinkSync(tmp);
      } catch {}
      this.activeTempFiles.delete(tmp);
    }

    const buttons = [...this.heldMouseButtons];
    this.heldMouseButtons.clear();
    const keys = [...this.heldKeys.values()];
    this.heldKeys.clear();

    await Promise.all([
      ...buttons.map((btn) =>
        this.runHelper(["pointer-op", "--op", "up", "--button", btn], 600, true).catch(() => {})
      ),
      ...keys.map((hk) => {
        const upArgs = ["key", "--key", hk.key, "--op", "up"];
        if (hk.modifiers.length > 0) upArgs.push("--modifiers", hk.modifiers.join(","));
        if (hk.pid) upArgs.push("--pid", String(hk.pid));
        if (hk.window_id) upArgs.push("--window-id", String(hk.window_id));
        return this.runHelper(upArgs, 600, true).catch(() => {});
      }),
    ]);
  }

  private rememberState(stateId: string, record: { appRef: AppRef; tree: UIElement[] }): void {
    if (this.activeStates.has(stateId)) {
      this.activeStates.delete(stateId);
    }
    this.activeStates.set(stateId, record);
    while (this.activeStates.size > MAX_RETAINED_STATES) {
      const oldestKey = this.activeStates.keys().next().value;
      if (oldestKey === undefined) break;
      this.activeStates.delete(oldestKey);
    }
  }

  private resolveTrackedElement(target: { type: "element"; state_id?: string; index?: number; handle?: string }): {
    appRef: AppRef;
    elem: UIElement;
    stateId: string;
  } {
    const stateId = target.state_id;
    if (!stateId || !this.activeStates.has(stateId)) {
      throw new StaleHandleError(target.handle ?? target.index ?? "unknown", stateId);
    }
    const { appRef, tree } = this.activeStates.get(stateId)!;
    const resolved = resolveElementWithAmbiguity(tree, target);
    if (resolved.ambiguous) {
      throw new AmbiguousElementError(
        `Target matched ${resolved.count} elements. Specify a unique index or AXIdentifier handle.`,
        []
      );
    }
    if (!resolved.element) {
      throw new ElementNotFoundError(`Element target not found: ${target.handle ?? target.index}`);
    }
    return { appRef, elem: resolved.element, stateId };
  }

  private async resolveAppFromAppRef(appRef?: AppRef): Promise<AppInfo | undefined> {
    if (!appRef) return undefined;
    const apps = await this.listApps();
    if (typeof appRef.pid === "number" && appRef.pid > 0) {
      const byPid = apps.find((a) => a.pid === appRef.pid);
      if (byPid) return byPid;
      throw new AppNotFoundError(`pid=${appRef.pid} (process not running or exited)`);
    }
    if (appRef.bundle_id) {
      const lowerBid = appRef.bundle_id.toLowerCase();
      const found = apps.find((a) => a.bundle_id?.toLowerCase() === lowerBid);
      if (found) return found;
    }
    if (appRef.name) {
      const rawLower = appRef.name.trim().toLowerCase();
      const cleaned = rawLower.replace(/\.app$/i, "");
      const canonicalBid = CANONICAL_MACOS_BUNDLE_ALIASES[cleaned];
      if (canonicalBid) {
        const byAliasBid = apps.find((a) => a.bundle_id?.toLowerCase() === canonicalBid);
        if (byAliasBid) return byAliasBid;
      }
      const exact = apps.find((a) => {
        const names = appCandidateNames(a);
        return names.includes(cleaned) || names.includes(rawLower) || a.bundle_id?.toLowerCase() === rawLower;
      });
      if (exact) return exact;
      const partial = apps.find((a) => appCandidateNames(a).some((n) => n.includes(cleaned)));
      if (partial) return partial;

      try {
        const resolvedHelper = await this.runHelper<AppInfo>(["resolve-app", "--query", appRef.name], 4000, false);
        if (resolvedHelper && resolvedHelper.pid > 0) {
          return resolvedHelper;
        }
      } catch {}
    }
    if (appRef.window_id && !appRef.pid && !appRef.name && !appRef.bundle_id) {
      try {
        const winMeta = await this.runHelper<{ pid: number }>(
          ["window-info", "--window-id", String(appRef.window_id)],
          4000,
          false
        );
        if (winMeta?.pid) {
          const byWinPid = apps.find((a) => a.pid === winMeta.pid);
          if (byWinPid) return byWinPid;
          return { pid: winMeta.pid, name: `pid-${winMeta.pid}`, active: false };
        }
      } catch (winErr) {
        if (winErr instanceof WindowNotFoundError) throw winErr;
      }
      throw new WindowNotFoundError(appRef.window_id);
    }
    throw new AppNotFoundError(appRef.name || appRef.bundle_id || String(appRef.pid || "unknown"));
  }

  private async resolvePidFromAppRef(appRef?: AppRef): Promise<number | undefined> {
    const app = await this.resolveAppFromAppRef(appRef);
    return app?.pid;
  }

  async listApps(): Promise<AppInfo[]> {
    return this.runHelper<AppInfo[]>(["list-apps"], 10000, false);
  }

  async listWindows(appRef?: AppRef): Promise<WindowInfo[]> {
    if (appRef?.pid) {
      return this.runHelper<WindowInfo[]>(["list-windows", "--pid", String(appRef.pid)], 10000, false);
    }
    const windows = await this.runHelper<WindowInfo[]>(["list-windows"], 10000, false);
    if (appRef?.window_id) {
      return windows.filter((w) => w.id === appRef.window_id);
    }
    if (appRef?.bundle_id) {
      const lower = appRef.bundle_id.toLowerCase();
      return windows.filter((w) => w.bundle_id?.toLowerCase() === lower);
    }
    if (appRef?.name) {
      const lower = appRef.name.trim().replace(/\.app$/i, "").toLowerCase();
      const canonicalBid = CANONICAL_MACOS_BUNDLE_ALIASES[lower];
      const directMatches = windows.filter(
        (w) =>
          w.app_name.toLowerCase().includes(lower) ||
          (w.bundle_name && w.bundle_name.toLowerCase().includes(lower)) ||
          (canonicalBid && w.bundle_id?.toLowerCase() === canonicalBid)
      );
      if (directMatches.length > 0) return directMatches;
      const resolved = await this.resolveAppFromAppRef({ name: appRef.name }).catch(() => undefined);
      if (resolved?.pid) {
        return windows.filter((w) => w.pid === resolved.pid);
      }
      return [];
    }
    return windows;
  }

  async getActiveWindow(): Promise<WindowInfo | null> {
    const windows = await this.listWindows();
    return windows.find((w) => w.is_focused) || windows[0] || null;
  }

  async getAppState(
    appRef: AppRef,
    options: { detail?: "compact" | "full"; include_screenshot?: boolean; native_resolution?: boolean } = {}
  ): Promise<AppState> {
    const pid = await this.resolvePidFromAppRef(appRef);
    if (!pid) {
      throw new AppNotFoundError(appRef.name || String(appRef.pid || appRef.bundle_id));
    }

    const helperArgs = ["inspect", "--pid", String(pid), "--max-depth", "20", "--max-nodes", "3000"];
    if (appRef.window_id) {
      helperArgs.push("--window-id", String(appRef.window_id));
    }

    const data = await this.runHelper<{
      app: AppInfo;
      active_window?: WindowInfo;
      elements: UIElement[];
    }>(helperArgs, 12000, false);

    const windowId = appRef.window_id ?? data.active_window?.id ?? pid;
    const tree = assignHandlesToTree(windowId, data.elements || []);

    const canonicalRef: AppRef = {
      pid: data.app.pid,
      name: data.app.name,
      bundle_id: data.app.bundle_id,
      window_id: appRef.window_id ?? data.active_window?.id,
    };

    const stateId = `s_${randomUUID().slice(0, 8)}`;
    this.rememberState(stateId, { appRef: canonicalRef, tree });

    let screenshotBase64: string | undefined;
    let screenshotMeta: ScreenshotMetadata | undefined;
    let screenshotErr: string | undefined;
    let screenshotErrCode: string | undefined;

    if (options.include_screenshot) {
      try {
        const shot = await this.takeScreenshot({
          window_id: canonicalRef.window_id,
          native_resolution: options.native_resolution,
        });
        const { base64, ...meta } = shot;
        screenshotBase64 = base64;
        screenshotMeta = meta;
      } catch (err: any) {
        screenshotErr = err?.message || String(err);
        screenshotErrCode = err instanceof ComputerUseError ? err.code : "operation_failed";
      }
    }

    let totalNodes = 0;
    const countWalk = (nodes: UIElement[]) => {
      for (const n of nodes) {
        totalNodes++;
        if (n.children) countWalk(n.children);
      }
    };
    countWalk(tree);

    return {
      state_id: stateId,
      app: data.app,
      active_window: data.active_window,
      tree,
      element_count: totalNodes,
      timestamp: Date.now(),
      screenshot_base64: screenshotBase64,
      ...(screenshotMeta ? { screenshot: screenshotMeta } : {}),
      ...(screenshotErr ? { screenshot_error: screenshotErr } : {}),
      ...(screenshotErrCode ? { screenshot_error_code: screenshotErrCode } : {}),
    };
  }

  async takeScreenshot(options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    if (options.window_id !== undefined && options.display_id !== undefined) {
      throw new InvalidArgumentError("Specify either window_id or display_id for screenshot, not both");
    }
    if (options.window_id !== undefined && (!Number.isInteger(options.window_id) || options.window_id <= 0)) {
      throw new InvalidArgumentError("window_id must be a positive integer");
    }
    if (options.display_id !== undefined && (!Number.isInteger(options.display_id) || options.display_id < 1)) {
      throw new InvalidArgumentError("display_id must be a 1-based positive display index");
    }
    if (options.output_path !== undefined && (typeof options.output_path !== "string" || !options.output_path.trim())) {
      throw new InvalidArgumentError("output_path must be a non-empty file path string");
    }

    // 1. Validate target window_id / display_id and preflight Screen Recording permission before invoking screencapture
    let winBounds: Rectangle | undefined;
    let screenRecordingGranted: boolean | undefined;

    if (options.window_id !== undefined) {
      const winInfo = await this.runHelper<{
        ok: boolean;
        id: number;
        pid: number;
        bounds: Rectangle;
        screen_recording: boolean;
      }>(["window-info", "--window-id", String(options.window_id)], 5000, false);
      winBounds = winInfo.bounds;
      screenRecordingGranted = Boolean(winInfo.screen_recording);
    }

    const screenInfo = await this.getScreenInfo().catch(() => null);
    if (
      options.display_id !== undefined &&
      screenInfo &&
      typeof screenInfo.displays === "number" &&
      options.display_id > screenInfo.displays
    ) {
      throw new InvalidArgumentError(
        `display_id ${options.display_id} out of range (displays=${screenInfo.displays})`
      );
    }

    if (screenRecordingGranted === undefined) {
      const perms = await this.checkPermissions();
      screenRecordingGranted = perms.screen_recording;
    }

    if (!screenRecordingGranted) {
      throw new PermissionDeniedError(
        "Screen Recording permission is not granted on macOS. Enable Screen Recording for your terminal or IDE in System Settings -> Privacy & Security -> Screen Recording.",
        "screen_recording"
      );
    }

    const tempFile = join(tmpdir(), `zov-cap-${randomUUID().slice(0, 8)}.png`);
    const args = ["-x", "-t", "png"];

    if (options.window_id !== undefined) {
      // -o omits the ~112pt macOS window drop shadow so raster aligns directly with window bounds
      args.push("-o", "-l", String(options.window_id));
    } else if (options.display_id !== undefined) {
      args.push("-D", String(options.display_id));
    }
    args.push(tempFile);

    this.activeTempFiles.add(tempFile);
    try {
      await execFile("/usr/sbin/screencapture", args, { timeout: 10000 });
      let buffer = await readFile(tempFile);

      let rawWidth = 1920;
      let rawHeight = 1080;
      if (
        buffer.length >= 24 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47
      ) {
        rawWidth = buffer.readUInt32BE(16);
        rawHeight = buffer.readUInt32BE(20);
      }

      let backingScale =
        screenInfo?.main_display?.scale && screenInfo.main_display.scale > 0
          ? screenInfo.main_display.scale
          : 2;

      let captureBounds: Rectangle | undefined = winBounds;
      if (options.display_id !== undefined && Array.isArray(screenInfo?.displays_detail)) {
        const byDisp = screenInfo.displays_detail[options.display_id - 1];
        if (byDisp?.scale && byDisp.scale > 0) {
          backingScale = byDisp.scale;
        }
        if (byDisp?.bounds) {
          captureBounds = byDisp.bounds;
        }
      } else if (options.window_id !== undefined && winBounds && Array.isArray(screenInfo?.displays_detail)) {
        const cx = winBounds.x + winBounds.width / 2;
        const cy = winBounds.y + winBounds.height / 2;
        const matchDisp = screenInfo.displays_detail.find(
          (d) =>
            cx >= d.bounds.x &&
            cx <= d.bounds.x + d.bounds.width &&
            cy >= d.bounds.y &&
            cy <= d.bounds.y + d.bounds.height
        );
        if (matchDisp?.scale && matchDisp.scale > 0) {
          backingScale = matchDisp.scale;
        }
      } else if (!captureBounds && Array.isArray(screenInfo?.displays_detail)) {
        const mainDisp = screenInfo.displays_detail.find((d) => d.is_main) || screenInfo.displays_detail[0];
        if (mainDisp?.bounds) {
          captureBounds = mainDisp.bounds;
        }
      }

      const pointWidth = Math.max(1, Math.round(rawWidth / backingScale));
      const pointHeight = Math.max(1, Math.round(rawHeight / backingScale));

      let compositeBoundsMismatch = false;
      let boundsWarning: string | undefined;
      if (
        winBounds &&
        winBounds.width > 0 &&
        winBounds.height > 0 &&
        (Math.abs(pointWidth - winBounds.width) > 2 || Math.abs(pointHeight - winBounds.height) > 2)
      ) {
        compositeBoundsMismatch = true;
        boundsWarning = `Captured window raster (${pointWidth}x${pointHeight}pt) differs from primary window bounds (${winBounds.width}x${winBounds.height}pt) due to an attached child popover or sheet; prefer semantic element targets or verify offset.`;
      }

      let finalWidth = rawWidth;
      let finalHeight = rawHeight;
      let effectiveScaleFactor = backingScale;

      if (!options.native_resolution && backingScale > 1 && (pointWidth !== rawWidth || pointHeight !== rawHeight)) {
        await this.runHelper(
          [
            "downsample-png",
            "--in",
            tempFile,
            "--out",
            tempFile,
            "--width",
            String(pointWidth),
            "--height",
            String(pointHeight),
          ],
          8000,
          false
        );
        buffer = await readFile(tempFile);
        finalWidth = pointWidth;
        finalHeight = pointHeight;
        effectiveScaleFactor = 1;
      }

      let savedOutputPath: string | undefined;
      if (options.output_path) {
        savedOutputPath = resolve(options.output_path);
        await mkdir(dirname(savedOutputPath), { recursive: true });
        await writeFile(savedOutputPath, buffer);
      }

      await unlink(tempFile).catch(() => {});
      this.activeTempFiles.delete(tempFile);

      return {
        base64: buffer.toString("base64"),
        width: finalWidth,
        height: finalHeight,
        scale_factor: effectiveScaleFactor,
        native_scale_factor: backingScale,
        point_width: pointWidth,
        point_height: pointHeight,
        ...(captureBounds ? { bounds: captureBounds } : {}),
        ...(winBounds ? { window_bounds: winBounds } : {}),
        ...(compositeBoundsMismatch
          ? {
              captured_point_size: { width: pointWidth, height: pointHeight },
              composite_bounds_mismatch: true,
              bounds_warning: boundsWarning,
            }
          : {}),
        ...(savedOutputPath ? { output_path: savedOutputPath } : {}),
      };
    } catch (err: any) {
      await unlink(tempFile).catch(() => {});
      this.activeTempFiles.delete(tempFile);
      if (err instanceof ComputerUseError) {
        throw err;
      }
      if (err?.killed || err?.signal === "SIGTERM" || err?.code === "ETIMEDOUT") {
        throw new TimeoutError("screencapture", 10000, false);
      }
      throw new ComputerUseError(`Failed to take screenshot: ${err.message}`, "operation_failed");
    }
  }

  async getScreenInfo(): Promise<{
    displays: number;
    main_display: { width: number; height: number; scale: number; pixel_width?: number; pixel_height?: number };
    displays_detail?: Array<{
      id: number;
      is_main: boolean;
      bounds: { x: number; y: number; width: number; height: number };
      scale: number;
    }>;
    platform: string;
  }> {
    return this.runHelper(["screen-info"], 5000, false);
  }

  async launchApp(nameOrBundleId: string, activate = false): Promise<AppInfo> {
    if (!nameOrBundleId || typeof nameOrBundleId !== "string" || !nameOrBundleId.trim()) {
      throw new InvalidArgumentError("Application name or bundle identifier must be a non-empty string");
    }
    const trimmed = nameOrBundleId.trim();
    const isBundleId = /^[a-zA-Z0-9_-]+(\.[a-zA-Z0-9_-]+)+$/.test(trimmed) && !trimmed.endsWith(".app");
    const openArgs = isBundleId ? ["-b", trimmed] : ["-a", trimmed];
    if (!activate) {
      openArgs.unshift("-g");
    }
    try {
      await execFile("open", openArgs, { timeout: 10000 });
    } catch (err: any) {
      throw new AppNotFoundError(`${trimmed} (${err?.message || "open failed"})`);
    }

    const cleaned = trimmed.replace(/\.app$/i, "").split(/[\\/]/).pop()?.toLowerCase() || trimmed.toLowerCase();
    const canonicalBid = CANONICAL_MACOS_BUNDLE_ALIASES[cleaned];

    for (let attempt = 0; attempt < 12; attempt++) {
      await new Promise((r) => setTimeout(r, 250));
      const apps = await this.listApps();
      const app = apps.find((a) => {
        const names = appCandidateNames(a);
        return (
          names.includes(cleaned) ||
          names.includes(trimmed.toLowerCase()) ||
          a.bundle_id?.toLowerCase() === trimmed.toLowerCase() ||
          (canonicalBid && a.bundle_id?.toLowerCase() === canonicalBid)
        );
      });
      if (app && app.pid > 0) return app;

      if (attempt >= 2) {
        try {
          const resolved = await this.runHelper<AppInfo>(["resolve-app", "--query", trimmed], 3000, false);
          if (resolved && resolved.pid > 0) return resolved;
        } catch {}
      }
    }

    throw new AppNotFoundError(
      `Launched '${trimmed}', but no running GUI process was detected after 3s`
    );
  }

  async focusApp(appRef: AppRef): Promise<boolean> {
    const pid = await this.resolvePidFromAppRef(appRef).catch(() => undefined);
    if (!pid) return false;
    const res = await this.runHelper<{ ok: boolean }>(["focus-app", "--pid", String(pid)], 5000, true);
    return Boolean(res?.ok);
  }

  private assertWindowId(windowId: number): number {
    if (typeof windowId !== "number" || !Number.isInteger(windowId) || windowId <= 0) {
      throw new InvalidArgumentError(`window_id must be a positive integer (got ${String(windowId)})`);
    }
    return windowId;
  }

  async focusWindow(windowId: number): Promise<boolean> {
    this.assertWindowId(windowId);
    const res = await this.runHelper<{ ok: boolean }>(
      ["window-op", "--op", "focus", "--window-id", String(windowId)],
      8000,
      true
    );
    return Boolean(res?.ok);
  }

  async moveWindow(windowId: number, x: number, y: number): Promise<boolean> {
    this.assertWindowId(windowId);
    assertFiniteCoord(x, "x");
    assertFiniteCoord(y, "y");
    const res = await this.runHelper<{ ok: boolean }>(
      ["window-op", "--op", "move", "--window-id", String(windowId), "--x", String(Math.round(x)), "--y", String(Math.round(y))],
      8000,
      true
    );
    return Boolean(res?.ok);
  }

  async resizeWindow(windowId: number, width: number, height: number): Promise<boolean> {
    this.assertWindowId(windowId);
    assertFiniteCoord(width, "width");
    assertFiniteCoord(height, "height");
    if (width <= 10 || height <= 10) {
      throw new InvalidArgumentError("Window width and height must be > 10");
    }
    const res = await this.runHelper<{ ok: boolean }>(
      [
        "window-op",
        "--op",
        "resize",
        "--window-id",
        String(windowId),
        "--width",
        String(Math.round(width)),
        "--height",
        String(Math.round(height)),
      ],
      8000,
      true
    );
    return Boolean(res?.ok);
  }

  async minimizeWindow(windowId: number): Promise<boolean> {
    this.assertWindowId(windowId);
    const res = await this.runHelper<{ ok: boolean }>(
      ["window-op", "--op", "minimize", "--window-id", String(windowId)],
      8000,
      true
    );
    return Boolean(res?.ok);
  }

  async maximizeWindow(windowId: number): Promise<boolean> {
    this.assertWindowId(windowId);
    const res = await this.runHelper<{ ok: boolean }>(
      ["window-op", "--op", "maximize", "--window-id", String(windowId)],
      8000,
      true
    );
    return Boolean(res?.ok);
  }

  async movePointer(x: number, y: number): Promise<ActionResult> {
    assertFiniteCoord(x, "x");
    assertFiniteCoord(y, "y");
    const rx = Math.round(x);
    const ry = Math.round(y);
    await this.runHelper(["pointer-op", "--op", "move", "--x", String(rx), "--y", String(ry)], 5000, true);
    return {
      ok: true,
      action: "move_pointer",
      action_sent: true,
      receipt: `Dispatched CoreGraphics mouse move to (${rx}, ${ry})`,
    };
  }

  async click(target: Target, options: ClickOptions = {}): Promise<ActionResult> {
    const button = options.button || "left";
    const clickCount = options.clickCount ?? 1;
    if (!Number.isInteger(clickCount) || clickCount < 1 || clickCount > 10) {
      throw new InvalidArgumentError("clickCount must be an integer between 1 and 10");
    }
    const strategy = options.strategy || "auto";
    const mods = assertValidModifiers(options.modifiers, "click");

    if (target.type === "element") {
      const { appRef, elem } = this.resolveTrackedElement(target);
      const targetWinId = elem.window_id ?? appRef.window_id;
      const advertisesAXPress =
        elem.actions.includes("AXPress") ||
        elem.actions.includes("press") ||
        elem.capabilities.includes("pressable");
      const canUseAXPress =
        strategy !== "event" &&
        advertisesAXPress &&
        button === "left" &&
        clickCount === 1 &&
        mods.length === 0 &&
        Array.isArray(elem.ax_path) &&
        appRef.pid;

      // 1. Background-first semantic AXPress ONLY when element truly advertises AXPress
      if (canUseAXPress) {
        try {
          const axArgs = [
            "act-element",
            "--pid",
            String(appRef.pid),
            "--path",
            JSON.stringify(elem.ax_path),
            "--action",
            "AXPress",
            "--expected-role",
            elem.role,
          ];
          if (targetWinId) axArgs.push("--expected-window-id", String(targetWinId));
          if (elem.identifier) axArgs.push("--expected-identifier", elem.identifier);
          if (elem.name) axArgs.push("--expected-name", elem.name);
          if (!elem.identifier && !elem.name && elem.bounds) {
            axArgs.push(
              "--expected-bounds",
              `${elem.bounds.x},${elem.bounds.y},${elem.bounds.width},${elem.bounds.height}`
            );
          }

          await this.runHelper(axArgs, 8000, true);
          return {
            ok: true,
            action: "click",
            action_sent: true,
            receipt: `Dispatched background AXPress on ${elem.role} "${elem.name}" (pid=${appRef.pid}, zero focus steal)`,
            target,
          };
        } catch (axErr: any) {
          if (
            axErr instanceof StaleHandleError ||
            axErr instanceof TimeoutError ||
            axErr instanceof AppNotFoundError ||
            (axErr instanceof ComputerUseError && axErr.actionSent)
          ) {
            throw axErr;
          }
          if (strategy === "a11y") {
            const shortcutHint = elem.description ? ` (hint: ${elem.description})` : "";
            throw new ComputerUseError(
              `Element ${elem.role} "${elem.name}" failed native AXPress${shortcutHint}: ${axErr.message}`,
              "action_unavailable",
              false,
              false
            );
          }
        }
      } else if (strategy === "a11y") {
        const actsInfo = elem.actions.length > 0 ? elem.actions.join(", ") : "none";
        const shortcutHint = elem.description ? `; ${elem.description}` : "";
        throw new ComputerUseError(
          `Element ${elem.role} "${elem.name}" does not advertise AXPress (actions: [${actsInfo}]${shortcutHint}). Retry with strategy="auto" or "event" when unoccluded.`,
          "action_unavailable",
          false,
          false
        );
      }

      // 2. Background SkyLight window-scoped click (strategy="auto") or HID fallback (strategy="event")
      if (!elem.bounds || elem.bounds.width <= 0 || elem.bounds.height <= 0) {
        throw new ComputerUseError(
          `Element ${elem.role} "${elem.name}" lacks valid screen bounds for coordinate click`,
          "action_unavailable",
          false,
          false
        );
      }

      const targetX = Math.round(elem.bounds.x + elem.bounds.width / 2);
      const targetY = Math.round(elem.bounds.y + elem.bounds.height / 2);
      const coordArgs = [
        "click-coord",
        "--x",
        String(targetX),
        "--y",
        String(targetY),
        "--button",
        button,
        "--count",
        String(clickCount),
        "--restore-cursor",
        "1",
      ];
      if (mods.length > 0) {
        coordArgs.push("--modifiers", mods.join(","));
      }
      if (appRef.pid) {
        coordArgs.push("--require-pid", String(appRef.pid));
      }
      if (targetWinId) {
        coordArgs.push("--window-id", String(targetWinId));
      }
      if (strategy === "event") {
        coordArgs.push("--force-hid", "1");
      }

      const clickRes = await this.runHelper<{ mode?: string }>(coordArgs, 10000, true);
      const viaSkyLight = clickRes?.mode === "skylight_background";
      return {
        ok: true,
        action: "click",
        action_sent: true,
        receipt: viaSkyLight
          ? `Dispatched background SkyLight ${button} click (${clickCount}x) on ${elem.role} "${elem.name}" at (${targetX}, ${targetY}) (pid=${appRef.pid}, zero focus steal)`
          : `Dispatched occlusion-verified ${button} click (${clickCount}x) on ${elem.role} "${elem.name}" at (${targetX}, ${targetY})`,
        target,
      };
    }

    // Coordinate target
    if (strategy === "a11y") {
      throw new InvalidArgumentError(`strategy="a11y" requires an element target`);
    }

    const cx = Math.round(assertFiniteCoord(target.x, "target.x"));
    const cy = Math.round(assertFiniteCoord(target.y, "target.y"));
    const coordArgs = [
      "click-coord",
      "--x",
      String(cx),
      "--y",
      String(cy),
      "--button",
      button,
      "--count",
      String(clickCount),
    ];
    if (mods.length > 0) {
      coordArgs.push("--modifiers", mods.join(","));
    }
    if (options.appRef && strategy !== "event") {
      const resolved = await this.resolveAppFromAppRef(options.appRef);
      if (resolved?.pid) {
        coordArgs.push("--require-pid", String(resolved.pid));
      }
      if (options.appRef.window_id) {
        coordArgs.push("--window-id", String(options.appRef.window_id));
      }
    } else if (strategy === "event") {
      coordArgs.push("--force-hid", "1");
    }

    const rawClickRes = await this.runHelper<{ mode?: string }>(coordArgs, 10000, true);
    return {
      ok: true,
      action: "click",
      action_sent: true,
      receipt:
        rawClickRes?.mode === "skylight_background"
          ? `Dispatched background SkyLight ${button} click (${clickCount}x) at (${cx}, ${cy}) (zero focus steal)`
          : `Dispatched CoreGraphics ${button} click (${clickCount}x) at (${cx}, ${cy})`,
      target,
    };
  }

  async doubleClick(target: Target, options: ClickOptions = {}): Promise<ActionResult> {
    return this.click(target, { ...options, clickCount: 2 });
  }

  async tripleClick(target: Target, options: ClickOptions = {}): Promise<ActionResult> {
    return this.click(target, { ...options, clickCount: 3 });
  }

  async rightClick(target: Target, options: ClickOptions = {}): Promise<ActionResult> {
    return this.click(target, { ...options, button: "right" });
  }

  async mouseDown(button: "left" | "right" | "middle" = "left"): Promise<ActionResult> {
    await this.runHelper(["pointer-op", "--op", "down", "--button", button], 5000, true);
    this.heldMouseButtons.add(button);
    return {
      ok: true,
      action: "mouse_down",
      action_sent: true,
      receipt: `Dispatched CoreGraphics mouse_down (${button})`,
    };
  }

  async mouseUp(button: "left" | "right" | "middle" = "left"): Promise<ActionResult> {
    await this.runHelper(["pointer-op", "--op", "up", "--button", button], 5000, true);
    this.heldMouseButtons.delete(button);
    return {
      ok: true,
      action: "mouse_up",
      action_sent: true,
      receipt: `Dispatched CoreGraphics mouse_up (${button})`,
    };
  }

  async drag(toX: number, toY: number, fromX?: number, fromY?: number): Promise<ActionResult> {
    const rToX = Math.round(assertFiniteCoord(toX, "toX"));
    const rToY = Math.round(assertFiniteCoord(toY, "toY"));
    const args = ["pointer-op", "--op", "drag", "--to-x", String(rToX), "--to-y", String(rToY)];
    if (fromX !== undefined || fromY !== undefined) {
      const rFromX = Math.round(assertFiniteCoord(fromX, "fromX"));
      const rFromY = Math.round(assertFiniteCoord(fromY, "fromY"));
      args.push("--from-x", String(rFromX), "--from-y", String(rFromY));
    }
    await this.runHelper(args, 10000, true);
    return {
      ok: true,
      action: "left_click_drag",
      action_sent: true,
      receipt: `Dragged pointer to (${rToX}, ${rToY})`,
    };
  }

  async scroll(options: ScrollOptions): Promise<ActionResult> {
    const rawDeltaY =
      options.deltaY ??
      options.delta ??
      (options.direction === "up" ? -100 : options.direction === "down" ? 100 : 0);
    const rawDeltaX =
      options.deltaX ?? (options.direction === "left" ? -100 : options.direction === "right" ? 100 : 0);

    const deltaY = Math.round(assertFiniteCoord(rawDeltaY, "deltaY"));
    const deltaX = Math.round(assertFiniteCoord(rawDeltaX, "deltaX"));

    if (options.strategy === "a11y") {
      if (!options.target || options.target.type !== "element") {
        throw new InvalidArgumentError(`scroll with strategy="a11y" requires an element target`);
      }
      const { appRef, elem, stateId } = this.resolveTrackedElement(options.target);
      if (!appRef.pid || !Array.isArray(elem.ax_path)) {
        throw new ComputerUseError(
          `Element "${elem.name}" has no native AX path bound in state ${stateId}`,
          "action_unavailable",
          false,
          false
        );
      }
      const targetWinId = elem.window_id ?? appRef.window_id;
      const axScrollArgs = [
        "act-element",
        "--pid",
        String(appRef.pid),
        "--path",
        JSON.stringify(elem.ax_path),
        "--action",
        "scroll",
        "--delta-y",
        String(deltaY),
        "--delta-x",
        String(deltaX),
        "--expected-role",
        elem.role,
      ];
      if (targetWinId) axScrollArgs.push("--expected-window-id", String(targetWinId));
      if (elem.identifier) axScrollArgs.push("--expected-identifier", elem.identifier);
      if (elem.name) axScrollArgs.push("--expected-name", elem.name);
      await this.runHelper(axScrollArgs, 8000, true);
      return {
        ok: true,
        action: "scroll",
        action_sent: true,
        receipt: `Dispatched semantic AXScroll on ${elem.role} "${elem.name}": deltaY=${deltaY}, deltaX=${deltaX} (pid=${appRef.pid}, zero focus steal)`,
        target: options.target,
      };
    }

    const scrollArgs = ["pointer-op", "--op", "scroll", "--delta-y", String(deltaY), "--delta-x", String(deltaX)];

    if (options.target) {
      if (options.target.type === "element") {
        const { appRef, elem } = this.resolveTrackedElement(options.target);
        const targetWinId = elem.window_id ?? appRef.window_id;
        if (!elem.bounds || elem.bounds.width <= 0 || elem.bounds.height <= 0) {
          throw new ComputerUseError(
            `Element ${elem.role} "${elem.name}" lacks valid screen bounds for targeted scroll`,
            "action_unavailable",
            false,
            false
          );
        }
        const sx = Math.round(elem.bounds.x + elem.bounds.width / 2);
        const sy = Math.round(elem.bounds.y + elem.bounds.height / 2);
        if (options.strategy !== "event" && appRef.pid) {
          scrollArgs.push("--pid", String(appRef.pid), "--x", String(sx), "--y", String(sy));
          if (targetWinId) {
            scrollArgs.push("--window-id", String(targetWinId));
          }
        } else {
          await this.movePointer(sx, sy);
        }
      } else if (options.target.type === "coordinate") {
        const sx = Math.round(assertFiniteCoord(options.target.x, "target.x"));
        const sy = Math.round(assertFiniteCoord(options.target.y, "target.y"));
        if (options.appRef && options.strategy !== "event") {
          const resolved = await this.resolveAppFromAppRef(options.appRef);
          if (resolved?.pid) {
            scrollArgs.push("--pid", String(resolved.pid), "--x", String(sx), "--y", String(sy));
            if (options.appRef.window_id) {
              scrollArgs.push("--window-id", String(options.appRef.window_id));
            }
          } else {
            await this.movePointer(sx, sy);
          }
        } else {
          await this.movePointer(sx, sy);
        }
      }
    } else if (options.appRef && options.strategy !== "event") {
      const resolved = await this.resolveAppFromAppRef(options.appRef);
      if (resolved?.pid) {
        scrollArgs.push("--pid", String(resolved.pid));
        if (options.appRef.window_id) {
          scrollArgs.push("--window-id", String(options.appRef.window_id));
        }
      }
    }

    await this.runHelper(scrollArgs, 5000, true);
    return {
      ok: true,
      action: "scroll",
      action_sent: true,
      receipt: `Dispatched scroll: deltaY=${deltaY}, deltaX=${deltaX}`,
    };
  }

  async typeText(text: string, options?: TypeOptions, target?: Target): Promise<ActionResult> {
    if (options?.strategy === "a11y" && (!target || target.type !== "element")) {
      throw new ComputerUseError(
        `type/type_text with strategy="a11y" requires an editable element target (or use set_value)`,
        "action_unavailable",
        false,
        false
      );
    }

    let trackedElementAppRef: AppRef | undefined;
    if (target?.type === "element") {
      const { appRef, elem } = this.resolveTrackedElement(target);
      trackedElementAppRef = {
        ...appRef,
        ...(elem.window_id ? { window_id: elem.window_id } : {}),
      };
      if (!isEditableElement(elem)) {
        throw new ComputerUseError(
          `Target element ${elem.role} "${elem.name}" is not editable; refusing to click non-editable control during typeText`,
          "not_settable",
          false,
          false
        );
      }

      if (options?.strategy !== "event") {
        try {
          return await this.setValue(target, text);
        } catch (setErr: any) {
          if (
            setErr instanceof StaleHandleError ||
            setErr instanceof TimeoutError ||
            setErr instanceof AppNotFoundError ||
            (setErr instanceof ComputerUseError && setErr.actionSent) ||
            options?.strategy === "a11y"
          ) {
            throw setErr;
          }
          // Editable custom control rejected AXValue write; fall through to click + scoped Unicode typing
        }
      }
    }

    const effectiveAppRef = options?.appRef ?? trackedElementAppRef;
    const resolvedApp = effectiveAppRef ? await this.resolveAppFromAppRef(effectiveAppRef) : undefined;

    if (options?.strategy === "event" && resolvedApp && !resolvedApp.active) {
      throw new ComputerUseError(
        `Target app "${resolvedApp.name}" (pid=${resolvedApp.pid}) is not frontmost; activate first or omit strategy="event"`,
        "foreground_required",
        false,
        false
      );
    }

    let mutatedOs = false;
    try {
      if (target) {
        await this.click(target, {
          strategy: options?.strategy === "event" ? "event" : options?.strategy,
          appRef: effectiveAppRef,
        });
        mutatedOs = true;
        await new Promise((r) => setTimeout(r, 80));
      }

      if (options?.clearFirst) {
        await this.pressKey("a", ["cmd"], { appRef: effectiveAppRef, strategy: options?.strategy });
        mutatedOs = true;
        await this.pressKey("backspace", [], { appRef: effectiveAppRef, strategy: options?.strategy });
      }

      const helperArgs = ["type-unicode", "--text", text];
      // Always scope to resolvedApp.pid when strategy !== "event" to eliminate TOCTOU window-switch leaks
      const useScopedPid = Boolean(resolvedApp && options?.strategy !== "event");
      if (useScopedPid && resolvedApp) {
        helperArgs.push("--pid", String(resolvedApp.pid));
        if (effectiveAppRef?.window_id) {
          helperArgs.push("--window-id", String(effectiveAppRef.window_id));
        }
      }

      const dynamicTimeoutMs = Math.min(60000, Math.max(15000, text.length * 8 + 5000));
      await this.runHelper(helperArgs, dynamicTimeoutMs, true);
      return {
        ok: true,
        action: "type_text",
        action_sent: true,
        receipt:
          useScopedPid && resolvedApp
            ? `Typed ${text.length} characters via SkyLight window session (pid=${resolvedApp.pid}, zero focus steal)`
            : `Typed ${text.length} characters`,
        target,
      };
    } catch (err: any) {
      rethrowWithMutatedState(err, mutatedOs);
    }
  }

  async pressKey(key: string, modifiers: string[] = [], options?: KeyOptions): Promise<ActionResult> {
    if (typeof key !== "string" || key.length === 0) {
      throw new InvalidArgumentError("key must be a non-empty string");
    }
    if (!Array.isArray(modifiers)) {
      throw new InvalidArgumentError("modifiers must be an array of modifier strings");
    }
    const cleanModifiers = assertValidModifiers(modifiers, "pressKey");
    assertValidMacOSKeyOrChord(key, "pressKey");

    if (options?.strategy === "a11y") {
      throw new ComputerUseError(
        `key/press_key does not support strategy="a11y"; use perform_action or strategy="auto"/"event"`,
        "action_unavailable",
        false,
        false
      );
    }

    if (options?.repeat !== undefined && (!Number.isInteger(options.repeat) || options.repeat < 1 || options.repeat > 100)) {
      throw new InvalidArgumentError("repeat must be an integer between 1 and 100");
    }

    const resolvedApp = options?.appRef ? await this.resolveAppFromAppRef(options.appRef) : undefined;
    if (options?.strategy === "event" && resolvedApp && !resolvedApp.active) {
      throw new ComputerUseError(
        `Target app "${resolvedApp.name}" (pid=${resolvedApp.pid}) is not frontmost; activate first before strategy="event" key dispatch`,
        "foreground_required",
        false,
        false
      );
    }

    const helperArgs = ["key", "--key", key];
    if (cleanModifiers.length > 0) {
      helperArgs.push("--modifiers", cleanModifiers.join(","));
    }
    if (options?.repeat && options.repeat > 1) {
      helperArgs.push("--repeat", String(options.repeat));
    }

    // Always pass --pid when resolvedApp is provided and strategy !== "event" to eliminate TOCTOU leaks
    const useScopedPid = Boolean(resolvedApp && options?.strategy !== "event");
    if (useScopedPid && resolvedApp) {
      helperArgs.push("--pid", String(resolvedApp.pid));
      if (options?.appRef?.window_id) {
        helperArgs.push("--window-id", String(options.appRef.window_id));
      }
    }

    await this.runHelper(helperArgs, 15000, true);
    const modDesc = cleanModifiers.length ? ` with ${cleanModifiers.join("+")}` : "";
    return {
      ok: true,
      action: "press_key",
      action_sent: true,
      receipt:
        useScopedPid && resolvedApp
          ? `Pressed key: ${key}${modDesc} (SkyLight window session pid=${resolvedApp.pid}, zero focus steal)`
          : `Pressed key: ${key}${modDesc}${resolvedApp ? ` (frontmost pid=${resolvedApp.pid})` : ""}`,
    };
  }

  async holdKey(
    key: string,
    durationMs = 500,
    modifiers: string[] = [],
    options?: KeyOptions
  ): Promise<ActionResult> {
    if (typeof key !== "string" || key.length === 0) {
      throw new InvalidArgumentError("key must be a non-empty string");
    }
    if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0 || durationMs > 10000) {
      throw new InvalidArgumentError("duration_ms must be a finite number between 0 and 10000");
    }
    if (!Array.isArray(modifiers)) {
      throw new InvalidArgumentError("modifiers must be an array of modifier strings");
    }
    const cleanModifiers = assertValidModifiers(modifiers, "holdKey");
    assertValidMacOSKeyOrChord(key, "holdKey");

    if (options?.strategy === "a11y") {
      throw new ComputerUseError(
        `hold_key does not support strategy="a11y"; use strategy="auto" or "event"`,
        "action_unavailable",
        false,
        false
      );
    }

    const resolvedApp = options?.appRef ? await this.resolveAppFromAppRef(options.appRef) : undefined;
    if (options?.strategy === "event" && resolvedApp && !resolvedApp.active) {
      throw new ComputerUseError(
        `Target app "${resolvedApp.name}" (pid=${resolvedApp.pid}) is not frontmost; activate first before strategy="event" key dispatch`,
        "foreground_required",
        false,
        false
      );
    }

    const roundedMs = Math.round(durationMs);
    const helperArgs = ["key", "--key", key, "--hold-ms", String(roundedMs)];
    if (cleanModifiers.length > 0) {
      helperArgs.push("--modifiers", cleanModifiers.join(","));
    }
    const useScopedPid = Boolean(resolvedApp && options?.strategy !== "event");
    if (useScopedPid && resolvedApp) {
      helperArgs.push("--pid", String(resolvedApp.pid));
      if (options?.appRef?.window_id) {
        helperArgs.push("--window-id", String(options.appRef.window_id));
      }
    }

    const trackId = randomUUID();
    this.heldKeys.set(trackId, {
      key,
      modifiers: cleanModifiers,
      pid: useScopedPid ? resolvedApp?.pid : undefined,
      window_id: useScopedPid ? options?.appRef?.window_id : undefined,
    });

    try {
      await this.runHelper(helperArgs, Math.max(15000, roundedMs + 5000), true);
      this.heldKeys.delete(trackId);
    } catch (err) {
      if (this.heldKeys.has(trackId)) {
        this.heldKeys.delete(trackId);
        const upArgs = ["key", "--key", key, "--op", "up"];
        if (cleanModifiers.length > 0) upArgs.push("--modifiers", cleanModifiers.join(","));
        if (useScopedPid && resolvedApp) {
          upArgs.push("--pid", String(resolvedApp.pid));
          if (options?.appRef?.window_id) upArgs.push("--window-id", String(options.appRef.window_id));
        }
        await this.runHelper(upArgs, 800, true).catch(() => {});
      }
      throw err;
    }

    const modDesc = cleanModifiers.length ? ` with ${cleanModifiers.join("+")}` : "";
    return {
      ok: true,
      action: "hold_key",
      action_sent: true,
      receipt: `Held key: ${key}${modDesc} for ${roundedMs}ms${useScopedPid && resolvedApp ? ` (pid=${resolvedApp.pid}, zero focus steal)` : ""}`,
    };
  }

  async hotkey(keys: string[], options?: KeyOptions): Promise<ActionResult> {
    if (!Array.isArray(keys) || keys.length === 0) {
      throw new InvalidArgumentError("Hotkey requires at least one key");
    }
    for (const k of keys) {
      if (typeof k !== "string" || k.length === 0) {
        throw new InvalidArgumentError("Every key in hotkey 'keys' array must be a non-empty string");
      }
    }
    const mainKey = keys[keys.length - 1];
    const modifiers = keys.slice(0, keys.length - 1);
    return this.pressKey(mainKey, modifiers, options);
  }

  async setValue(target: Target, value: string): Promise<ActionResult> {
    if (target.type !== "element") {
      throw new InvalidArgumentError("setValue requires an element target");
    }
    return this.performElementAction(target, "setValue", value);
  }

  async performAction(target: Target, actionName: string): Promise<ActionResult> {
    if (target.type !== "element") {
      throw new InvalidArgumentError("performAction requires an element target");
    }
    return this.performElementAction(target, actionName);
  }

  private async performElementAction(
    target: { type: "element"; state_id?: string; index?: number; handle?: string },
    action: string,
    value?: string
  ): Promise<ActionResult> {
    const { appRef, elem, stateId } = this.resolveTrackedElement(target);
    if (!appRef.pid || !Array.isArray(elem.ax_path)) {
      throw new ComputerUseError(
        `Element "${elem.name}" has no native AX path bound in state ${stateId}`,
        "operation_failed"
      );
    }

    const targetWinId = elem.window_id ?? appRef.window_id;
    const helperArgs = [
      "act-element",
      "--pid",
      String(appRef.pid),
      "--path",
      JSON.stringify(elem.ax_path),
      "--action",
      action,
      "--expected-role",
      elem.role,
    ];
    if (targetWinId) {
      helperArgs.push("--expected-window-id", String(targetWinId));
    }
    if (elem.identifier) {
      helperArgs.push("--expected-identifier", elem.identifier);
    }
    if (elem.name) {
      helperArgs.push("--expected-name", elem.name);
    }
    if (!elem.identifier && !elem.name && elem.bounds) {
      helperArgs.push(
        "--expected-bounds",
        `${elem.bounds.x},${elem.bounds.y},${elem.bounds.width},${elem.bounds.height}`
      );
    }
    if (value !== undefined) {
      helperArgs.push("--value", value);
    }

    await this.runHelper(helperArgs, 8000, true);

    if (action === "setValue") {
      return {
        ok: true,
        action: "set_value",
        action_sent: true,
        receipt: `Set value of ${elem.role} "${elem.name}" (${(value ?? "").length} chars, pid=${appRef.pid}, zero focus steal)`,
      };
    }

    return {
      ok: true,
      action: "perform_action",
      action_sent: true,
      receipt: `Executed ${action} on ${elem.role} "${elem.name}" (pid=${appRef.pid}, zero focus steal)`,
    };
  }

  async readClipboard(): Promise<string> {
    const { stdout } = await execFile("pbpaste", [], { timeout: 5000 });
    return stdout;
  }

  async writeClipboard(text: string): Promise<boolean> {
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn("pbcopy");
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        rejectPromise(new TimeoutError("pbcopy", 5000, true));
      }, 5000);
      child.stdin.write(text, "utf8");
      child.stdin.end();
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolvePromise(true);
        else rejectPromise(new ComputerUseError(`pbcopy exited with code ${code}`, "operation_failed"));
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        rejectPromise(new ComputerUseError(`pbcopy failed: ${err.message}`, "operation_failed"));
      });
    });
  }

  async checkPermissions(): Promise<PermissionReport> {
    try {
      const res = await this.runHelper<{ accessibility: boolean; screen_recording: boolean }>(["permissions"], 5000, false);
      return {
        accessibility: Boolean(res?.accessibility),
        screen_recording: Boolean(res?.screen_recording),
      };
    } catch {
      return { accessibility: false, screen_recording: false };
    }
  }

  async requestAccess(_types?: ("accessibility" | "screen_recording")[]): Promise<PermissionReport> {
    // Strictly read-only per zov-computer-use contract: never pop System Settings windows
    return this.checkPermissions();
  }
}
