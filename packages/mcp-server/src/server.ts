import { readFileSync } from "node:fs";
import {
  type AppRef,
  type AppState,
  type CompactUIElement,
  type PlatformAdapter,
  AmbiguousElementError,
  AppNotFoundError,
  ComputerUseError,
  ElementNotFoundError,
  InvalidArgumentError,
  UnsupportedPlatformError,
  computeStateDiff,
  getPlatformCapabilities,
  normalizeModifiersInput,
  redactElementSecrets,
  reduceToCompactState,
  validateSafeOutputPath,
} from "@zov/core";
import { MacOSAdapter } from "@zov/platform-macos";
import { WindowsAdapter } from "@zov/platform-windows";
import { LinuxAdapter } from "@zov/platform-linux";
import { TOOLS_MANIFEST, type ToolDefinition } from "./tools-manifest.js";

const MAX_RETAINED_STATES = 64;
const MAX_STDIO_LINE_BYTES = 2 * 1024 * 1024;
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2026-07-28",
]);

const MANIFEST_BY_NAME = new Map<string, ToolDefinition>(
  TOOLS_MANIFEST.map((tool) => [tool.name, tool])
);

const PLATFORM_AGNOSTIC_TOOLS = new Set([
  "get_capabilities",
  "stop_computer_control",
  "wait",
  "request_access",
]);

const ALLOWED_APP_REF_KEYS = new Set(["pid", "name", "bundle_id", "window_id"]);
const ALLOWED_COORD_TARGET_KEYS = new Set(["type", "x", "y", "frame_id"]);
const ALLOWED_ELEMENT_TARGET_KEYS = new Set(["type", "state_id", "index", "handle", "name", "role"]);

const CLICKABLE_COMPACT_ROLES = new Set([
  "button",
  "link",
  "menuitem",
  "tab",
  "checkbox",
  "radiobutton",
  "popupbutton",
  "cell",
  "row",
]);

const EDITABLE_COMPACT_ROLES = new Set([
  "textfield",
  "textarea",
  "combobox",
  "searchfield",
  "securetextfield",
]);

export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface McpRichResponse {
  __mcpContentBlocks: McpContentBlock[];
}

function isMcpRichResponse(val: unknown): val is McpRichResponse {
  return Boolean(val && typeof val === "object" && Array.isArray((val as McpRichResponse).__mcpContentBlocks));
}

function readServerVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf-8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {}
  return "1.0.0";
}

const SERVER_VERSION = readServerVersion();

function sanitizeState(rawState: AppState): AppState {
  return {
    ...rawState,
    tree: Array.isArray(rawState.tree) ? rawState.tree.map(redactElementSecrets) : [],
  };
}

function stripBase64FromState(state: AppState): { cleanState: AppState; screenshotBase64?: string } {
  const { screenshot_base64, ...rest } = state;
  return {
    cleanState: rest,
    screenshotBase64: typeof screenshot_base64 === "string" && screenshot_base64.length > 0 ? screenshot_base64 : undefined,
  };
}

function validateTargetObject(target: any, toolName: string): void {
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    throw new InvalidArgumentError(`${toolName}: 'target' must be an object`);
  }
  if (target.type !== "element" && target.type !== "coordinate") {
    throw new InvalidArgumentError(`${toolName}: target.type must be 'element' or 'coordinate'`);
  }
  if (target.type === "coordinate") {
    for (const k of Object.keys(target)) {
      if (!ALLOWED_COORD_TARGET_KEYS.has(k)) {
        throw new InvalidArgumentError(
          `${toolName}: unknown coordinate target field '${k}' (allowed: type, x, y, frame_id)`
        );
      }
    }
    if (
      typeof target.x !== "number" ||
      typeof target.y !== "number" ||
      !Number.isFinite(target.x) ||
      !Number.isFinite(target.y) ||
      Math.abs(target.x) > 100_000 ||
      Math.abs(target.y) > 100_000
    ) {
      throw new InvalidArgumentError(`${toolName}: coordinate target requires finite x and y within [-100000, 100000]`);
    }
    if (target.frame_id !== undefined && typeof target.frame_id !== "string") {
      throw new InvalidArgumentError(`${toolName}: coordinate target 'frame_id' must be a string`);
    }
  } else {
    for (const k of Object.keys(target)) {
      if (!ALLOWED_ELEMENT_TARGET_KEYS.has(k)) {
        throw new InvalidArgumentError(
          `${toolName}: unknown element target field '${k}' (allowed: type, state_id, index, handle, name, role)`
        );
      }
    }
    if (target.state_id !== undefined && (typeof target.state_id !== "string" || target.state_id.trim().length === 0)) {
      throw new InvalidArgumentError(`${toolName}: element target.state_id must be a non-empty string`);
    }
    if (target.handle !== undefined && (typeof target.handle !== "string" || target.handle.trim().length === 0)) {
      throw new InvalidArgumentError(`${toolName}: element target.handle must be a non-empty string`);
    }
    if (target.name !== undefined && typeof target.name !== "string") {
      throw new InvalidArgumentError(`${toolName}: element target.name must be a string`);
    }
    if (target.role !== undefined && (typeof target.role !== "string" || target.role.trim().length === 0)) {
      throw new InvalidArgumentError(`${toolName}: element target.role must be a non-empty string`);
    }
    const hasIndex = target.index !== undefined;
    const hasHandle = typeof target.handle === "string" && target.handle.length > 0;
    const hasName = typeof target.name === "string" && target.name.length > 0;
    if (hasIndex && (!Number.isInteger(target.index) || target.index < 0)) {
      throw new InvalidArgumentError(`${toolName}: element target.index must be a non-negative integer`);
    }
    if (!hasIndex && !hasHandle && !hasName) {
      throw new InvalidArgumentError(`${toolName}: element target requires 'index' or 'handle'`);
    }
  }
}

