# Computer Use MCP Tools Reference (`v1.4.0`)

`@zov/mcp-server` (`zov-cua`) exposes **47 standardized tools** (39 primary tools + 8 backward-compatible aliases) through the Model Context Protocol (MCP), with strict runtime schema validation enforced on declared properties (unknown/camelCase fields rejected), `required` fields, enums, finite coordinates, and integer bounds.

---

## Tool Status Classification (macOS & Windows)

- **Stable**: Implemented on macOS (`macos-ax-helper`) and Windows (`windows-uia-helper.exe`) with runtime schema validation and structured fail-closed error taxonomy.
- **Unsupported**: Intentionally rejected with `UnsupportedPlatformError` (`code: "unsupported_platform"`).

---

## 1. Observation Tools (7 tools)

| Tool | Status | Description | Key Parameters |
| :--- | :---: | :--- | :--- |
| `list_apps` | **Stable** | Lists running regular GUI desktop applications (including localized + canonical English bundle aliases on macOS). | `{}` |
| `list_windows` | **Stable** | Lists visible desktop windows (filtering transparent `alpha <= 0.01` and `.accessory` full-screen overlays on macOS). | `app_ref?: { pid, name, bundle_id, window_id }` |
| `get_active_window` | **Stable** | Returns current frontmost focused desktop window info. | `{}` |
| `get_app_state` | **Stable** | Semantic AX/UIA tree snapshot with per-window stable handles (`h_*`), redundant single-child `statictext` folding in `compact` mode, lazy on-demand `AXEnhancedUserInterface`, and secret redaction. | `app_ref`, `detail?: "compact"\|"diff"\|"full"`, `include_screenshot?: bool`, `native_resolution?: bool` |
| `screenshot` | **Stable** | Captures desktop, 1-based display (`display_id`), or shadow-free window (`window_id`, `screencapture -x -o` / `PrintWindow`) PNG; returns native MCP `ImageContent` (`image/png`) scaled to `1x` logical points by default (`1px == 1pt`, `scale_factor: 1`) plus real `bounds` metadata and optional `output_path`. | `window_id?: number`, `display_id?: number`, `output_path?: string`, `native_resolution?: boolean` |
| `get_screen_info` | **Stable** | Returns display count, main display point/pixel dimensions, scale factor, and per-display bounds. | `{}` |
| `list_displays` | **Stable** | Alias for `get_screen_info`. | `{}` |

---

## 2. Pointer & Mouse Tools (14 tools)

| Tool | Status | Description | Key Parameters |
| :--- | :---: | :--- | :--- |
| `click` | **Stable** | Clicks semantic element target (`AXPress` / UIA `Invoke` first, SkyLight background click on macOS / occlusion-verified click on Windows) or coordinate target. | `target: Target`, `app_ref?: AppRef`, `modifiers?: string\|string[]`, `button?: "left"\|"right"\|"middle"`, `clickCount?: 1..10`, `strategy?: "auto"\|"a11y"\|"event"`, `return_state?: "compact"\|"full"\|"none"` |
| `left_click` | **Stable** | Alias for `click` with `button="left"`. | `target: Target`, `app_ref?: AppRef`, `modifiers?: string\|string[]`, `clickCount?: 1..10`, `strategy?`, `return_state?` |
| `double_click` | **Stable** | Double-clicks element or coordinate (`clickCount=2`). | `target: Target`, `app_ref?: AppRef`, `modifiers?: string\|string[]`, `strategy?`, `return_state?` |
| `triple_click` | **Stable** | Triple-clicks element or coordinate (`clickCount=3`). | `target: Target`, `app_ref?: AppRef`, `modifiers?: string\|string[]`, `strategy?`, `return_state?` |
| `right_click` | **Stable** | Context-menu click (`button="right"`, preserves open context menus in SkyLight background sessions). | `target: Target`, `app_ref?: AppRef`, `modifiers?: string\|string[]`, `strategy?`, `return_state?` |
| `middle_click` | **Stable** | Middle mouse click (`button="middle"`). | `target: Target`, `app_ref?: AppRef`, `modifiers?: string\|string[]`, `strategy?`, `return_state?` |
| `move_pointer` | **Stable** | Moves cursor to screen coordinates `(x, y)`. | `x: number`, `y: number` |
| `mouse_move` | **Stable** | Alias for `move_pointer`. | `x: number`, `y: number` |
| `scroll` | **Stable** | Scrolls vertically (`deltaY > 0` down, `< 0` up) or horizontally (`deltaX > 0` right, `< 0` left) via semantic `AXScrollBar` / UIA `ScrollPattern` (`strategy="a11y"`), SkyLight background window scroll (`auto` on macOS), or foreground wheel. | `deltaY?: number`, `deltaX?: number`, `delta?: number`, `direction?: "up"\|"down"\|"left"\|"right"`, `target?: Target`, `app_ref?: AppRef`, `strategy?`, `return_state?` |
| `left_click_drag` | **Stable** | Clicks and drags from `(fromX, fromY)` (or current cursor) to `(toX/x, toY/y)`. | `toX/x: number`, `toY/y: number`, `fromX?: number`, `fromY?: number` |
| `mouse_down` | **Stable** | Presses and holds a mouse button at current cursor (tracked for cleanup on stop/exit). | `button?: "left"\|"right"\|"middle"` |
| `left_mouse_down` | **Stable** | Alias for `mouse_down` (`button="left"`). | `{}` |
| `mouse_up` | **Stable** | Releases a held mouse button at current cursor. | `button?: "left"\|"right"\|"middle"` |
| `left_mouse_up` | **Stable** | Alias for `mouse_up` (`button="left"`). | `{}` |

