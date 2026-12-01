# Platform Capability & Tool Support Matrix
> **Version**: `1.4.0`  
> **Policy**: **Truthfulness > Tool Count**. No fake success or unexecuted stubs.

This matrix documents the actual runtime support level for all **47 MCP tools** (39 primary tools + 8 aliases) exposed by `@zov/mcp-server` (`zov-cua`).

## Support Levels
- **VERIFIED (OS)**: Behavior asserted on real OS hardware/session by automated tests (`rpc_probe.py`, `cli-doctor.test.mjs`, Swift CLI golden tests in `audit-regression.test.mjs`, C# UIA golden tests in `windows-native-golden.test.mjs`, or opt-in `gui-e2e-textedit.test.mjs`).
- **VERIFIED (Protocol/Core)**: Pure in-memory/protocol behavior (capabilities, strict schema validation, redaction, redundant `statictext` deduplication, multi-window handle isolation, ambiguity/stale-handle guards, kill-switch, `wait`) asserted by automated unit/adversarial tests.
- **IMPLEMENTED**: Implemented in `MacOSAdapter` (`macos-ax-helper.swift`) / `WindowsAdapter` (`windows-uia-helper.cs`) with schema, mock, and dry-run coverage; physical OS side effects require interactive GUI session verification.
- **SKELETON (Fails Closed)**: Throws `UnsupportedPlatformError` (`code: "unsupported_platform"`, `action_sent: false`) deterministically with zero OS command execution.
- **UNSUPPORTED**: Intentionally rejected on all platforms with `UnsupportedPlatformError`.

---

## Tool-by-Tool Matrix (All 47 Tools)

| # | Tool Name (+ Aliases) | macOS (Darwin) | Windows (Win32) | Linux | Automated Coverage | Native Mechanism |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `get_capabilities` | **VERIFIED (Protocol)** | **VERIFIED (Protocol)** | **VERIFIED (Protocol)** | `red-team-adversarial.test.mjs` | Capability registry |
| 2 | `list_apps` | **VERIFIED (OS)** | **VERIFIED (OS)** | SKELETON | `installer-and-skills.test.mjs`, `windows-native-golden.test.mjs` | Darwin: `NSWorkspace` (+ localized/bundle aliases); Win32: `EnumWindows` + `Process` |
| 3 | `list_windows` | **VERIFIED (OS)** | **IMPLEMENTED** | SKELETON | `mcp-protocol.test.mjs`, `v130-audit-fixes.test.mjs` | Darwin: `CGWindowListCopyWindowInfo` (regular apps, `alpha > 0.01`); Win32: `EnumWindows` + `DwmGetWindowAttribute` |
| 4 | `get_active_window` | **VERIFIED (OS)** | **IMPLEMENTED** | SKELETON | `mcp-protocol.test.mjs`, `v130-audit-fixes.test.mjs` | Frontmost focused window |
| 5 | `get_app_state` | **VERIFIED (OS)** | **IMPLEMENTED** | SKELETON | `gui-e2e-textedit.test.mjs`, `windows-native-golden.test.mjs`, `v130-audit-fixes.test.mjs` | Darwin: `ApplicationServices` AX walk (per-window `window_id`, lazy `AXEnhancedUserInterface`); Win32: `UIAutomationClient` |
| 6 | `screenshot` | **VERIFIED (OS)** | **IMPLEMENTED** | SKELETON | `v130-audit-fixes.test.mjs` | Native MCP `ImageContent` (`image/png`) + `1x` logical point scaling (`screencapture -x -o` + CG downsample) / Win32 `PrintWindow` + `output_path` |
| 7 | `get_screen_info` (`list_displays`) | **VERIFIED (OS)** | **VERIFIED (OS)** | SKELETON | `cli-doctor.test.mjs`, `windows-native-golden.test.mjs` | Darwin: `CGMainDisplayID` + `NSScreen`; Win32: `Screen.AllScreens` + `GetDpiForMonitor` |
| 8 | `click` (`left_click`) | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `red-team-adversarial.test.mjs`, `windows-native-golden.test.mjs`, `v130-audit-fixes.test.mjs` | Darwin: `AXPress` -> SkyLight per-window background click; Win32: UIA `InvokePattern` -> occlusion-checked `SendInput` |
| 9 | `double_click` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs`, `v130-audit-fixes.test.mjs` | SkyLight / `CGEvent` (`clickState=2`) or Win32 `SendInput` |
| 10 | `triple_click` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs`, `v130-audit-fixes.test.mjs` | SkyLight / `CGEvent` (`clickState=3`) or Win32 `SendInput` |
| 11 | `right_click` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs`, `v130-audit-fixes.test.mjs` | SkyLight / `CGEvent` (`rightMouseDown/Up`, menu-preserving) or Win32 `SendInput` |
| 12 | `middle_click` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs`, `v130-audit-fixes.test.mjs` | SkyLight / `CGEvent` (`otherMouseDown/Up`) or Win32 `SendInput` |
| 13 | `move_pointer` (`mouse_move`) | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs` | `CGEvent` (`mouseMoved`) / Win32 `SetCursorPos` + `SendInput` |
| 14 | `scroll` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs`, `v130-audit-fixes.test.mjs` | Darwin: `AXScrollBar` (`a11y`) or SkyLight `postScrollToWindow` (`wheel1: -dy, wheel2: -dx`); Win32: UIA `ScrollPattern` / foreground `MOUSEEVENTF_WHEEL` |
| 15 | `left_click_drag` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs` | `CGEvent` (`Dragged` sequence) / Win32 `SendInput` |
| 16 | `mouse_down` (`left_mouse_down`) | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs` | `CGEvent` / Win32 `SendInput` + held-button tracker |
| 17 | `mouse_up` (`left_mouse_up`) | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs` | `CGEvent` / Win32 `SendInput` |
| 18 | `type_text` (`type`) | **VERIFIED (OS)** | **IMPLEMENTED** | SKELETON | `gui-e2e-textedit.test.mjs`, `windows-native-golden.test.mjs`, `v130-audit-fixes.test.mjs` | `AXValue` / UIA `ValuePattern` -> SkyLight Unicode `CGEvent` / Win32 surrogate-safe `SendInput` |
| 19 | `press_key` (`key`) | **VERIFIED (OS)** | **VERIFIED (OS)** | SKELETON | `gui-e2e-textedit.test.mjs`, `audit-regression.test.mjs`, `v130-audit-fixes.test.mjs` | Darwin: SkyLight window session + `postToPid` 0-window fallback; Win32: foreground `SendInput` |
| 20 | `hotkey` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs` | Chord dispatch over `press_key` |
| 21 | `hold_key` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `red-team-adversarial.test.mjs`, `v130-audit-fixes.test.mjs` | Bounded `duration_ms` (`0..10000`) + liveness check + kill-switch key-up release |
| 22 | `set_value` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs`, `windows-native-golden.test.mjs` | `AXUIElementSetAttributeValue` / UIA `ValuePattern.SetValue` |
| 23 | `select_text` | **UNSUPPORTED** | **UNSUPPORTED** | **UNSUPPORTED** | `red-team-adversarial.test.mjs` | Throws `UnsupportedPlatformError` |
| 24 | `launch_app` (`open_application`) | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs`, `v130-audit-fixes.test.mjs` | Darwin: `open -g` (`activate=false` default) + localized/bundle poll; Win32: `ShellExecuteExW` (`SW_SHOWNOACTIVATE` when `activate=false`) |
| 25 | `focus_app` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs` | `NSRunningApplication.activate()` / `SetForegroundWindow` |
| 26 | `focus_window` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs` | Exact `CGWindowID` + `AXRaise` / Win32 `SetForegroundWindow` |
| 27 | `move_window` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs` | Exact `CGWindowID` + `AXPosition` / `SetWindowPos(SWP_NOACTIVATE)` |
| 28 | `resize_window` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs` | Exact `CGWindowID` + `AXSize` / `SetWindowPos(SWP_NOACTIVATE)` |
| 29 | `minimize_window` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs` | Exact `CGWindowID` + `AXMinimized` / `ShowWindow(SW_MINIMIZE)` |
| 30 | `maximize_window` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs` | Idempotent `AXFullScreen`/`AXZoomButton` / `ShowWindow(SW_MAXIMIZE)` |
| 31 | `find_element` | **VERIFIED (Core)** | **VERIFIED (Core)** | SKELETON | `audit-regression.test.mjs`, `v130-audit-fixes.test.mjs` | Compact tree role/capability-prioritized search |
| 32 | `click_element` | **VERIFIED (Core)** | **VERIFIED (Core)** | SKELETON | `audit-regression.test.mjs`, `v130-audit-fixes.test.mjs` | Clickable-prioritized compact resolve + `click` |
| 33 | `set_element_value` | **VERIFIED (Core)** | **VERIFIED (Core)** | SKELETON | `audit-regression.test.mjs`, `v130-audit-fixes.test.mjs` | Editable-prioritized compact resolve + `setValue` |
| 34 | `perform_action` | **IMPLEMENTED** | **IMPLEMENTED** | SKELETON | `audit-regression.test.mjs` | `AXUIElementPerformAction` / UIA pattern dispatch + TOCTOU check |
| 35 | `request_access` | **VERIFIED (OS)** | **VERIFIED (OS)** | **VERIFIED (Read-Only)** | `cli-doctor.test.mjs`, `windows-native-golden.test.mjs` | Darwin: `AXIsProcessTrusted` + `CGPreflightScreenCaptureAccess`; Win32: `AutomationElement.RootElement` + `Screen` |
| 36 | `stop_computer_control` | **VERIFIED (Protocol)** | **VERIFIED (Protocol)** | **VERIFIED (Protocol)** | `red-team-adversarial.test.mjs`, `v130-audit-fixes.test.mjs` | Session halt latch + held mouse & key release |
| 37 | `wait` | **VERIFIED (Protocol)** | **VERIFIED (Protocol)** | **VERIFIED (Protocol)** | `audit-regression.test.mjs` | Bounded `setTimeout` (`0..30000ms`) |
| 38 | `read_clipboard` | **VERIFIED (OS)** | **IMPLEMENTED** | SKELETON | `gui-e2e-textedit.test.mjs` | `/usr/bin/pbpaste` / Win32 STA `Clipboard.GetText` |
| 39 | `write_clipboard` | **VERIFIED (OS)** | **IMPLEMENTED** | SKELETON | `gui-e2e-textedit.test.mjs` | `/usr/bin/pbcopy` / Win32 STA `Clipboard.SetText` |

---

## Test Validation Matrix

| Test Suite | Execution Environment | Verification Scope | Target Platforms | Command |
| :--- | :--- | :--- | :--- | :--- |
| **Unit, Protocol, Stdio, Swift/C# CLI Golden & Adversarial** | Headless CI & Local Terminal (Zero GUI Input Events) | Strict schema validation, multi-window handle isolation, `ImageContent` screenshot contract, redundant `statictext` folding, secret redaction, timeout/mid-step `action_sent=true`, Swift/C# `--dry-run` key/scroll/window guards, JSON-RPC `-32700`/`-32600`/notifications, installer `--preserve-skills` | Ubuntu (x64), macOS (arm64/x64), Windows (x64) | `npm test` |
| **CLI Environment Doctor** | Interactive or CLI Session | Node.js >= 20, compiled `macos-ax-helper` / `windows-uia-helper.exe`, Accessibility & Screen Recording permissions, WindowServer/DWM, and 47-tool manifest | macOS, Windows, Linux | `npm run doctor` |
| **Real GUI E2E Test** (`gui-e2e-textedit`) | Opt-in Interactive Aqua Session | Temporary file open, AX tree capture, Unicode typing, Command-S save, byte verification, clipboard roundtrip | macOS physical GUI session | `npm run test:e2e:real` |