function validateAppRefObject(appRef: Record<string, any>, toolName: string): void {
  for (const k of Object.keys(appRef)) {
    if (!ALLOWED_APP_REF_KEYS.has(k)) {
      throw new InvalidArgumentError(
        `${toolName}: unknown app_ref field '${k}' (allowed: pid, name, bundle_id, window_id)`
      );
    }
  }
  if (appRef.pid !== undefined && (!Number.isInteger(appRef.pid) || appRef.pid <= 0)) {
    throw new InvalidArgumentError(`${toolName}: 'app_ref.pid' must be a positive integer`);
  }
  if (appRef.window_id !== undefined && (!Number.isInteger(appRef.window_id) || appRef.window_id <= 0)) {
    throw new InvalidArgumentError(`${toolName}: 'app_ref.window_id' must be a positive integer`);
  }
  if (appRef.name !== undefined && (typeof appRef.name !== "string" || appRef.name.trim().length === 0)) {
    throw new InvalidArgumentError(`${toolName}: 'app_ref.name' must be a non-empty string`);
  }
  if (appRef.bundle_id !== undefined && (typeof appRef.bundle_id !== "string" || appRef.bundle_id.trim().length === 0)) {
    throw new InvalidArgumentError(`${toolName}: 'app_ref.bundle_id' must be a non-empty string`);
  }
  if (
    toolName !== "list_windows" &&
    appRef.pid === undefined &&
    appRef.name === undefined &&
    appRef.bundle_id === undefined &&
    appRef.window_id === undefined
  ) {
    throw new InvalidArgumentError(
      `${toolName}: 'app_ref' must specify at least one of 'pid', 'name', 'bundle_id', or 'window_id'`
    );
  }
}

