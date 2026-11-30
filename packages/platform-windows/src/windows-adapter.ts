import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
        `${context}: unrecognized modifier '${mod}' (expected ctrl/alt/shift/cmd/win)`
      );
    }
    out.push(norm);
  }
  return out;
}

function resolveNativeHelperPath(): string {
  const distDir = dirname(fileURLToPath(import.meta.url));
  return join(distDir, "bin", "windows-uia-helper.exe");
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

/**
 * Windows Platform Adapter.
 * Powered by compiled native C# `windows-uia-helper.exe` (Windows UI Automation + Win32 SendInput/PrintWindow).
 * Zero PowerShell string interpolation, zero shell execution, background-first InvokePattern, ScrollPattern & ValuePattern.
 */
export class WindowsAdapter implements PlatformAdapter {
  readonly platform = "win32" as const;
  readonly status = "verified" as const;

  /** @internal */
  public activeStates = new Map<string, { appRef: AppRef; tree: UIElement[] }>();
  /** @internal */
  public helperPath = resolveNativeHelperPath();
  /** @internal */
  public helperArgsPrefix: string[] = [];

  private heldMouseButtons = new Set<"left" | "right" | "middle">();
  private heldKeys = new Map<string, { key: string; modifiers: string[] }>();
  private activeChildPids = new Set<number>();
  private activeTempFiles = new Set<string>();

  /** @internal */
  public async runHelper<T>(args: string[], timeoutMs = 15000, isMutating = false): Promise<T> {
    if (!existsSync(this.helperPath)) {
      throw new ComputerUseError(
        `Native Windows UIA helper binary not found at ${this.helperPath}. Run 'npm run build' on Windows (.NET Framework csc.exe built into Windows 10/11).`,
        "operation_failed",
        false,
        false
      );
    }

    const actionLabel = args[0] || "helper";
    const fullArgs =
      this.helperArgsPrefix.length > 0
        ? [...this.helperArgsPrefix, ...args]
        : [...args, "--parent-pid", String(process.pid)];

    return new Promise<T>((resolvePromise, rejectPromise) => {
      const child = spawn(this.helperPath, fullArgs, {
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const pid = child.pid;
      if (pid) this.activeChildPids.add(pid);

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      let killEscalationTimer: NodeJS.Timeout | undefined;

      const terminateChildTree = (force: boolean) => {
        if (!pid) return;
        try {
          if (process.platform === "win32") {
            if (force) {
              const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
                windowsHide: true,
                stdio: "ignore",
              });
              killer.unref?.();
            } else {
              child.kill("SIGTERM");
            }
          } else {
            process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
          }
        } catch {
          try {
            child.kill(force ? "SIGKILL" : "SIGTERM");
          } catch {}
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildTree(false);
        killEscalationTimer = setTimeout(() => terminateChildTree(true), 250);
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
            new ComputerUseError(
              `Windows UIA helper failed to spawn: ${err.message}`,
              "operation_failed",
              false,
              false
            )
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
                `Windows UIA helper terminated by signal ${signal} (${actionLabel})`,
                "operation_cancelled",
                true,
                isMutating
              )
            );
            return;
          }

          const trimmed = stdout.replace(/^\uFEFF/, "").trim();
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
                  `Invalid JSON from Windows UIA helper (${actionLabel}): ${parseErr.message}`,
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
              // Fall through
            }
          }

          const detail = stderr.trim() || trimmed || `exit code ${code ?? "null"}`;
          rejectPromise(
            new ComputerUseError(
              `Windows UIA helper failed (${actionLabel}): ${detail}`,
              "operation_failed",
              false,
              isMutating
            )
          );
        });
      });
    });
  }

  async releaseHeldInputs(): Promise<void> {
    for (const pid of [...this.activeChildPids]) {
      try {
        process.kill(pid, "SIGTERM");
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
        `Target matched ${resolved.count} elements. Specify a unique index or AutomationId handle.`,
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
      const targetId = appRef.bundle_id.toLowerCase();
      const found = apps.find((a) => a.bundle_id?.toLowerCase() === targetId);
      if (found) return found;
    }
    if (appRef.name) {
      const lower = appRef.name.replace(/\.exe$/i, "").toLowerCase();
      const exact = apps.find(
        (a) => a.name.toLowerCase() === lower || a.bundle_id?.toLowerCase() === `${lower}.exe`
      );
      if (exact) return exact;
      const partial = apps.find((a) => a.name.toLowerCase().includes(lower));
      if (partial) return partial;
    }
    if (appRef.window_id && !appRef.pid && !appRef.name && !appRef.bundle_id) {
      const wins = await this.listWindows();
      const win = wins.find((w) => w.id === appRef.window_id);
      if (win) {
        const byWinPid = apps.find((a) => a.pid === win.pid);
        if (byWinPid) return byWinPid;
        return { pid: win.pid, name: win.app_name, bundle_id: win.bundle_id, active: win.is_focused };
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
      const lower = appRef.name.replace(/\.exe$/i, "").toLowerCase();
      return windows.filter((w) => w.app_name.toLowerCase().includes(lower));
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
    if (options.output_path !== undefined && (typeof options.output_path !== "string" || !options.output_path.trim())) {
      throw new InvalidArgumentError("output_path must be a non-empty file path string");
    }

    const tempFile = join(tmpdir(), `zov-wincap-${randomUUID().slice(0, 8)}.png`);
    const args = ["screenshot", "--out", tempFile];

    if (options.window_id !== undefined) {
      if (!Number.isInteger(options.window_id) || options.window_id <= 0) {
        throw new InvalidArgumentError("window_id must be a positive integer");
      }
      args.push("--window-id", String(options.window_id));
    } else if (options.display_id !== undefined) {
      if (!Number.isInteger(options.display_id) || options.display_id < 1) {
        throw new InvalidArgumentError("display_id must be a 1-based positive display index");
      }
      args.push("--display-id", String(options.display_id));
    }

    this.activeTempFiles.add(tempFile);
    try {
      const meta = await this.runHelper<{
        ok: boolean;
        width: number;
        height: number;
        scale_factor: number;
        point_width: number;
        point_height: number;
        bounds?: Rectangle;
      }>(args, 10000, false);

      const buffer = await readFile(tempFile);
      let savedOutputPath: string | undefined;
      if (options.output_path) {
        savedOutputPath = resolve(options.output_path);
        await mkdir(dirname(savedOutputPath), { recursive: true });
        await writeFile(savedOutputPath, buffer);
      }

      await unlink(tempFile).catch(() => {});
      this.activeTempFiles.delete(tempFile);

      const width = meta?.width || 1920;
      const height = meta?.height || 1080;
      const scaleFactor = meta?.scale_factor && meta.scale_factor > 0 ? meta.scale_factor : 1;

      return {
        base64: buffer.toString("base64"),
        width,
        height,
        scale_factor: scaleFactor,
        point_width: meta?.point_width || Math.round(width / scaleFactor),
        point_height: meta?.point_height || Math.round(height / scaleFactor),
        ...(meta?.bounds ? { bounds: meta.bounds } : {}),
        ...(options.window_id && meta?.bounds ? { window_bounds: meta.bounds } : {}),
        ...(savedOutputPath ? { output_path: savedOutputPath } : {}),
      };
    } catch (err: any) {
      await unlink(tempFile).catch(() => {});
      this.activeTempFiles.delete(tempFile);
      throw err;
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

  async launchApp(nameOrPath: string, activate = true): Promise<AppInfo> {
    if (!nameOrPath || typeof nameOrPath !== "string" || !nameOrPath.trim()) {
      throw new InvalidArgumentError("Application name or executable path must be a non-empty string");
    }

    const res = await this.runHelper<{ ok: boolean; pid: number }>(
      ["launch-app", "--target", nameOrPath, "--activate", activate ? "1" : "0"],
      10000,
      true
    );

    const cleaned = nameOrPath.replace(/\.exe$/i, "").split(/[\\/]/).pop()?.toLowerCase() || nameOrPath.toLowerCase();
    for (let attempt = 0; attempt < 6; attempt++) {
      await new Promise((r) => setTimeout(r, 250));
      const apps = await this.listApps();
      if (res?.pid && res.pid > 0) {
        const byPid = apps.find((a) => a.pid === res.pid);
        if (byPid) return byPid;
      }
      const byName = apps.find(
        (a) =>
          a.name.toLowerCase() === cleaned ||
          a.bundle_id?.toLowerCase() === `${cleaned}.exe` ||
          a.bundle_id?.toLowerCase() === nameOrPath.toLowerCase()
      );
      if (byName) return byName;
    }

    return { pid: res?.pid || 0, name: nameOrPath, active: activate };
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
      receipt: `Dispatched Win32 SendInput mouse move to (${rx}, ${ry})`,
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
      const canUseUiaInvoke =
        strategy !== "event" &&
        advertisesAXPress &&
        button === "left" &&
        clickCount === 1 &&
        mods.length === 0 &&
        Array.isArray(elem.ax_path) &&
        appRef.pid;

      if (canUseUiaInvoke) {
        try {
          const uiaArgs = [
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
          if (targetWinId) uiaArgs.push("--expected-window-id", String(targetWinId));
          if (elem.identifier) uiaArgs.push("--expected-identifier", elem.identifier);
          if (elem.name) uiaArgs.push("--expected-name", elem.name);
          if (!elem.identifier && !elem.name && elem.bounds) {
            uiaArgs.push(
              "--expected-bounds",
              `${elem.bounds.x},${elem.bounds.y},${elem.bounds.width},${elem.bounds.height}`
            );
          }

          await this.runHelper(uiaArgs, 8000, true);
          return {
            ok: true,
            action: "click",
            action_sent: true,
            receipt: `Dispatched background UIA Invoke on ${elem.role} "${elem.name}" (pid=${appRef.pid}, zero focus steal)`,
            target,
          };
        } catch (uiaErr: any) {
          if (
            uiaErr instanceof StaleHandleError ||
            uiaErr instanceof TimeoutError ||
            uiaErr instanceof AppNotFoundError ||
            (uiaErr instanceof ComputerUseError && uiaErr.actionSent)
          ) {
            throw uiaErr;
          }
          if (strategy === "a11y") {
            const shortcutHint = elem.description ? ` (hint: ${elem.description})` : "";
            throw new ComputerUseError(
              `Element ${elem.role} "${elem.name}" failed native UIA Invoke${shortcutHint}: ${uiaErr.message}`,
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
          `Element ${elem.role} "${elem.name}" does not advertise UIA Invoke (actions: [${actsInfo}]${shortcutHint}). Retry with strategy="auto" or "event" when unoccluded.`,
          "action_unavailable",
          false,
          false
        );
      }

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

      await this.runHelper(coordArgs, 10000, true);
      return {
        ok: true,
        action: "click",
        action_sent: true,
        receipt: `Dispatched occlusion-verified Win32 ${button} click (${clickCount}x) on ${elem.role} "${elem.name}" at (${targetX}, ${targetY})`,
        target,
      };
    }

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
    }

    await this.runHelper(coordArgs, 10000, true);
    return {
      ok: true,
      action: "click",
      action_sent: true,
      receipt: `Dispatched Win32 SendInput ${button} click (${clickCount}x) at (${cx}, ${cy})`,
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
      receipt: `Dispatched Win32 mouse_down (${button})`,
    };
  }

  async mouseUp(button: "left" | "right" | "middle" = "left"): Promise<ActionResult> {
    await this.runHelper(["pointer-op", "--op", "up", "--button", button], 5000, true);
    this.heldMouseButtons.delete(button);
    return {
      ok: true,
      action: "mouse_up",
      action_sent: true,
      receipt: `Dispatched Win32 mouse_up (${button})`,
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
      (options.direction === "up" ? -120 : options.direction === "down" ? 120 : 0);
    const rawDeltaX =
      options.deltaX ?? (options.direction === "left" ? -120 : options.direction === "right" ? 120 : 0);

    const deltaY = Math.round(assertFiniteCoord(rawDeltaY, "deltaY"));
    const deltaX = Math.round(assertFiniteCoord(rawDeltaX, "deltaX"));

    let trackedAppRef: AppRef | undefined;
    let trackedElem: UIElement | undefined;
    let trackedStateId: string | undefined;

    if (options.target?.type === "element") {
      const resolved = this.resolveTrackedElement(options.target);
      trackedAppRef = {
        ...resolved.appRef,
        ...(resolved.elem.window_id ? { window_id: resolved.elem.window_id } : {}),
      };
      trackedElem = resolved.elem;
      trackedStateId = resolved.stateId;
    }

    if (options.strategy === "a11y") {
      if (!options.target || options.target.type !== "element" || !trackedElem || !trackedAppRef) {
        throw new InvalidArgumentError(`scroll with strategy="a11y" requires an element target`);
      }
      if (!trackedAppRef.pid || !Array.isArray(trackedElem.ax_path)) {
        throw new ComputerUseError(
          `Element "${trackedElem.name}" has no native UIA path bound in state ${trackedStateId}`,
          "action_unavailable",
          false,
          false
        );
      }
      const targetWinId = trackedElem.window_id ?? trackedAppRef.window_id;
      const uiaScrollArgs = [
        "act-element",
        "--pid",
        String(trackedAppRef.pid),
        "--path",
        JSON.stringify(trackedElem.ax_path),
        "--action",
        "scroll",
        "--delta-y",
        String(deltaY),
        "--delta-x",
        String(deltaX),
        "--expected-role",
        trackedElem.role,
      ];
      if (targetWinId) uiaScrollArgs.push("--expected-window-id", String(targetWinId));
      if (trackedElem.identifier) uiaScrollArgs.push("--expected-identifier", trackedElem.identifier);
      if (trackedElem.name) uiaScrollArgs.push("--expected-name", trackedElem.name);
      await this.runHelper(uiaScrollArgs, 8000, true);
      return {
        ok: true,
        action: "scroll",
        action_sent: true,
        receipt: `Dispatched background UIA ScrollPattern on ${trackedElem.role} "${trackedElem.name}": deltaY=${deltaY}, deltaX=${deltaX} (pid=${trackedAppRef.pid}, zero focus steal)`,
        target: options.target,
      };
    }

    const effectiveAppRef = options.appRef ?? trackedAppRef;
    const resolvedApp = effectiveAppRef ? await this.resolveAppFromAppRef(effectiveAppRef) : undefined;

    // On Windows, if the target app is in the background, attempt zero-focus UIA ScrollPattern if available,
    // otherwise fail closed with foreground_required instead of scrolling the active foreground window!
    if (resolvedApp && !resolvedApp.active) {
      if (
        options.strategy !== "event" &&
        trackedElem &&
        trackedAppRef?.pid &&
        Array.isArray(trackedElem.ax_path) &&
        (trackedElem.capabilities.includes("scrollable") || trackedElem.actions.includes("scroll"))
      ) {
        const targetWinId = trackedElem.window_id ?? trackedAppRef.window_id;
        const uiaScrollArgs = [
          "act-element",
          "--pid",
          String(trackedAppRef.pid),
          "--path",
          JSON.stringify(trackedElem.ax_path),
          "--action",
          "scroll",
          "--delta-y",
          String(deltaY),
          "--delta-x",
          String(deltaX),
          "--expected-role",
          trackedElem.role,
        ];
        if (targetWinId) uiaScrollArgs.push("--expected-window-id", String(targetWinId));
        if (trackedElem.identifier) uiaScrollArgs.push("--expected-identifier", trackedElem.identifier);
        if (trackedElem.name) uiaScrollArgs.push("--expected-name", trackedElem.name);
        await this.runHelper(uiaScrollArgs, 8000, true);
        return {
          ok: true,
          action: "scroll",
          action_sent: true,
          receipt: `Dispatched background UIA ScrollPattern on ${trackedElem.role} "${trackedElem.name}": deltaY=${deltaY}, deltaX=${deltaX} (pid=${trackedAppRef.pid}, zero focus steal)`,
          target: options.target,
        };
      }
      throw new ComputerUseError(
        `Target app "${resolvedApp.name}" (pid=${resolvedApp.pid}) is in the background on Windows; pass a scrollable element target with UIA ScrollPattern or focus the window before wheel scroll.`,
        "foreground_required",
        false,
        false
      );
    }

    let scrollX: number | undefined;
    let scrollY: number | undefined;

    if (options.target) {
      if (options.target.type === "coordinate") {
        scrollX = Math.round(assertFiniteCoord(options.target.x, "target.x"));
        scrollY = Math.round(assertFiniteCoord(options.target.y, "target.y"));
        await this.movePointer(scrollX, scrollY);
      } else if (options.target.type === "element" && trackedElem) {
        if (!trackedElem.bounds || trackedElem.bounds.width <= 0 || trackedElem.bounds.height <= 0) {
          throw new ComputerUseError(
            `Element ${trackedElem.role} "${trackedElem.name}" lacks valid screen bounds for targeted scroll`,
            "action_unavailable",
            false,
            false
          );
        }
        scrollX = Math.round(trackedElem.bounds.x + trackedElem.bounds.width / 2);
        scrollY = Math.round(trackedElem.bounds.y + trackedElem.bounds.height / 2);
        await this.movePointer(scrollX, scrollY);
      }
    }

    const scrollArgs = ["pointer-op", "--op", "scroll", "--delta-y", String(deltaY), "--delta-x", String(deltaX)];
    if (resolvedApp?.pid && options.strategy !== "event") {
      scrollArgs.push("--require-pid", String(resolvedApp.pid));
      if (scrollX !== undefined && scrollY !== undefined) {
        scrollArgs.push("--x", String(scrollX), "--y", String(scrollY));
      }
    }

    await this.runHelper(scrollArgs, 5000, true);
    return {
      ok: true,
      action: "scroll",
      action_sent: true,
      receipt: `Dispatched Win32 scroll: deltaY=${deltaY}, deltaX=${deltaX}`,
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
          // Fall through to foreground check BEFORE clicking target
        }
      }
    }

    const effectiveAppRef = options?.appRef ?? trackedElementAppRef;
    const resolvedApp = effectiveAppRef ? await this.resolveAppFromAppRef(effectiveAppRef) : undefined;
    if (resolvedApp && !resolvedApp.active) {
      throw new ComputerUseError(
        `Target app "${resolvedApp.name}" (pid=${resolvedApp.pid}) is not focused on Windows; pass an editable element target for zero-focus UIA setValue, or focus the window before raw keystroke injection.`,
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
        await this.pressKey("a", ["ctrl"], { appRef: effectiveAppRef, strategy: options?.strategy });
        mutatedOs = true;
        await this.pressKey("backspace", [], { appRef: effectiveAppRef, strategy: options?.strategy });
      }

      const dynamicTimeoutMs = Math.min(60000, Math.max(15000, text.length * 8 + 5000));
      await this.runHelper(["type-unicode", "--text", text], dynamicTimeoutMs, true);
      return {
        ok: true,
        action: "type_text",
        action_sent: true,
        receipt: `Typed ${text.length} characters via Win32 SendInput Unicode`,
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
    if (resolvedApp && !resolvedApp.active) {
      throw new ComputerUseError(
        `Target app "${resolvedApp.name}" (pid=${resolvedApp.pid}) is in the background on Windows; activate the window first or use semantic click/set_value/perform_action to avoid typing into the active window.`,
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

    await this.runHelper(helperArgs, 15000, true);
    const modDesc = cleanModifiers.length ? ` with ${cleanModifiers.join("+")}` : "";
    return {
      ok: true,
      action: "press_key",
      action_sent: true,
      receipt: `Pressed key: ${key}${modDesc}${resolvedApp ? ` (frontmost pid=${resolvedApp.pid})` : ""}`,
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

    if (options?.strategy === "a11y") {
      throw new ComputerUseError(
        `hold_key does not support strategy="a11y"; use strategy="auto" or "event"`,
        "action_unavailable",
        false,
        false
      );
    }

    const resolvedApp = options?.appRef ? await this.resolveAppFromAppRef(options.appRef) : undefined;
    if (resolvedApp && !resolvedApp.active) {
      throw new ComputerUseError(
        `Target app "${resolvedApp.name}" (pid=${resolvedApp.pid}) is in the background on Windows; activate the window first before hold_key.`,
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
    if (resolvedApp?.pid) {
      helperArgs.push("--pid", String(resolvedApp.pid));
    }

    const trackId = randomUUID();
    this.heldKeys.set(trackId, { key, modifiers: cleanModifiers });

    try {
      await this.runHelper(helperArgs, Math.max(15000, roundedMs + 5000), true);
      this.heldKeys.delete(trackId);
    } catch (err) {
      if (this.heldKeys.has(trackId)) {
        this.heldKeys.delete(trackId);
        const upArgs = ["key", "--key", key, "--op", "up"];
        if (cleanModifiers.length > 0) upArgs.push("--modifiers", cleanModifiers.join(","));
        await this.runHelper(upArgs, 800, true).catch(() => {});
      }
      throw err;
    }

    const modDesc = cleanModifiers.length ? ` with ${cleanModifiers.join("+")}` : "";
    return {
      ok: true,
      action: "hold_key",
      action_sent: true,
      receipt: `Held key: ${key}${modDesc} for ${roundedMs}ms`,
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
        `Element "${elem.name}" has no native UIA path bound in state ${stateId}`,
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
    const res = await this.runHelper<{ text: string }>(["clipboard", "--op", "read"], 5000, false);
    return res?.text ?? "";
  }

  async writeClipboard(text: string): Promise<boolean> {
    await this.runHelper(["clipboard", "--op", "write", "--text", text], 5000, true);
    return true;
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
    return this.checkPermissions();
  }
}
