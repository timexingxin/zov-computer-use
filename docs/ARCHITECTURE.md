# System Architecture: Zov Computer Use (`zov-computer-use`)

`zov-computer-use` is a modular, local-first Computer Use runtime engineered for AI agents, featuring first-class Model Context Protocol (MCP) stdio execution and turnkey skill installation.

---

## 1. High-Level Architecture Overview

```mermaid
flowchart TD
    subgraph AgentLayer["Agent / Client Layer"]
        A1["Antigravity / Claude Code"]
        A2["Cursor / Codex"]
        A3["Any Stdio MCP Client"]
    end

    subgraph InterfaceLayer["Protocol & CLI Layer"]
        MCP["packages/mcp-server<br/>(Serialized JSON-RPC 2.0 stdio + Runtime Schema Validation)"]
        CLI["packages/cli (cua)<br/>(Doctor, Diagnostics, CLI Runner)"]
        Plugin["skills/*<br/>(Orchestrator & Execution Skills)"]
    end

    subgraph CoreLayer["packages/core (Domain Engine)"]
        Reducer["State Reducer, Compressor & Secret Redactor<br/>(Compact / Diff / Full)"]
        Handle["Stable Handle Engine<br/>(Strong: ID+Name; Weak: Role+Subrole+Name+Ancestors)"]
        Batch["Batch Action Orchestrator<br/>(Fail-Fast & Step Recovery)"]
        Errors["Error Taxonomy & Latch<br/>(StaleHandle, Timeout, AmbiguousElement, etc.)"]
    end

    subgraph PlatformLayer["Platform Adapters"]
        Mac["packages/platform-macos<br/>(Native Swift ApplicationServices + CoreGraphics + SkyLight Helper)"]
        Win["packages/platform-windows<br/>(Native C# UI Automation + Win32 PrintWindow / SendInput Helper)"]
        Lin["packages/platform-linux<br/>(Experimental Skeleton - Fails Closed)"]
    end

    subgraph OSLayer["Operating System Subsystems"]
        OSX["macOS Accessibility, CoreGraphics & SkyLight Background Window Sessions"]
        WINX["Windows UI Automation + Win32 Per-Monitor DPI v2"]
        LINX["Linux Stub (UnsupportedPlatformError)"]
    end

    AgentLayer -->|stdio JSON-RPC| MCP
    Plugin -.->|Declares| MCP
    CLI --> MCP
    MCP --> CoreLayer
    CoreLayer --> PlatformLayer
    Mac --> OSX
    Win --> WINX
    Lin --> LINX
```

---

## 2. Core Subsystems

### A. Core Engine (`packages/core`)
- **Stable Element Handles**: UI element indices (`index: 12`) fluctuate across dynamic repaints. Strong handles (`h_str_<role>_<hash>`) hash `window_id + role + identifier + name`; weak handles (`h_wk_<role>_<hash>`) hash `window_id + role + subrole + name + ancestor_role_chain` (deliberately omitting volatile `ax_path` sibling indices so handles survive sibling insertions while flagging collisions as `ambiguous: true`).
- **State Compression & Secret Redaction**: Raw accessibility trees are sanitized on every observation and `return_state` path (`compact`, `diff`, and `full`) before serialization. `computeStateDiff` uses occurrence-indexed keys (`${handle}#${occurrence}`) so duplicate weak handles never mask deletions.
- **Error Taxonomy & Delivery Truthfulness**: Distinct error classes (`PermissionDeniedError`, `ElementNotFoundError`, `StaleHandleError`, `WindowNotFoundError`, `InvalidArgumentError`, `TimeoutError`) expose `recoverable` and `action_sent` flags; mutating helper timeouts report `action_sent: true` to prevent blind replay of partially delivered GUI events.

### B. MCP Server (`packages/mcp-server`)
- Pure, serialized newline-delimited JSON-RPC 2.0 implementation over `stdio` (zero network ports, 2 MiB line framing cap, whitelisted MCP protocol version negotiation).
- Exposes **47 standardized Computer Use tools** (39 primary tools + 8 aliases) with runtime schema validation (`required`, `enum`, `Number.isFinite`, integer/range bounds) and bounded 64-entry FIFO state caching.
- Maintains strict stdio stream cleanliness: `stdout` carries exclusively JSON-RPC envelopes; diagnostics write to `stderr`.

### C. Platform Adapters
- **macOS (`packages/platform-macos`)**: Compiled native Swift `ApplicationServices` + `CoreGraphics` + `SkyLight` helper (`macos-ax-helper`), per-window `CGWindowID` handle scoping, bounded 8s `inspect` deadline with lazy on-demand `AXEnhancedUserInterface`, background zero-focus `AXPress` with secondary TOCTOU window/role/identifier/name verification, occlusion-penetrating SkyLight per-window click/scroll/key sessions (zero cursor warp, zero window raise, popup/context-menu preserving), localized + canonical bundle name resolution, and shadow-free `1x` logical-point `ImageContent` screenshots.
- **Windows (`packages/platform-windows`)**: Compiled native C# `UIAutomationClient` + Win32 helper (`windows-uia-helper.exe`) built via Windows `.NET Framework 4.x csc.exe` (Per-Monitor DPI v2), zero-focus `InvokePattern`/`ValuePattern`/`TogglePattern`/`ScrollPattern`, `ShellExecuteExW(SW_SHOWNOACTIVATE)` background launch, `PrintWindow(PW_RENDERFULLCONTENT)` window screenshots, and surrogate-safe Unicode `SendInput`.
- **Linux (`packages/platform-linux`)**: Pure fail-closed skeleton throwing `UnsupportedPlatformError` (zero fake-success).