function validateToolArgs(toolDef: ToolDefinition, args: Record<string, any>): void {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new InvalidArgumentError(`${toolDef.name}: arguments must be a JSON object`);
  }

  const props = toolDef.inputSchema.properties || {};
  for (const argKey of Object.keys(args)) {
    if (!Object.prototype.hasOwnProperty.call(props, argKey)) {
      const allowedList = Object.keys(props);
      throw new InvalidArgumentError(
        `${toolDef.name}: unknown argument '${argKey}'${allowedList.length ? ` (allowed: ${allowedList.join(", ")})` : " (tool accepts no arguments)"}`
      );
    }
  }

  const required = toolDef.inputSchema.required || [];
  for (const reqKey of required) {
    if (args[reqKey] === undefined || args[reqKey] === null) {
      throw new InvalidArgumentError(`${toolDef.name}: missing required argument '${reqKey}'`);
    }
  }

  for (const [key, propRaw] of Object.entries(props)) {
    const val = args[key];
    if (val === undefined) continue;
    const prop = propRaw as Record<string, any>;

    if (prop.type === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new InvalidArgumentError(`${toolDef.name}: '${key}' must be a finite number`);
      }
      if (typeof prop.minimum === "number" && val < prop.minimum) {
        throw new InvalidArgumentError(`${toolDef.name}: '${key}' must be >= ${prop.minimum}`);
      }
      if (typeof prop.maximum === "number" && val > prop.maximum) {
        throw new InvalidArgumentError(`${toolDef.name}: '${key}' must be <= ${prop.maximum}`);
      }
    } else if (prop.type === "string") {
      if (typeof val !== "string") {
        throw new InvalidArgumentError(`${toolDef.name}: '${key}' must be a string`);
      }
      if (Array.isArray(prop.enum) && !prop.enum.includes(val)) {
        throw new InvalidArgumentError(
          `${toolDef.name}: '${key}' must be one of [${prop.enum.join(", ")}]`
        );
      }
    } else if (prop.type === "boolean") {
      if (typeof val !== "boolean") {
        throw new InvalidArgumentError(`${toolDef.name}: '${key}' must be a boolean`);
      }
    } else if (prop.type === "array") {
      if (!Array.isArray(val)) {
        throw new InvalidArgumentError(`${toolDef.name}: '${key}' must be an array`);
      }
      const itemSchema = prop.items as Record<string, any> | undefined;
      if (itemSchema && typeof itemSchema === "object") {
        for (const item of val) {
          if (itemSchema.type === "string" && (typeof item !== "string" || item.length === 0)) {
            throw new InvalidArgumentError(`${toolDef.name}: every item in '${key}' must be a non-empty string`);
          }
          if (Array.isArray(itemSchema.enum) && !itemSchema.enum.includes(item)) {
            throw new InvalidArgumentError(
              `${toolDef.name}: every item in '${key}' must be one of [${itemSchema.enum.join(", ")}]`
            );
          }
        }
      }
    } else if (prop.type === "object") {
      if (typeof val !== "object" || val === null || Array.isArray(val)) {
        throw new InvalidArgumentError(`${toolDef.name}: '${key}' must be an object`);
      }
    }
  }

  if (args.modifiers !== undefined) {
    normalizeModifiersInput(args.modifiers, toolDef.name);
  }

  if (args.clickCount !== undefined && !Number.isInteger(args.clickCount)) {
    throw new InvalidArgumentError(`${toolDef.name}: 'clickCount' must be an integer between 1 and 10`);
  }
  if (args.repeat !== undefined && !Number.isInteger(args.repeat)) {
    throw new InvalidArgumentError(`${toolDef.name}: 'repeat' must be an integer between 0 and 100`);
  }
  if (args.window_id !== undefined && (!Number.isInteger(args.window_id) || args.window_id <= 0)) {
    throw new InvalidArgumentError(`${toolDef.name}: 'window_id' must be a positive integer`);
  }
  if (args.display_id !== undefined && (!Number.isInteger(args.display_id) || args.display_id < 1)) {
    throw new InvalidArgumentError(`${toolDef.name}: 'display_id' must be a positive integer`);
  }
  if (args.pid !== undefined && (!Number.isInteger(args.pid) || args.pid <= 0)) {
    throw new InvalidArgumentError(`${toolDef.name}: 'pid' must be a positive integer`);
  }
  if (args.output_path !== undefined) {
    validateSafeOutputPath(args.output_path);
  }
  if (args.app_ref !== undefined) {
    validateAppRefObject(args.app_ref, toolDef.name);
  }
  if (args.target !== undefined) {
    validateTargetObject(args.target, toolDef.name);
  }
  if (
    toolDef.name === "find_element" ||
    toolDef.name === "click_element" ||
    toolDef.name === "set_element_value"
  ) {
    if (typeof args.name !== "string" || args.name.trim().length === 0) {
      throw new InvalidArgumentError(`${toolDef.name}: 'name' must be a non-empty string`);
    }
    if (args.role !== undefined && (typeof args.role !== "string" || args.role.trim().length === 0)) {
      throw new InvalidArgumentError(`${toolDef.name}: 'role' must be a non-empty string`);
    }
  }
  if (toolDef.name === "perform_action") {
    if (typeof args.action !== "string" || args.action.trim().length === 0) {
      throw new InvalidArgumentError("perform_action: 'action' must be a non-empty string");
    }
  }

  if (toolDef.name === "left_click_drag") {
    const tx = args.toX ?? args.x;
    const ty = args.toY ?? args.y;
    if (
      typeof tx !== "number" ||
      typeof ty !== "number" ||
      !Number.isFinite(tx) ||
      !Number.isFinite(ty) ||
      Math.abs(tx) > 100_000 ||
      Math.abs(ty) > 100_000
    ) {
      throw new InvalidArgumentError("left_click_drag: requires finite target coordinates (toX/toY or x/y)");
    }
    if (args.fromX !== undefined || args.fromY !== undefined) {
      if (
        typeof args.fromX !== "number" ||
        typeof args.fromY !== "number" ||
        !Number.isFinite(args.fromX) ||
        !Number.isFinite(args.fromY)
      ) {
        throw new InvalidArgumentError("left_click_drag: both fromX and fromY must be finite numbers when provided");
      }
    }
  }

  if (toolDef.name === "press_key" || toolDef.name === "key" || toolDef.name === "hold_key") {
    const keyInput = args.key ?? args.text;
    if (typeof keyInput !== "string" || keyInput.length === 0) {
      throw new InvalidArgumentError(`${toolDef.name}: requires a non-empty 'key' or 'text' string`);
    }
  }

  if (toolDef.name === "open_application") {
    const hasName = typeof args.name === "string" && args.name.trim().length > 0;
    const hasBundle = typeof args.bundle_id === "string" && args.bundle_id.trim().length > 0;
    const hasPid = typeof args.pid === "number" && Number.isInteger(args.pid) && args.pid > 0;
    if (!hasName && !hasBundle && !hasPid) {
      throw new InvalidArgumentError("open_application requires 'name', 'bundle_id', or positive integer 'pid'");
    }
  }
}

function disambiguateCompactMatches(
  matches: CompactUIElement[],
  searchedName: string,
  explicitRole: string | undefined,
  mode: "clickable" | "editable" | "any"
): CompactUIElement[] {
  if (matches.length <= 1) return matches;
  let narrowed = matches;

  if (!explicitRole) {
    if (mode === "clickable") {
      const clickable = narrowed.filter(
        (e) =>
          e.c.includes("pressable") ||
          e.c.includes("clickable") ||
          CLICKABLE_COMPACT_ROLES.has(e.r.toLowerCase())
      );
      if (clickable.length > 0) narrowed = clickable;
    } else if (mode === "editable") {
      const editable = narrowed.filter(
        (e) => e.c.includes("editable") || EDITABLE_COMPACT_ROLES.has(e.r.toLowerCase())
      );
      if (editable.length > 0) narrowed = editable;
    }
  }

  if (narrowed.length > 1) {
    const targetExact = searchedName.trim().toLowerCase();
    const exact = narrowed.filter((e) => e.n.trim().toLowerCase() === targetExact);
    if (exact.length > 0) narrowed = exact;
  }

  return narrowed;
}

export function createPlatformAdapter(platform: string = process.platform): PlatformAdapter {
  switch (platform) {
    case "darwin":
      return new MacOSAdapter();
    case "win32":
      return new WindowsAdapter();
    case "linux":
    default:
      return new LinuxAdapter(platform);
  }
}

export class MCPServer {
  private adapter: PlatformAdapter;
  private lastStateMap = new Map<string, AppState>();
  private stateIdToAppRef = new Map<string, AppRef>();
  private activeWaitAbortControllers = new Set<AbortController>();
  private lastKillSwitchSeq = 0;
  private isControlHalted = false;

