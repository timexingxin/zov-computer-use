export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

const DEFAULT_ACTIVATE_ON_LAUNCH = process.platform === "win32";

export const TOOLS_MANIFEST: ToolDefinition[] = [
  // --- Observation ---
  {
    name: "list_apps",
    description: "List currently running GUI desktop applications with their names, PIDs, bundle IDs, and active states.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "list_windows",
    description: "List available desktop windows. Optionally filter by application reference (name, bundle_id, PID, or window_id).",
    inputSchema: {
      type: "object",
      properties: {
        app_ref: {
          type: "object",
          description: "Optional application reference filter {pid?: number, name?: string, bundle_id?: string, window_id?: number}",
          properties: {
            pid: { type: "number" },
            name: { type: "string" },
            bundle_id: { type: "string" },
            window_id: { type: "number" },
          },
        },
      },
    },
  },
  {
    name: "get_active_window",
    description: "Get metadata and screen bounds for the currently focused/active desktop window.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_app_state",
    description: "Observe an application's accessibility tree. Returns state_id, window bounds, and actionable UI elements. Supports compact (default), full, and diff detail modes.",
    inputSchema: {
      type: "object",
      properties: {
        app_ref: {
          type: "object",
          description: "Application to observe (by pid, name, bundle_id, or window_id)",
          properties: {
            pid: { type: "number" },
            name: { type: "string" },
            bundle_id: { type: "string" },
            window_id: { type: "number" },
          },
          required: [],
        },
        detail: {
          type: "string",
          enum: ["compact", "diff", "full"],
          default: "compact",
          description: "Tree detail level. 'compact' flattens and deduplicates redundant labels to keep token usage minimal.",
        },
        include_screenshot: {
          type: "boolean",
          default: false,
          description: "Set to true only when visual raster verification is required; attaches native MCP ImageContent (image/png).",
        },
        native_resolution: {
          type: "boolean",
          default: false,
          description: "When include_screenshot is true, preserve full physical Retina pixels instead of default 1x logical point scaling.",
        },
      },
      required: ["app_ref"],
    },
  },
  {
    name: "screenshot",
    description: "Take a full desktop, display, or shadow-free window screenshot. Returns native MCP ImageContent (image/png) scaled to 1x logical points by default (1px == 1pt) plus bounds metadata and optional output_path.",
    inputSchema: {
      type: "object",
      properties: {
        window_id: { type: "number", description: "Optional specific window ID to capture (shadow-free)" },
        display_id: { type: "number", description: "Optional 1-based display index to capture" },
        output_path: {
          type: "string",
          description: "Optional .png file path to save the captured PNG (rejects '..' traversal, symlinks, and overwriting existing non-temp files)",
        },
        native_resolution: {
          type: "boolean",
          default: false,
          description: "Set true to keep physical Retina pixels instead of default 1x logical point scaling (1px == 1pt)",
        },
      },
    },
  },
  {
    name: "get_screen_info",
    description: "Get screen resolution, display count, and scaling metadata.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "list_displays",
    description: "Alias for get_screen_info. Lists display dimensions and scaling metadata.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },

  // --- Pointer & Mouse ---
  {
    name: "click",
    description: "Click a target. Can be a semantic element target or an (x, y) coordinate target.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "object",
          description: "Target element ({type: 'element', state_id, index or handle}) or coordinate ({type: 'coordinate', x, y})",
        },
        app_ref: { type: "object" },
        modifiers: { description: "Optional modifier chord string (e.g. 'cmd+shift') or array of modifier names" },
        button: { type: "string", enum: ["left", "right", "middle"], default: "left" },
        clickCount: { type: "number", minimum: 1, maximum: 10, default: 1 },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: {
          type: "string",
          enum: ["compact", "full", "none"],
          description: "Optional atomic post-action state refresh.",
        },
      },
      required: ["target"],
    },
  },
  {
    name: "left_click",
    description: "Left-click a semantic element (preferred, background zero-focus AXPress/SkyLight first) or coordinate target.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "object" },
        app_ref: { type: "object" },
        modifiers: { description: "Optional modifier chord string (e.g. 'cmd+shift') or array of modifier names" },
        clickCount: { type: "number", minimum: 1, maximum: 10, default: 1 },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
      required: ["target"],
    },
  },
  {
    name: "double_click",
    description: "Double-click an element or coordinate.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "object" },
        app_ref: { type: "object" },
        modifiers: { description: "Optional modifier chord string (e.g. 'cmd+shift') or array of modifier names" },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
      required: ["target"],
    },
  },
  {
    name: "triple_click",
    description: "Triple-click an element or coordinate (e.g. to select an entire line).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "object" },
        app_ref: { type: "object" },
        modifiers: { description: "Optional modifier chord string (e.g. 'cmd+shift') or array of modifier names" },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
      required: ["target"],
    },
  },
  {
    name: "right_click",
    description: "Right-click an element or coordinate to open context menus.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "object" },
        app_ref: { type: "object" },
        modifiers: { description: "Optional modifier chord string (e.g. 'cmd+shift') or array of modifier names" },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
      required: ["target"],
    },
  },
  {
    name: "middle_click",
    description: "Middle-click an element or coordinate.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "object" },
        app_ref: { type: "object" },
        modifiers: { description: "Optional modifier chord string (e.g. 'cmd+shift') or array of modifier names" },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
      required: ["target"],
    },
  },
  {
    name: "move_pointer",
    description: "Move the virtual mouse cursor to coordinates (x, y).",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
      },
      required: ["x", "y"],
    },
  },
  {
    name: "mouse_move",
    description: "Legacy alias for move_pointer.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
      },
      required: ["x", "y"],
    },
  },
  {
    name: "scroll",
    description: "Scroll the view vertically or horizontally at the target element, background app_ref window, or current pointer.",
    inputSchema: {
      type: "object",
      properties: {
        deltaY: { type: "number", description: "Vertical scroll amount (positive down, negative up)" },
        deltaX: { type: "number", description: "Horizontal scroll amount (positive right, negative left)" },
        delta: { type: "number", description: "Legacy shorthand for vertical scroll deltaY" },
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        target: { type: "object", description: "Optional element or coordinate target" },
        app_ref: { type: "object", description: "Optional background application/window reference" },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
    },
  },
  {
    name: "left_click_drag",
    description: "Click and drag from optional (fromX, fromY) or current position to (toX/x, toY/y) coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        toX: { type: "number" },
        toY: { type: "number" },
        fromX: { type: "number" },
        fromY: { type: "number" },
      },
    },
  },
  {
    name: "mouse_down",
    description: "Press and hold a mouse button at the current pointer location.",
    inputSchema: {
      type: "object",
      properties: {
        button: { type: "string", enum: ["left", "right", "middle"], default: "left" },
      },
    },
  },
  {
    name: "left_mouse_down",
    description: "Alias for mouse_down with left button.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "mouse_up",
    description: "Release a held mouse button at the current pointer location.",
    inputSchema: {
      type: "object",
      properties: {
        button: { type: "string", enum: ["left", "right", "middle"], default: "left" },
      },
    },
  },
  {
    name: "left_mouse_up",
    description: "Alias for mouse_up with left button.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },

  // --- Text & Keyboard ---
  {
    name: "type_text",
    description: "Type a text string into the active element or editable target element.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        target: { type: "object" },
        app_ref: { type: "object" },
        clearFirst: { type: "boolean", default: false },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
      required: ["text"],
    },
  },
  {
    name: "type",
    description: "Type text into a target element (semantic setValue first) or background app_ref.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        target: { type: "object" },
        app_ref: { type: "object" },
        clearFirst: { type: "boolean", default: false },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
      required: ["text"],
    },
  },
  {
    name: "press_key",
    description: "Press a keyboard key (e.g. Return, Escape, Tab, Backspace, Del, Space, ArrowDown, PgUp, F1..F20) with optional modifiers and background app_ref.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        text: { type: "string" },
        app_ref: { type: "object" },
        repeat: { type: "number", minimum: 0, maximum: 100 },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
        modifiers: {
          description: "Optional modifier chord string (e.g. 'cmd+shift') or array of modifier names (e.g. ['cmd', 'shift'])",
        },
      },
    },
  },
  {
    name: "key",
    description: "Press a key or chord (e.g. text='return', text='3', text='cmd+s') scoped to a background app_ref window (SkyLight background session on macOS, zero focus steal) or foreground.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
        key: { type: "string" },
        app_ref: { type: "object" },
        repeat: { type: "number", minimum: 0, maximum: 100 },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
        modifiers: {
          description: "Optional modifier chord string (e.g. 'cmd+shift') or array of modifier names",
        },
      },
    },
  },
  {
    name: "hotkey",
    description: "Press a keyboard shortcut combination simultaneously (e.g. ['cmd', 'shift', 'g']).",
    inputSchema: {
      type: "object",
      properties: {
        keys: { type: "array", items: { type: "string" } },
        app_ref: { type: "object" },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
      required: ["keys"],
    },
  },
  {
    name: "hold_key",
    description: "Press and hold a keyboard key for a bounded duration (default 500ms, max 10000ms) with optional modifiers and background app_ref; automatically released on stop/exit.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        text: { type: "string" },
        duration_ms: { type: "number", minimum: 0, maximum: 10000, default: 500 },
        duration: { type: "number", minimum: 0, maximum: 10, description: "Optional duration in seconds (0..10)" },
        modifiers: {
          description: "Optional modifier chord string (e.g. 'cmd+shift') or array of modifier names",
        },
        app_ref: { type: "object" },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
    },
  },
  {
    name: "set_value",
    description: "Semantically set the value of an editable accessibility element directly without synthetic keystrokes.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "object", description: "Target element ({type: 'element', state_id, index or handle})" },
        value: { type: "string" },
        app_ref: { type: "object" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
      required: ["target", "value"],
    },
  },
  {
    name: "select_text",
    description: "Select text inside a text field or document element.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "object" },
        start: { type: "number" },
        end: { type: "number" },
      },
      required: ["target"],
    },
  },

  // --- Window & App Lifecycle ---
  {
    name: "launch_app",
    description: "Launch a desktop application by name or bundle identifier (defaults to background launch without stealing focus on macOS).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "App name or bundle ID (e.g. 'Calculator', 'Finder', 'com.apple.Notes')" },
        activate: {
          type: "boolean",
          default: DEFAULT_ACTIVATE_ON_LAUNCH,
          description: "Bring application to foreground (default: false on macOS, true on Windows)",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "open_application",
    description: "Launch or resolve an application by name, bundle_id, or pid (defaults to background launch without stealing focus on macOS).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        bundle_id: { type: "string" },
        pid: { type: "number" },
        activate: {
          type: "boolean",
          default: DEFAULT_ACTIVATE_ON_LAUNCH,
          description: "Bring application to foreground (default: false on macOS, true on Windows)",
        },
      },
    },
  },
  {
    name: "focus_app",
    description: "Bring a running application to the front.",
    inputSchema: {
      type: "object",
      properties: {
        app_ref: { type: "object" },
      },
      required: ["app_ref"],
    },
  },
  {
    name: "focus_window",
    description: "Bring a specific window to the foreground.",
    inputSchema: {
      type: "object",
      properties: {
        window_id: { type: "number" },
      },
      required: ["window_id"],
    },
  },
  {
    name: "move_window",
    description: "Move a window to coordinates (x, y).",
    inputSchema: {
      type: "object",
      properties: {
        window_id: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
      },
      required: ["window_id", "x", "y"],
    },
  },
  {
    name: "resize_window",
    description: "Resize a window to specific width and height.",
    inputSchema: {
      type: "object",
      properties: {
        window_id: { type: "number" },
        width: { type: "number" },
        height: { type: "number" },
      },
      required: ["window_id", "width", "height"],
    },
  },
  {
    name: "minimize_window",
    description: "Minimize a window.",
    inputSchema: {
      type: "object",
      properties: {
        window_id: { type: "number" },
      },
      required: ["window_id"],
    },
  },
  {
    name: "maximize_window",
    description: "Maximize or fullscreen a window.",
    inputSchema: {
      type: "object",
      properties: {
        window_id: { type: "number" },
      },
      required: ["window_id"],
    },
  },

  // --- High-Level & Semantic ---
  {
    name: "find_element",
    description: "Search for a UI element by name, role, or partial label in an app state.",
    inputSchema: {
      type: "object",
      properties: {
        app_ref: { type: "object" },
        name: { type: "string" },
        role: { type: "string" },
      },
      required: ["app_ref", "name"],
    },
  },
  {
    name: "click_element",
    description: "Convenience tool to find and click an actionable element by name in one operation.",
    inputSchema: {
      type: "object",
      properties: {
        app_ref: { type: "object" },
        name: { type: "string" },
        role: { type: "string" },
        strategy: { type: "string", enum: ["auto", "a11y", "event"], default: "auto" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
      required: ["app_ref", "name"],
    },
  },
  {
    name: "set_element_value",
    description: "Convenience tool to find an editable element by name (and optional role) and set its text value.",
    inputSchema: {
      type: "object",
      properties: {
        app_ref: { type: "object" },
        name: { type: "string" },
        role: { type: "string" },
        value: { type: "string" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
      required: ["app_ref", "name", "value"],
    },
  },
  {
    name: "perform_action",
    description: "Trigger a named accessibility action on a target element (e.g. AXPress, AXConfirm, AXShowMenu).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "object" },
        action: { type: "string" },
        app_ref: { type: "object" },
        return_state: { type: "string", enum: ["compact", "full", "none"] },
      },
      required: ["target", "action"],
    },
  },

  // --- Safety & Control ---
  {
    name: "request_access",
    description: "Check desktop automation permissions (Accessibility and Screen Recording) in strictly read-only mode without opening System Settings.",
    inputSchema: {
      type: "object",
      properties: {
        types: {
          type: "array",
          items: { type: "string", enum: ["accessibility", "screen_recording"] },
        },
      },
    },
  },
  {
    name: "stop_computer_control",
    description: "Emergency kill switch: preempts in-flight waits/holds over stdio, halts all subsequent session calls (except get_capabilities/wait/stop_computer_control), and releases tracked held mouse buttons and held keys.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "wait",
    description: "Pause execution for a specified duration in milliseconds (0..30000).",
    inputSchema: {
      type: "object",
      properties: {
        ms: { type: "number", minimum: 0, maximum: 30000, default: 1000 },
      },
    },
  },
  {
    name: "read_clipboard",
    description: "Read plain text currently stored in the system clipboard.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "write_clipboard",
    description: "Write text into the system clipboard.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string" },
      },
      required: ["text"],
    },
  },
  {
    name: "get_capabilities",
    description: "Query runtime feature support and platform capability registry (Zero Fake-Success contract).",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];