> **Screenshot Coordinate Alignment (`v1.3.0`)**: By default (`native_resolution: false`), macOS Retina screenshots are downsampled to `1x` logical points (`width === point_width`, `scale_factor === 1`, `1px == 1pt`), and window captures (`window_id`) strip drop shadows (`-o`). To convert a window-scoped screenshot pixel `(px_x, px_y)` to global Quartz coordinates, simply add `bounds.x + px_x` and `bounds.y + px_y` (if `native_resolution: true` was requested, divide by `scale_factor` first).

---

## 3. Text & Keyboard Tools (8 tools)

| Tool | Status | Description | Key Parameters |
| :--- | :---: | :--- | :--- |
| `type_text` | **Stable** | Writes text into an editable element (`setValue` first) or types Unicode characters (surrogate-pair safe on macOS & Windows); fails closed on non-editable element targets and tracks partial `action_sent` state across `click`/`clearFirst`. | `text: string`, `target?: Target`, `app_ref?: AppRef`, `clearFirst?: bool`, `strategy?`, `return_state?` |
| `type` | **Stable** | Alias for `type_text`. | `text: string`, `target?: Target`, `app_ref?: AppRef`, `clearFirst?: bool`, `strategy?`, `return_state?` |
| `press_key` | **Stable** | Presses a key or chord (`cmd+g`, `cmd++`, `return`, `del`, `pgup`, `pgdn`, `ins`, `f1..f20`, standalone modifiers via `flagsChanged`) scoped to `app_ref` (SkyLight window session on macOS with `postToPid` 0-window fallback) or foreground. | `key/text: string`, `modifiers?: string\|string[]`, `repeat?: 0..100`, `app_ref?: AppRef`, `strategy?`, `return_state?` |
| `key` | **Stable** | Alias for `press_key`. | `text/key: string`, `modifiers?: string\|string[]`, `repeat?: 0..100`, `app_ref?: AppRef`, `strategy?`, `return_state?` |
| `hotkey` | **Stable** | Presses simultaneous shortcut array (e.g. `["cmd", "shift", "g"]`). | `keys: string[]`, `app_ref?: AppRef`, `strategy?`, `return_state?` |
| `hold_key` | **Stable** | Holds a key (with optional modifiers) for `duration_ms` (`0..10000`, default `500ms`) with target PID liveness checks and automatic key-up release on stop/exit/watchdog. | `key/text: string`, `duration_ms?: number`, `duration?: number`, `modifiers?: string\|string[]`, `app_ref?: AppRef`, `strategy?`, `return_state?` |
| `set_value` | **Stable** | Semantically sets `AXValue` / UIA `ValuePattern` on an editable element without keystrokes or value echo in receipts. | `target: ElementTarget`, `value: string`, `app_ref?: AppRef`, `return_state?: "compact"\|"full"\|"none"` |
| `select_text` | **Unsupported** | Not implemented; deterministically throws `UnsupportedPlatformError` (`code: "unsupported_platform"`). | `target: ElementTarget`, `start?: number`, `end?: number` |