  constructor(adapter?: PlatformAdapter) {
    this.adapter = adapter || createPlatformAdapter();
  }

  private rememberStateMapping(stateId: string, appRef: AppRef): void {
    if (this.stateIdToAppRef.has(stateId)) {
      this.stateIdToAppRef.delete(stateId);
    }
    this.stateIdToAppRef.set(stateId, appRef);
    while (this.stateIdToAppRef.size > MAX_RETAINED_STATES) {
      const oldest = this.stateIdToAppRef.keys().next().value;
      if (oldest === undefined) break;
      this.stateIdToAppRef.delete(oldest);
    }
  }

  private recordObservedState(
    rawState: AppState,
    requestedRef?: AppRef
  ): {
    cleanState: AppState;
    screenshotBase64?: string;
    prevState?: AppState;
    canonicalRef: AppRef;
  } {
    const safeState = sanitizeState(rawState);
    const { cleanState, screenshotBase64 } = stripBase64FromState(safeState);

    // Isolate whole-app observations (`${pid}:all`) from explicit single-window observations (`${pid}:${window_id}`)
    const scopedWinId = requestedRef?.window_id;
    const canonicalRef: AppRef = {
      pid: cleanState.app.pid,
      name: cleanState.app.name,
      ...(cleanState.app.bundle_id ? { bundle_id: cleanState.app.bundle_id } : {}),
      ...(scopedWinId ? { window_id: scopedWinId } : {}),
    };

    // Key diff baseline deterministically by resolved pid + explicit window scope (never retaining base64!)
    const appKey = `${cleanState.app.pid}:${scopedWinId ?? "all"}`;
    const prevState = this.lastStateMap.get(appKey);
    if (this.lastStateMap.has(appKey)) this.lastStateMap.delete(appKey);
    this.lastStateMap.set(appKey, cleanState);
    while (this.lastStateMap.size > MAX_RETAINED_STATES) {
      const oldestAppKey = this.lastStateMap.keys().next().value;
      if (oldestAppKey === undefined) break;
      this.lastStateMap.delete(oldestAppKey);
    }

    if (cleanState.state_id) {
      this.rememberStateMapping(cleanState.state_id, canonicalRef);
    }

    return { cleanState, screenshotBase64, prevState, canonicalRef };
  }

  private resolveRefForStateId(stateId: string | undefined, explicitRef?: AppRef): AppRef | undefined {
    if (explicitRef) return explicitRef;
    if (stateId) {
      const mapped = this.stateIdToAppRef.get(stateId);
      if (mapped) return mapped;
      const adapterRef = (this.adapter as any).activeStates?.get?.(stateId)?.appRef;
      if (adapterRef) return adapterRef;
    }
    return undefined;
  }

  private async attachPostActionState(
    receipt: Record<string, any>,
    returnState: string | undefined,
    ref: AppRef | undefined
  ): Promise<Record<string, any>> {
    if ((returnState !== "compact" && returnState !== "full") || !ref) {
      return receipt;
    }
    const freshRaw = await this.adapter.getAppState(ref, {
      detail: returnState === "full" ? "full" : "compact",
    });
    const { cleanState } = this.recordObservedState(freshRaw, ref);
    return returnState === "full"
      ? { ...receipt, state: cleanState }
      : { ...receipt, compact_state: reduceToCompactState(cleanState) };
  }

  getAdapter(): PlatformAdapter {
    return this.adapter;
  }

