/**
 * Core domain types for Zov Computer Use runtime.
 */

export interface Rectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface AppRef {
  pid?: number;
  name?: string;
  bundle_id?: string;
  window_id?: number;
}

export interface AppInfo {
  pid: number;
  name: string;
  bundle_id?: string;
  bundle_name?: string;
  executable_name?: string;
  aliases?: string[];
  active: boolean;
  windows_count?: number;
}

export interface WindowInfo {
  id: number;
  pid: number;
  title: string;
  app_name: string;
  bundle_id?: string;
  bundle_name?: string;
  bounds: Rectangle;
  is_minimized: boolean;
  is_focused: boolean;
}

export interface UIElement {
  index: number;
  handle: string;
  window_id?: number;
  role: string;
  subrole?: string;
  identifier?: string;
  name: string;
  description?: string;
  value?: string;
  bounds?: Rectangle;
  enabled?: boolean;
  focused?: boolean;
  capabilities: string[];
  actions: string[];
  ax_path?: number[];
  children?: UIElement[];
  ambiguous?: boolean;
  ambiguity_count?: number;
}

export interface CompactUIElement {
  i: number; // index
  h: string; // handle
  r: string; // role
  n: string; // name
  d?: string; // description / shortcut hint
  v?: string; // value
  c: string[]; // capabilities
}

export interface ScreenshotOptions {
  window_id?: number;
  display_id?: number;
  output_path?: string;
  native_resolution?: boolean;
}

export interface ScreenshotResult {
  base64: string;
  width: number;
  height: number;
  scale_factor?: number;
  native_scale_factor?: number;
  point_width?: number;
  point_height?: number;
  bounds?: Rectangle;
  window_bounds?: Rectangle;
  captured_point_size?: { width: number; height: number };
  composite_bounds_mismatch?: boolean;
  capture_fallback?: string;
  bounds_warning?: string;
  output_path?: string;
}

export type ScreenshotMetadata = Omit<ScreenshotResult, "base64">;

export interface AppState {
  state_id: string;
  app: AppInfo;
  active_window?: WindowInfo;
  tree: UIElement[];
  element_count: number;
  timestamp: number;
  screenshot_base64?: string;
  screenshot?: ScreenshotMetadata;
  screenshot_error?: string;
  screenshot_error_code?: string;
}

export interface CompactAppState {
  state_id: string;
  app: {
    pid: number;
    name: string;
    bundle_id?: string;
  };
  active_window?: {
    id: number;
    title: string;
    bounds: Rectangle;
  };
  elements: CompactUIElement[];
  element_count: number;
  timestamp: number;
  screenshot_base64?: string;
  screenshot?: ScreenshotMetadata;
  screenshot_error?: string;
  screenshot_error_code?: string;
}

export interface DiffAppState {
  state_id: string;
  base_state_id: string;
  app: AppInfo;
  added_elements: CompactUIElement[];
  removed_handles: string[];
  modified_elements: CompactUIElement[];
  timestamp: number;
}

export type ElementTarget = {
  type: "element";
  state_id?: string;
  index?: number;
  handle?: string;
};

export type CoordinateTarget = {
  type: "coordinate";
  x: number;
  y: number;
  frame_id?: string;
};

export type Target = ElementTarget | CoordinateTarget;

export interface ClickOptions {
  button?: "left" | "right" | "middle";
  clickCount?: number; // 1, 2, 3
  modifiers?: string[];
  strategy?: "auto" | "a11y" | "event";
  appRef?: AppRef;
}

export interface TypeOptions {
  strategy?: "auto" | "a11y" | "event";
  clearFirst?: boolean;
  appRef?: AppRef;
}

export interface KeyOptions {
  appRef?: AppRef;
  repeat?: number;
  strategy?: "auto" | "a11y" | "event";
}

export interface ScrollOptions {
  target?: Target;
  appRef?: AppRef;
  deltaX?: number;
  deltaY?: number;
  delta?: number; // legacy shorthand
  direction?: "up" | "down" | "left" | "right";
  strategy?: "auto" | "a11y" | "event";
}

export interface ActionResult {
  ok: boolean;
  action: string;
  action_sent: boolean;
  receipt: string;
  target?: Target;
  state?: AppState | CompactAppState | DiffAppState;
  error?: string;
  error_code?: string;
}

export interface PermissionReport {
  accessibility: boolean;
  screen_recording: boolean;
  details?: Record<string, unknown>;
}

export interface PlatformAdapter {
  readonly platform: "darwin" | "win32" | "linux" | string;
  
  // App & Window Observation
  listApps(): Promise<AppInfo[]>;
  listWindows(appRef?: AppRef): Promise<WindowInfo[]>;
  getActiveWindow(): Promise<WindowInfo | null>;
  getAppState(
    appRef: AppRef,
    options?: { detail?: "compact" | "full"; include_screenshot?: boolean; native_resolution?: boolean }
  ): Promise<AppState>;
  takeScreenshot(options?: ScreenshotOptions): Promise<ScreenshotResult>;
  
  // App & Window Control
  launchApp(nameOrBundleId: string, activate?: boolean): Promise<AppInfo>;
  focusApp(appRef: AppRef): Promise<boolean>;
  focusWindow(windowId: number): Promise<boolean>;
  moveWindow(windowId: number, x: number, y: number): Promise<boolean>;
  resizeWindow(windowId: number, width: number, height: number): Promise<boolean>;
  minimizeWindow(windowId: number): Promise<boolean>;
  maximizeWindow(windowId: number): Promise<boolean>;

  // Interaction
  click(target: Target, options?: ClickOptions): Promise<ActionResult>;
  doubleClick(target: Target, options?: ClickOptions): Promise<ActionResult>;
  rightClick(target: Target, options?: ClickOptions): Promise<ActionResult>;
  movePointer(x: number, y: number): Promise<ActionResult>;
  scroll(options: ScrollOptions): Promise<ActionResult>;
  typeText(text: string, options?: TypeOptions, target?: Target): Promise<ActionResult>;
  pressKey(key: string, modifiers?: string[], options?: KeyOptions): Promise<ActionResult>;
  holdKey?(key: string, durationMs?: number, modifiers?: string[], options?: KeyOptions): Promise<ActionResult>;
  hotkey(keys: string[], options?: KeyOptions): Promise<ActionResult>;
  setValue(target: Target, value: string): Promise<ActionResult>;
  performAction(target: Target, actionName: string): Promise<ActionResult>;
  
  // Pointer Extensions
  mouseDown?(button?: "left" | "right" | "middle"): Promise<ActionResult>;
  mouseUp?(button?: "left" | "right" | "middle"): Promise<ActionResult>;
  drag?(toX: number, toY: number, fromX?: number, fromY?: number): Promise<ActionResult>;

  // Clipboard & Screen Information
  readClipboard?(): Promise<string>;
  writeClipboard?(text: string): Promise<boolean>;
  getScreenInfo?(): Promise<{
    displays: number;
    main_display: { width: number; height: number; scale: number };
    platform: string;
  }>;

  // System & Permission
  checkPermissions(): Promise<PermissionReport>;
  requestAccess(types?: ("accessibility" | "screen_recording")[]): Promise<PermissionReport>;
  haltControl?(): void;
  releaseHeldInputs?(): Promise<void>;
  getRuntimeDiagnostics?(): Promise<Record<string, unknown>>;
}