---

## 4. Window & Application Lifecycle (8 tools)

| Tool | Status | Description | Key Parameters |
| :--- | :---: | :--- | :--- |
| `launch_app` | **Stable** | Launches an application by name or bundle ID (`open -g` with `activate: false` default on macOS; `ShellExecuteExW` with `SW_SHOWNOACTIVATE` when `activate: false` on Windows). | `name: string`, `activate?: boolean` |
| `open_application` | **Stable** | Launches/resolves by `name`, `bundle_id`, or verified running `pid` (throws `app_not_found` if PID does not exist). | `name?: string`, `bundle_id?: string`, `pid?: number`, `activate?: boolean` |
| `focus_app` | **Stable** | Brings a running application to the foreground. | `app_ref: AppRef` |
| `focus_window` | **Stable** | Raises a specific window by exact `window_id` (throws `window_not_found` if absent). | `window_id: number` |
| `move_window` | **Stable** | Moves a specific window to `(x, y)`. | `window_id: number`, `x: number`, `y: number` |
| `resize_window` | **Stable** | Resizes a specific window (`width > 10`, `height > 10`). | `window_id: number`, `width: number`, `height: number` |
| `minimize_window` | **Stable** | Minimizes a specific window. | `window_id: number` |
| `maximize_window` | **Stable** | Idempotently zooms/maximizes a window. | `window_id: number` |

---

## 5. Semantic & High-Level Helpers (4 tools)

| Tool | Status | Description | Key Parameters |
| :--- | :---: | :--- | :--- |
| `find_element` | **Stable** | Searches compact tree by case-insensitive substring `name` and optional `role`, prioritizing interactive exact matches. | `app_ref: AppRef`, `name: string`, `role?: string` |
| `click_element` | **Stable** | Finds matching element by `name` (prioritizing clickable controls and exact label matches) and clicks it; rejects genuinely ambiguous matches. | `app_ref: AppRef`, `name: string`, `role?: string`, `strategy?`, `return_state?` |
| `set_element_value` | **Stable** | Finds matching editable element by `name` (ignoring adjacent `statictext` labels with the same text) and sets its value. | `app_ref: AppRef`, `name: string`, `role?: string`, `value: string`, `return_state?` |
| `perform_action` | **Stable** | Triggers a named AX/UIA action (`AXPress`, `AXConfirm`, `AXShowMenu`, `toggle`, `expand`, `collapse`, `select`) verified against TOCTOU identity. | `target: ElementTarget`, `action: string`, `app_ref?: AppRef`, `return_state?` |

---

## 6. Safety, System & Clipboard (6 tools)

| Tool | Status | Description | Key Parameters |
| :--- | :---: | :--- | :--- |
| `request_access` | **Stable** | Strictly read-only permission check (`Accessibility` & `Screen Recording`); never opens System Settings windows. | `types?: ("accessibility"\|"screen_recording")[]` |
| `stop_computer_control` | **Stable** | Session-level kill switch: blocks all subsequent calls (except `get_capabilities`/`wait`/`stop_computer_control`) and releases tracked held mouse buttons and keys. | `{}` |
| `wait` | **Stable** | Pauses execution for `ms` milliseconds (`0..30000`). | `ms?: number` (default 1000) |
| `read_clipboard` | **Stable** | Reads plain text from system clipboard. | `{}` |
| `write_clipboard` | **Stable** | Writes plain text to system clipboard without echoing text in receipt. | `text: string` |
| `get_capabilities` | **Stable** | Returns truthful per-platform capability flags. | `{}` |