  async handleCallTool(
    name: string,
    args: Record<string, any> = {},
    meta?: Record<string, any>,
    arrivalSeq?: number
  ): Promise<{
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    structuredContent?: Record<string, any>;
    isError?: boolean;
  }> {
    if (meta?.["com.zov/request-context"]?.runtime_scope === "subagent") {
      return {
        isError: true,
        structuredContent: { code: "SUBAGENT_COMPUTER_USE_UNAVAILABLE" },
        content: [
          {
            type: "text",
            text: "SUBAGENT_COMPUTER_USE_UNAVAILABLE: Computer Use GUI writes are restricted to the main agent.",
          },
        ],
      };
    }

    try {
      const result = await this.dispatchTool(name, args, arrivalSeq);
      if (isMcpRichResponse(result)) {
        return { content: result.__mcpContentBlocks };
      }
      return {
        content: [
          {
            type: "text",
            text: typeof result === "string" ? result : JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (err: any) {
      const isComputerUseError = err instanceof ComputerUseError;
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: err.message || String(err),
              code: isComputerUseError ? err.code : "operation_failed",
              recoverable: isComputerUseError ? err.recoverable : false,
              action_sent: isComputerUseError ? err.actionSent : false,
            }),
          },
        ],
      };
    }
  }

  private async dispatchTool(name: string, args: Record<string, any>, arrivalSeq?: number): Promise<any> {
    if (
      this.isControlHalted &&
      name !== "stop_computer_control" &&
      name !== "get_capabilities" &&
      name !== "wait"
    ) {
      throw new ComputerUseError(
        "Computer control was stopped via kill-switch. Start a new session to resume.",
        "operation_failed"
      );
    }

    const toolDef = MANIFEST_BY_NAME.get(name);
    if (!toolDef) {
      throw new InvalidArgumentError(`Tool not recognized: ${name}`);
    }

    if (name === "select_text") {
      throw new UnsupportedPlatformError("select_text", this.adapter.platform);
    }

    if (
      this.adapter.platform !== "darwin" &&
      this.adapter.platform !== "win32" &&
      !PLATFORM_AGNOSTIC_TOOLS.has(name)
    ) {
      throw new UnsupportedPlatformError(name, this.adapter.platform);
    }

    validateToolArgs(toolDef, args);

    switch (name) {
      // --- Capability Registry ---
      case "get_capabilities": {
        const caps = getPlatformCapabilities(this.adapter.platform);
        if (typeof this.adapter.getRuntimeDiagnostics === "function") {
          try {
            const diag = await this.adapter.getRuntimeDiagnostics();
            if (diag && typeof diag === "object") {
              caps.background_session = diag;
            }
          } catch {}
        }
        return caps;
      }

      // --- Observation ---
      case "list_apps":
        return await this.adapter.listApps();

      case "list_windows":
        return await this.adapter.listWindows(args.app_ref);

      case "get_active_window":
        return await this.adapter.getActiveWindow();

      case "get_app_state": {
        const detail = args.detail || "compact";
        const rawState = await this.adapter.getAppState(args.app_ref, {
          detail: detail === "full" ? "full" : "compact",
          include_screenshot: args.include_screenshot,
          native_resolution: args.native_resolution,
        });
        const { cleanState, screenshotBase64, prevState } = this.recordObservedState(rawState, args.app_ref);

        let payload: any;
        if (detail === "compact") {
          payload = reduceToCompactState(cleanState);
        } else if (detail === "diff") {
          if (prevState) {
            payload = computeStateDiff(prevState, cleanState);
          } else {
            payload = { ...reduceToCompactState(cleanState), diff_baseline_missing: true };
          }
        } else {
          payload = cleanState;
        }

        if (screenshotBase64) {
          return {
            __mcpContentBlocks: [
              { type: "text", text: JSON.stringify(payload, null, 2) },
              { type: "image", data: screenshotBase64, mimeType: "image/png" },
            ],
          } satisfies McpRichResponse;
        }
        return payload;
      }

      case "screenshot": {
        const shot = await this.adapter.takeScreenshot({
          window_id: args.window_id,
          display_id: args.display_id,
          output_path: args.output_path,
          native_resolution: args.native_resolution,
        });
        const { base64, ...meta } = shot;
        const blocks: McpContentBlock[] = [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                mimeType: "image/png",
                ...meta,
              },
              null,
              2
            ),
          },
          {
            type: "image",
            data: base64,
            mimeType: "image/png",
          },
        ];
        return { __mcpContentBlocks: blocks } satisfies McpRichResponse;
      }

      case "get_screen_info":
      case "list_displays":
        if (this.adapter.getScreenInfo) {
          return await this.adapter.getScreenInfo();
        }
        throw new UnsupportedPlatformError("get_screen_info", this.adapter.platform);

      // --- Pointer ---
      case "click":
      case "left_click": {
        const parsedMods = normalizeModifiersInput(args.modifiers, name);
        const clickReceipt = await this.adapter.click(args.target, {
          clickCount: args.clickCount ?? 1,
          button: args.button || "left",
          strategy: args.strategy,
          modifiers: parsedMods,
          appRef: args.app_ref,
        });
        const ref = this.resolveRefForStateId(args.target?.state_id, args.app_ref);
        return await this.attachPostActionState(clickReceipt, args.return_state, ref);
      }

      case "double_click": {
        const parsedMods = normalizeModifiersInput(args.modifiers, name);
        const receipt = await this.adapter.doubleClick(args.target, {
          strategy: args.strategy,
          modifiers: parsedMods,
          appRef: args.app_ref,
        });
        return await this.attachPostActionState(
          receipt,
          args.return_state,
          this.resolveRefForStateId(args.target?.state_id, args.app_ref)
        );
      }

      case "triple_click": {
        const parsedMods = normalizeModifiersInput(args.modifiers, name);
        const receipt = await this.adapter.click(args.target, {
          clickCount: 3,
          strategy: args.strategy,
          modifiers: parsedMods,
          appRef: args.app_ref,
        });
        return await this.attachPostActionState(
          receipt,
          args.return_state,
          this.resolveRefForStateId(args.target?.state_id, args.app_ref)
        );
      }

      case "right_click": {
        const parsedMods = normalizeModifiersInput(args.modifiers, name);
        const receipt = await this.adapter.rightClick(args.target, {
          strategy: args.strategy,
          modifiers: parsedMods,
          appRef: args.app_ref,
        });
        return await this.attachPostActionState(
          receipt,
          args.return_state,
          this.resolveRefForStateId(args.target?.state_id, args.app_ref)
        );
      }

      case "middle_click": {
        const parsedMods = normalizeModifiersInput(args.modifiers, name);
        const receipt = await this.adapter.click(args.target, {
          button: "middle",
          strategy: args.strategy,
          modifiers: parsedMods,
          appRef: args.app_ref,
        });
        return await this.attachPostActionState(
          receipt,
          args.return_state,
          this.resolveRefForStateId(args.target?.state_id, args.app_ref)
        );
      }

      case "move_pointer":
      case "mouse_move":
        return await this.adapter.movePointer(args.x, args.y);

      case "scroll": {
        const scrollReceipt = await this.adapter.scroll({
          deltaY: args.deltaY,
          deltaX: args.deltaX,
          delta: args.delta,
          direction: args.direction,
          target: args.target,
          appRef: args.app_ref,
          strategy: args.strategy,
        });
        const ref = this.resolveRefForStateId(args.target?.state_id, args.app_ref);
        return await this.attachPostActionState(scrollReceipt, args.return_state, ref);
      }

      case "left_click_drag":
        if (this.adapter.drag) {
          return await this.adapter.drag(args.toX ?? args.x, args.toY ?? args.y, args.fromX, args.fromY);
        }
        throw new UnsupportedPlatformError("left_click_drag", this.adapter.platform);

      case "mouse_down":
      case "left_mouse_down":
        if (this.adapter.mouseDown) {
          return await this.adapter.mouseDown(args.button || "left");
        }
        throw new UnsupportedPlatformError("mouse_down", this.adapter.platform);

      case "mouse_up":
      case "left_mouse_up":
        if (this.adapter.mouseUp) {
          return await this.adapter.mouseUp(args.button || "left");
        }
        throw new UnsupportedPlatformError("mouse_up", this.adapter.platform);

      // --- Text & Keyboard ---
      case "type_text":
      case "type": {
        const typeReceipt = await this.adapter.typeText(
          args.text,
          { strategy: args.strategy, clearFirst: args.clearFirst, appRef: args.app_ref },
          args.target
        );
        const ref = args.app_ref || this.resolveRefForStateId(args.target?.state_id, undefined);
        return await this.attachPostActionState(typeReceipt, args.return_state, ref);
      }

      case "press_key":
      case "key": {
        const keyInput = args.key ?? args.text;
        const parsedMods = normalizeModifiersInput(args.modifiers, name);
        if (typeof args.repeat === "number" && args.repeat === 0) {
          return { ok: true, action: "press_key", action_sent: false, receipt: "repeat=0 no-op" };
        }
        const keyReceipt = await this.adapter.pressKey(keyInput, parsedMods, {
          appRef: args.app_ref,
          repeat: typeof args.repeat === "number" ? args.repeat : undefined,
          strategy: args.strategy,
        });
        return await this.attachPostActionState(keyReceipt, args.return_state, args.app_ref);
      }

      case "hotkey": {
        const hkReceipt = await this.adapter.hotkey(args.keys || [], {
          appRef: args.app_ref,
          strategy: args.strategy,
        });
        return await this.attachPostActionState(hkReceipt, args.return_state, args.app_ref);
      }

      case "hold_key": {
        const holdKeyInput = args.key ?? args.text;
        const parsedMods = normalizeModifiersInput(args.modifiers, name);
        const durationMs =
          args.duration_ms !== undefined
            ? args.duration_ms
            : args.duration !== undefined
              ? Math.round(args.duration * 1000)
              : 500;
        const holdReceipt = this.adapter.holdKey
          ? await this.adapter.holdKey(holdKeyInput, durationMs, parsedMods, {
              appRef: args.app_ref,
              strategy: args.strategy,
            })
          : await this.adapter.pressKey(holdKeyInput, parsedMods, {
              appRef: args.app_ref,
              strategy: args.strategy,
            });
        return await this.attachPostActionState(holdReceipt, args.return_state, args.app_ref);
      }

      case "set_value": {
        const valReceipt = await this.adapter.setValue(args.target, args.value);
        const ref = this.resolveRefForStateId(args.target?.state_id, args.app_ref);
        return await this.attachPostActionState(valReceipt, args.return_state, ref);
      }

      // --- Window & App ---
      case "launch_app":
      case "open_application": {
        const shouldActivate = args.activate ?? (this.adapter.platform === "win32");
        if (args.pid && !args.name && !args.bundle_id) {
          const appsBefore = await this.adapter.listApps();
          const existing = appsBefore.find((a) => a.pid === args.pid);
          if (!existing) {
            throw new AppNotFoundError(String(args.pid));
          }
          let focused = existing.active;
          if (shouldActivate) {
            focused = await this.adapter.focusApp({ pid: args.pid });
          }
          const appsAfter = await this.adapter.listApps();
          return appsAfter.find((a) => a.pid === args.pid) || { ...existing, active: Boolean(focused) };
        }
        const targetIdent = args.bundle_id || args.name;
        return await this.adapter.launchApp(targetIdent, shouldActivate);
      }

      case "focus_app":
        return { ok: await this.adapter.focusApp(args.app_ref) };

      case "focus_window":
        return { ok: await this.adapter.focusWindow(args.window_id) };

      case "move_window":
        return { ok: await this.adapter.moveWindow(args.window_id, args.x, args.y) };

      case "resize_window":
        return { ok: await this.adapter.resizeWindow(args.window_id, args.width, args.height) };

      case "minimize_window":
        return { ok: await this.adapter.minimizeWindow(args.window_id) };

      case "maximize_window":
        return { ok: await this.adapter.maximizeWindow(args.window_id) };

      // --- High-level ---
      case "find_element": {
        const rawState = await this.adapter.getAppState(args.app_ref, { detail: "compact" });
        const { cleanState } = this.recordObservedState(rawState, args.app_ref);
        const compact = reduceToCompactState(cleanState);
        const rawMatches = compact.elements.filter(
          (e) =>
            e.n.toLowerCase().includes(args.name.toLowerCase()) &&
            (!args.role || e.r.toLowerCase() === String(args.role).toLowerCase())
        );
        const prioritized = disambiguateCompactMatches(rawMatches, args.name, args.role, "clickable");
        return prioritized[0] || rawMatches[0] || { not_found: true, searched_name: args.name };
      }

      case "click_element": {
        const rawState = await this.adapter.getAppState(args.app_ref, { detail: "compact" });
        const { cleanState, canonicalRef } = this.recordObservedState(rawState, args.app_ref);
        const compact = reduceToCompactState(cleanState);
        const rawMatches = compact.elements.filter(
          (e) =>
            e.n.toLowerCase().includes(args.name.toLowerCase()) &&
            (!args.role || e.r.toLowerCase() === String(args.role).toLowerCase())
        );
        if (rawMatches.length === 0) throw new ElementNotFoundError(`Element "${args.name}" not found`);
        const matches = disambiguateCompactMatches(rawMatches, args.name, args.role, "clickable");
        if (matches.length > 1) {
          throw new AmbiguousElementError(
            `Found ${matches.length} elements matching "${args.name}". Specify unique handle or role.`,
            matches
          );
        }
        const match = matches[0];
        const receipt = await this.adapter.click(
          {
            type: "element",
            state_id: cleanState.state_id,
            index: match.i,
            handle: match.h,
          },
          { strategy: args.strategy, appRef: canonicalRef }
        );
        return await this.attachPostActionState(receipt, args.return_state, canonicalRef);
      }

      case "set_element_value": {
        const rawState = await this.adapter.getAppState(args.app_ref, { detail: "compact" });
        const { cleanState, canonicalRef } = this.recordObservedState(rawState, args.app_ref);
        const compact = reduceToCompactState(cleanState);
        const rawMatches = compact.elements.filter(
          (e) =>
            e.n.toLowerCase().includes(args.name.toLowerCase()) &&
            (!args.role || e.r.toLowerCase() === String(args.role).toLowerCase())
        );
        if (rawMatches.length === 0) throw new ElementNotFoundError(`Element "${args.name}" not found`);
        const matches = disambiguateCompactMatches(rawMatches, args.name, args.role, "editable");
        if (matches.length > 1) {
          throw new AmbiguousElementError(
            `Found ${matches.length} elements matching "${args.name}". Specify unique handle or role.`,
            matches
          );
        }
        const match = matches[0];
        const receipt = await this.adapter.setValue(
          { type: "element", state_id: cleanState.state_id, index: match.i, handle: match.h },
          args.value
        );
        return await this.attachPostActionState(receipt, args.return_state, canonicalRef);
      }

      case "perform_action": {
        const actReceipt = await this.adapter.performAction(args.target, args.action);
        const ref = this.resolveRefForStateId(args.target?.state_id, args.app_ref);
        return await this.attachPostActionState(actReceipt, args.return_state, ref);
      }

      // --- Safety & System ---
      case "request_access":
        return await this.adapter.requestAccess(args.types);

      case "stop_computer_control":
        this.isControlHalted = true;
        for (const ac of [...this.activeWaitAbortControllers]) {
          ac.abort();
        }
        this.activeWaitAbortControllers.clear();
        await this.adapter.releaseHeldInputs?.();
        return {
          ok: true,
          action: "stop_computer_control",
          receipt: "Control session halted via kill-switch and held inputs released",
        };

      case "wait": {
        const ms = args.ms ?? 1000;
        if (typeof arrivalSeq === "number" && arrivalSeq < this.lastKillSwitchSeq) {
          return { ok: true, waited_ms: 0, aborted: true };
        }
        const startedAt = Date.now();
        await new Promise<void>((resolveWait) => {
          const ac = new AbortController();
          const timer = setTimeout(() => {
            this.activeWaitAbortControllers.delete(ac);
            resolveWait();
          }, ms);
          ac.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              this.activeWaitAbortControllers.delete(ac);
              resolveWait();
            },
            { once: true }
          );
          this.activeWaitAbortControllers.add(ac);
        });
        return { ok: true, waited_ms: Math.min(ms, Math.max(0, Date.now() - startedAt)) };
      }

      case "read_clipboard":
        if (this.adapter.readClipboard) {
          const text = await this.adapter.readClipboard();
          return { text };
        }
        throw new UnsupportedPlatformError("read_clipboard", this.adapter.platform);

      case "write_clipboard":
        if (this.adapter.writeClipboard) {
          await this.adapter.writeClipboard(args.text);
          return { ok: true, length: args.text.length };
        }
        throw new UnsupportedPlatformError("write_clipboard", this.adapter.platform);

      default:
        throw new InvalidArgumentError(`Tool not recognized: ${name}`);
    }
  }

  startStdio(): void {
    const sendResponse = (msg: Record<string, any>) => {
      process.stdout.write(JSON.stringify(msg) + "\n");
    };

    let requestQueue = Promise.resolve();
    let shuttingDown = false;
    let lineArrivalSeq = 0;

    const cleanExit = (code = 0) => {
      if (shuttingDown) return;
      shuttingDown = true;
      const forceTimer = setTimeout(() => process.exit(code), 1500);
      forceTimer.unref?.();
      Promise.resolve(this.adapter.releaseHeldInputs?.())
        .catch(() => {})
        .finally(() => process.exit(code));
    };

    const processLine = async (line: string, arrivalSeq?: number) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      let req: any;
      try {
        req = JSON.parse(trimmed);
      } catch {
        sendResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: Invalid JSON" },
        });
        return;
      }

      if (!req || typeof req !== "object" || Array.isArray(req)) {
        sendResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request: expected JSON-RPC 2.0 object" },
        });
        return;
      }

      const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
      const rawId = req.id;
      const validId = typeof rawId === "string" || typeof rawId === "number" || rawId === null;
      const responseId = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;

      if (
        req.jsonrpc !== "2.0" ||
        typeof req.method !== "string" ||
        req.method.trim().length === 0 ||
        (hasId && !validId) ||
        (req.params !== undefined && (typeof req.params !== "object" || req.params === null || Array.isArray(req.params)))
      ) {
        sendResponse({
          jsonrpc: "2.0",
          id: responseId,
          error: { code: -32600, message: "Invalid Request" },
        });
        return;
      }

      const { method, params } = req;

      // JSON-RPC 2.0 notifications omit `id` (`!hasId`) and MUST NEVER receive a response frame on stdout.
      if (!hasId) {
        return;
      }

      try {
        if (method === "initialize") {
          const requestedProto = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
          const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedProto)
            ? requestedProto
            : "2024-11-05";

          sendResponse({
            jsonrpc: "2.0",
            id: responseId,
            result: {
              protocolVersion: negotiatedVersion,
              capabilities: {
                tools: { listChanged: false },
              },
              serverInfo: {
                name: "zov-computer-use",
                version: SERVER_VERSION,
              },
            },
          });
          return;
        }

        if (method === "ping") {
          sendResponse({ jsonrpc: "2.0", id: responseId, result: {} });
          return;
        }

        if (method === "tools/list") {
          sendResponse({
            jsonrpc: "2.0",
            id: responseId,
            result: {
              tools: TOOLS_MANIFEST,
            },
          });
          return;
        }

        if (method === "tools/call") {
          if (typeof params?.name !== "string" || params.name.trim().length === 0) {
            sendResponse({
              jsonrpc: "2.0",
              id: responseId,
              error: { code: -32602, message: "Invalid params: tools/call requires string 'name'" },
            });
            return;
          }
          const toolName = params.name;
          const toolArgs = params?.arguments ?? {};
          const toolMeta = params?._meta;
          const result = await this.handleCallTool(toolName, toolArgs, toolMeta, arrivalSeq);
          sendResponse({
            jsonrpc: "2.0",
            id: responseId,
            result,
          });
          return;
        }

        sendResponse({
          jsonrpc: "2.0",
          id: responseId,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      } catch (err: any) {
        try {
          process.stderr.write(`[mcp-server] Error processing JSON-RPC: ${err?.message || String(err)}\n`);
        } catch {}
        sendResponse({
          jsonrpc: "2.0",
          id: responseId,
          error: { code: -32603, message: `Internal error: ${err?.message || String(err)}` },
        });
      }
    };

    // Bounded line framing to prevent unbounded memory growth on malformed stdio streams
    let buffer = "";
    let discardingOversizedLine = false;

    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      let start = 0;
      while (start < chunk.length) {
        const nlIdx = chunk.indexOf("\n", start);
        if (nlIdx === -1) {
          const tail = chunk.slice(start);
          if (!discardingOversizedLine) {
            if (Buffer.byteLength(buffer, "utf8") + Buffer.byteLength(tail, "utf8") > MAX_STDIO_LINE_BYTES) {
              buffer = "";
              discardingOversizedLine = true;
            } else {
              buffer += tail;
            }
          }
          break;
        }

        const segment = chunk.slice(start, nlIdx);
        start = nlIdx + 1;

        if (discardingOversizedLine) {
          discardingOversizedLine = false;
          buffer = "";
          sendResponse({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid Request: JSON-RPC line exceeds 2 MiB limit" },
          });
          continue;
        }

        if (Buffer.byteLength(buffer, "utf8") + Buffer.byteLength(segment, "utf8") > MAX_STDIO_LINE_BYTES) {
          buffer = "";
          sendResponse({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid Request: JSON-RPC line exceeds 2 MiB limit" },
          });
          continue;
        }

        const fullLine = buffer + segment;
        buffer = "";
        const seq = ++lineArrivalSeq;
        let isUrgentKillSwitch = false;
        try {
          const peek = JSON.parse(fullLine);
          if (
            peek &&
            typeof peek === "object" &&
            !Array.isArray(peek) &&
            peek.jsonrpc === "2.0" &&
            Object.prototype.hasOwnProperty.call(peek, "id") &&
            peek.id !== undefined &&
            peek.method === "tools/call" &&
            peek.params?.name === "stop_computer_control"
          ) {
            isUrgentKillSwitch = true;
          }
        } catch {}

        if (isUrgentKillSwitch) {
          // Out-of-band preemption: never block emergency stop_computer_control behind in-flight hold_key or wait,
          // and mark lastKillSwitchSeq immediately so earlier queued lines in the same chunk also abort cleanly!
          this.lastKillSwitchSeq = seq;
          this.isControlHalted = true;
          for (const ac of [...this.activeWaitAbortControllers]) {
            ac.abort();
          }
          this.activeWaitAbortControllers.clear();
          void processLine(fullLine, seq).catch(() => {});
        } else {
          requestQueue = requestQueue.then(() => processLine(fullLine, seq)).catch(() => {});
        }
      }
    });

    process.stdin.on("end", () => {
      if (!discardingOversizedLine && buffer.trim()) {
        const finalLine = buffer;
        buffer = "";
        requestQueue = requestQueue.then(() => processLine(finalLine)).catch(() => {});
      }
      void requestQueue.finally(() => cleanExit(0));
    });

    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(sig as any, () => {
        process.stderr.write(`[mcp-server] Received ${sig}, releasing held inputs and shutting down...\n`);
        cleanExit(0);
      });
    }
  }
}
