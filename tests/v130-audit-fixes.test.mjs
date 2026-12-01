import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AppNotFoundError,
  ComputerUseError,
  PermissionDeniedError,
  WindowNotFoundError,
  assignHandlesToTree,
  executeSequentialBatch,
  reduceToCompactState,
} from "../packages/core/dist/index.js";
import { MCPServer, TOOLS_MANIFEST } from "../packages/mcp-server/dist/index.js";
import { MacOSAdapter } from "../packages/platform-macos/dist/index.js";
import { WindowsAdapter } from "../packages/platform-windows/dist/index.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const macHelperBin = join(repoRoot, "packages", "platform-macos", "dist", "bin", "macos-ax-helper");

function makeMinimalValidPng(width, height) {
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) {
        c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
      }
    }
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(typeStr, dataBuf) {
    const typeBuf = Buffer.from(typeStr, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(dataBuf.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, dataBuf])), 0);
    return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowBytes = 1 + width * 4;
  const raw = Buffer.alloc(rowBytes * height, 0);
  for (let y = 0; y < height; y++) {
    raw[y * rowBytes] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const off = y * rowBytes + 1 + x * 4;
      raw[off] = 40;
      raw[off + 1] = 120;
      raw[off + 2] = 200;
      raw[off + 3] = 255;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

test("v1.3.0 Manifest: platform-accurate launch activate defaults, updated key description, and screenshot/hold_key schemas", () => {
  const expectedActivateDefault = process.platform === "win32";
  for (const name of ["launch_app", "open_application"]) {
    const tool = TOOLS_MANIFEST.find((t) => t.name === name);
    assert.ok(tool, `${name} must exist`);
    assert.equal(tool.inputSchema.properties.activate.default, expectedActivateDefault);
  }

  const keyTool = TOOLS_MANIFEST.find((t) => t.name === "key");
  assert.ok(keyTool);
  assert.ok(!keyTool.description.includes("postToPid"), "key description must not mention legacy postToPid");

  const shotTool = TOOLS_MANIFEST.find((t) => t.name === "screenshot");
  assert.ok(shotTool.inputSchema.properties.output_path);
  assert.ok(shotTool.inputSchema.properties.native_resolution);

  const holdTool = TOOLS_MANIFEST.find((t) => t.name === "hold_key");
  assert.ok(holdTool.inputSchema.properties.duration_ms);
  assert.ok(holdTool.inputSchema.properties.duration);
});

test(
  "Bug 1 & Bug 12 (Swift CLI): extended KEY_CODES (del/pgup/pgdn/ins/f13..f20/modifiers), trailing --dry-run flag, and unrecognized multi-char key rejection",
  { skip: process.platform !== "darwin" },
  async () => {
    assert.equal(existsSync(macHelperBin), true);
    const run = (args) => spawnSync(macHelperBin, args, { encoding: "utf-8", timeout: 5000 });

    const expectedKeys = [
      "del", "pgup", "pgdn", "ins", "insert",
      "f13", "f14", "f15", "f16", "f17", "f18", "f19", "f20",
      "shift", "cmd", "ctrl", "alt",
    ];
    for (const k of expectedKeys) {
      // Also exercises trailing boolean `--dry-run` without explicit "1"
      const res = run(["key", "--key", k, "--dry-run"]);
      assert.equal(res.status, 0, `Key '${k}' must succeed in dry-run: ${res.stdout}`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.dry_run, true);
      assert.equal(typeof parsed.key_code, "number", `Key '${k}' must resolve to a numeric CGKeyCode`);
    }

    // Unrecognized multi-character key name must fail closed with invalid_argument before allocating/posting any CGEvent
    for (const badKey of ["ArrowUpward", "enter_typo", "spacebar"]) {
      const badRes = run(["key", "--key", badKey]);
      assert.equal(badRes.status, 1, `Unrecognized key '${badKey}' must exit 1`);
      assert.equal(JSON.parse(badRes.stdout.trim()).code, "invalid_argument");
    }

    // Adapter-level defense-in-depth before spawning helper
    const mac = new MacOSAdapter();
    mac.runHelper = async () => {
      throw new Error("Should not spawn helper on unrecognized multi-char key");
    };
    await assert.rejects(() => mac.pressKey("ArrowUpward"), (err) => err.code === "invalid_argument");
  }
);

test("Bug 2: Strict schema validation rejects undeclared/camelCase fields and normalizes string modifiers across all click variants", async () => {
  const clickCalls = [];
  const adapter = new MacOSAdapter();
  adapter.runHelper = async (args) => {
    clickCalls.push(args);
    return { ok: true, mode: "skylight_background" };
  };
  const server = new MCPServer(adapter);

  const rejectedPayloads = [
    ["key", { text: " ", appRef: { name: "Anki" } }],
    ["click", { target: { type: "coordinate", x: 10, y: 10 }, windowId: 123 }],
    ["get_app_state", { app_ref: { pid: 100, windowId: 456 } }],
    ["get_app_state", { app_ref: {} }],
    ["left_click", { target: { type: "element", stateId: "s_123", index: 0 } }],
    ["left_click", { target: { type: "coordinate", x: 10, y: 20, appRef: { pid: 1 } } }],
  ];

  for (const [tool, badArgs] of rejectedPayloads) {
    const res = await server.handleCallTool(tool, badArgs);
    assert.equal(res.isError, true, `${tool} with ${JSON.stringify(badArgs)} must fail closed`);
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.code, "invalid_argument");
    assert.equal(body.action_sent, false);
  }
  assert.equal(clickCalls.length, 0, "Zero helper calls allowed on invalid schema inputs");

  // String modifiers on double_click, triple_click, right_click, middle_click must normalize cleanly without crashing on mods.join
  for (const tool of ["double_click", "triple_click", "right_click", "middle_click"]) {
    const res = await server.handleCallTool(tool, {
      target: { type: "coordinate", x: 50, y: 60 },
      modifiers: "cmd+shift",
    });
    assert.equal(res.isError, undefined, `${tool} with chord string modifiers must succeed`);
  }
  assert.equal(clickCalls.length, 4);
  for (const call of clickCalls) {
    const modIdx = call.indexOf("--modifiers");
    assert.ok(modIdx >= 0, "Must pass --modifiers to click-coord");
    assert.equal(call[modIdx + 1], "cmd,shift");
  }
});

test("Bug 3: pressKey and typeText always scope --pid even when app is active (preventing TOCTOU window-switch leaks)", async () => {
  const mac = new MacOSAdapter();
  const seen = [];
  mac.runHelper = async (args) => {
    seen.push(args);
    if (args[0] === "list-apps") {
      return [{ pid: 888, name: "Anki", active: true }];
    }
    return { ok: true };
  };

  await mac.pressKey(" ", [], { appRef: { name: "Anki", window_id: 444 } });
  const keyCall = seen.find((a) => a[0] === "key");
  assert.ok(keyCall.includes("--pid") && keyCall.includes("888"), "pressKey must pass --pid even when active=true");
  assert.ok(keyCall.includes("--window-id") && keyCall.includes("444"), "pressKey must pass --window-id");

  seen.length = 0;
  await mac.typeText("hello", { appRef: { name: "Anki", window_id: 444 } });
  const typeCall = seen.find((a) => a[0] === "type-unicode");
  assert.ok(typeCall.includes("--pid") && typeCall.includes("888"), "typeText must pass --pid even when active=true");
  assert.ok(typeCall.includes("--window-id") && typeCall.includes("444"), "typeText must pass --window-id");
});

test(
  "Bug 3 & Bug 4 (Darwin native): scroll negates axes, 0-window background scroll & missing explicit window_id fail closed with window_not_found",
  { skip: process.platform !== "darwin" },
  async () => {
    const run = (args) => spawnSync(macHelperBin, args, { encoding: "utf-8", timeout: 5000 });

    // Scroll axis negation: positive deltaY (down) -> negative wheel_y; negative deltaX (left) -> positive wheel_x
    const scrollDry = run(["pointer-op", "--op", "scroll", "--delta-y", "120", "--delta-x", "-45", "--dry-run"]);
    assert.equal(scrollDry.status, 0, scrollDry.stdout);
    const parsedScroll = JSON.parse(scrollDry.stdout.trim());
    assert.equal(parsedScroll.wheel_y, -120);
    assert.equal(parsedScroll.wheel_x, 45);

    // Spawn a disposable local headless Node child (0 GUI windows) to verify window_not_found without touching any user app
    const dummyChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
    try {
      const dummyPid = String(dummyChild.pid);
      // Explicit missing --window-id on key must fail with window_not_found
      const missingWinKey = run(["key", "--key", "a", "--pid", dummyPid, "--window-id", "999999999"]);
      assert.equal(missingWinKey.status, 1);
      assert.equal(JSON.parse(missingWinKey.stdout.trim()).code, "window_not_found");

      // Scoped scroll on 0-window PID must fail with window_not_found (never fall back to global .cghidEventTap)
      const zeroWinScroll = run(["pointer-op", "--op", "scroll", "--delta-y", "100", "--pid", dummyPid]);
      assert.equal(zeroWinScroll.status, 1);
      assert.equal(JSON.parse(zeroWinScroll.stdout.trim()).code, "window_not_found");

      // Out-of-bounds point click on PID must fail with window_not_found
      const oobClick = run(["click-coord", "--x", "99999", "--y", "99999", "--require-pid", dummyPid]);
      assert.equal(oobClick.status, 1);
      assert.equal(JSON.parse(oobClick.stdout.trim()).code, "window_not_found");
    } finally {
      dummyChild.kill("SIGTERM");
    }
  }
);

test("Bug 4: scroll(strategy='a11y') and Windows background scroll safety", async () => {
  const mac = new MacOSAdapter();
  mac.runHelper = async (args) => {
    if (args[0] === "act-element" && args.includes("scroll")) return { ok: true };
    throw new Error("Unexpected call: " + args.join(" "));
  };
  await assert.rejects(
    () => mac.scroll({ deltaY: 100, strategy: "a11y" }),
    (err) => err.code === "invalid_argument"
  );

  mac.activeStates.set("s_scr", {
    appRef: { pid: 300, name: "Notes" },
    tree: assignHandlesToTree(300, [
      {
        index: 0,
        handle: "",
        window_id: 701,
        role: "scrollarea",
        name: "Body",
        capabilities: ["scrollable"],
        actions: [],
        ax_path: [0, 0],
      },
    ]),
  });
  const a11yRes = await mac.scroll({
    target: { type: "element", state_id: "s_scr", index: 0 },
    deltaY: 160,
    strategy: "a11y",
  });
  assert.equal(a11yRes.ok, true);

  // WindowsAdapter: background app scroll without ScrollPattern must throw foreground_required BEFORE moving cursor
  const win = new WindowsAdapter();
  const winCalls = [];
  win.runHelper = async (args) => {
    winCalls.push(args);
    if (args[0] === "list-apps") {
      return [{ pid: 4040, name: "notepad", bundle_id: "notepad.exe", active: false, windows_count: 1 }];
    }
    if (args[0] === "act-element" && args.includes("scroll")) {
      return { ok: true };
    }
    throw new Error("Should not move pointer or send wheel to background Windows app: " + args.join(" "));
  };

  await assert.rejects(
    () => win.scroll({ appRef: { pid: 4040 }, deltaY: 120 }),
    (err) => err.code === "foreground_required" && err.actionSent === false
  );
  assert.deepEqual(winCalls, [["list-apps"]]);

  // WindowsAdapter: background scrollable element uses zero-focus UIA ScrollPattern
  win.activeStates.set("s_win_scr", {
    appRef: { pid: 4040, name: "notepad" },
    tree: assignHandlesToTree(4040, [
      {
        index: 0,
        handle: "",
        window_id: 9001,
        role: "textarea",
        identifier: "Edit1",
        name: "Text Editor",
        capabilities: ["editable", "scrollable"],
        actions: ["setValue", "scroll"],
        ax_path: [9001, 0],
      },
    ]),
  });
  const winBgScroll = await win.scroll({
    target: { type: "element", state_id: "s_win_scr", index: 0 },
    deltaY: 240,
  });
  assert.equal(winBgScroll.ok, true);
});

test("Bug 5 & Improvement 1: MCP ImageContent, 1x PNG downsampling, PermissionDeniedError, WindowNotFoundError, output_path, and zero lastStateMap base64 retention", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "zov-shot-test-"));
  try {
    // 1. Test native downsample-png on Darwin with a synthetic 200x100 PNG -> 100x50 PNG (1px == 1pt)
    if (process.platform === "darwin") {
      const srcPng = join(tmpDir, "retina-200x100.png");
      const dstPng = join(tmpDir, "logical-100x50.png");
      writeFileSync(srcPng, makeMinimalValidPng(200, 100));
      const dsRes = spawnSync(
        macHelperBin,
        ["downsample-png", "--in", srcPng, "--out", dstPng, "--width", "100", "--height", "50"],
        { encoding: "utf-8", timeout: 5000 }
      );
      assert.equal(dsRes.status, 0, dsRes.stdout);
      const outBuf = readFileSync(dstPng);
      assert.equal(outBuf.readUInt32BE(16), 100);
      assert.equal(outBuf.readUInt32BE(20), 50);

      // Nonexistent window_id on takeScreenshot throws WindowNotFoundError
      const realMac = new MacOSAdapter();
      await assert.rejects(
        () => realMac.takeScreenshot({ window_id: 999999999 }),
        (err) => err instanceof WindowNotFoundError && err.code === "window_not_found"
      );
    }

    // 2. PermissionDeniedError when screen_recording is false
    const deniedMac = new MacOSAdapter();
    deniedMac.runHelper = async (args) => {
      if (args[0] === "permissions") return { accessibility: true, screen_recording: false };
      if (args[0] === "screen-info") return { displays: 1, main_display: { width: 1440, height: 900, scale: 2 }, platform: "darwin" };
      throw new Error("Unexpected: " + args.join(" "));
    };
    await assert.rejects(
      () => deniedMac.takeScreenshot(),
      (err) => err instanceof PermissionDeniedError && err.code === "permission_denied"
    );

    // 3. MCPServer emits native ImageContent ({ type: "image", data, mimeType: "image/png" }) and strips base64 from text & lastStateMap
    const sampleB64 = makeMinimalValidPng(80, 40).toString("base64");
    const mockAdapter = {
      platform: "darwin",
      async takeScreenshot(opts) {
        return {
          base64: sampleB64,
          width: 80,
          height: 40,
          scale_factor: 1,
          native_scale_factor: 2,
          point_width: 80,
          point_height: 40,
          bounds: { x: 10, y: 20, width: 80, height: 40 },
          ...(opts?.output_path ? { output_path: opts.output_path } : {}),
        };
      },
      async getAppState(appRef) {
        return {
          state_id: "s_img_state_1",
          app: { pid: appRef.pid || 77, name: "Anki", active: false },
          active_window: {
            id: 501,
            pid: 77,
            title: "Anki",
            app_name: "Anki",
            bounds: { x: 10, y: 20, width: 80, height: 40 },
            is_minimized: false,
            is_focused: false,
          },
          tree: [],
          element_count: 0,
          timestamp: Date.now(),
          screenshot_base64: sampleB64,
          screenshot: {
            width: 80,
            height: 40,
            scale_factor: 1,
            point_width: 80,
            point_height: 40,
            bounds: { x: 10, y: 20, width: 80, height: 40 },
          },
        };
      },
    };

    const server = new MCPServer(mockAdapter);
    const outPath = join(tmpDir, "out.png");
    const shotRes = await server.handleCallTool("screenshot", { output_path: outPath });
    assert.equal(shotRes.isError, undefined);
    assert.equal(shotRes.content.length, 2);
    assert.equal(shotRes.content[0].type, "text");
    assert.ok(!shotRes.content[0].text.includes(sampleB64), "Text metadata must NOT inline raw base64 PNG");
    const shotMeta = JSON.parse(shotRes.content[0].text);
    assert.equal(shotMeta.scale_factor, 1);
    assert.equal(shotMeta.output_path, outPath);
    assert.deepEqual(shotMeta.bounds, { x: 10, y: 20, width: 80, height: 40 });
    assert.equal(shotRes.content[1].type, "image");
    assert.equal(shotRes.content[1].mimeType, "image/png");
    assert.equal(shotRes.content[1].data, sampleB64);

    const stateRes = await server.handleCallTool("get_app_state", {
      app_ref: { pid: 77 },
      include_screenshot: true,
    });
    assert.equal(stateRes.content.length, 2);
    assert.ok(!stateRes.content[0].text.includes(sampleB64), "get_app_state text JSON must NOT inline raw base64 PNG");
    assert.equal(stateRes.content[1].type, "image");
    assert.equal(stateRes.content[1].data, sampleB64);

    // Verify lastStateMap does NOT retain screenshot_base64
    for (const cached of server.lastStateMap.values()) {
      assert.equal(cached.screenshot_base64, undefined, "lastStateMap must never retain screenshot_base64");
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Bug 6: Multi-window handle isolation, secondary window --window-id routing, and --expected-window-id verification", async () => {
  const multiWinTree = assignHandlesToTree(1001, [
    {
      index: 0,
      handle: "",
      window_id: 1001,
      role: "window",
      name: "Main Deck",
      capabilities: [],
      actions: [],
      ax_path: [0],
      children: [
        {
          index: 0,
          handle: "",
          role: "button",
          name: "Close",
          bounds: { x: 20, y: 20, width: 20, height: 20 },
          capabilities: ["pressable"],
          actions: ["AXPress"],
          ax_path: [0, 0],
        },
        {
          index: 0,
          handle: "",
          role: "link",
          name: "Study",
          bounds: { x: 100, y: 100, width: 60, height: 24 },
          capabilities: ["clickable"],
          actions: ["AXRaise"],
          ax_path: [0, 1],
        },
      ],
    },
    {
      index: 0,
      handle: "",
      window_id: 2002,
      role: "window",
      name: "Browse Cards",
      capabilities: [],
      actions: [],
      ax_path: [1],
      children: [
        {
          index: 0,
          handle: "",
          role: "button",
          name: "Close",
          bounds: { x: 620, y: 20, width: 20, height: 20 },
          capabilities: ["pressable"],
          actions: ["AXPress"],
          ax_path: [1, 0],
        },
        {
          index: 0,
          handle: "",
          role: "link",
          name: "Study",
          bounds: { x: 700, y: 100, width: 60, height: 24 },
          capabilities: ["clickable"],
          actions: ["AXRaise"],
          ax_path: [1, 1],
        },
      ],
    },
  ]);

  const win1Close = multiWinTree[0].children[0];
  const win2Close = multiWinTree[1].children[0];
  const win2Study = multiWinTree[1].children[1];

  assert.notEqual(win1Close.handle, win2Close.handle, "Same-named controls in different windows must get unique handles");
  assert.equal(win1Close.ambiguous, undefined);
  assert.equal(win2Close.ambiguous, undefined);
  assert.equal(win2Close.window_id, 2002);

  const mac = new MacOSAdapter();
  const helperCalls = [];
  mac.runHelper = async (args) => {
    helperCalls.push(args);
    return { ok: true, mode: "skylight_background" };
  };
  mac.activeStates.set("s_multi", {
    appRef: { pid: 555, name: "Anki", window_id: 1001 },
    tree: multiWinTree,
  });

  // Clicking AXPress button in Window 2 passes --expected-window-id 2002
  await mac.click({ type: "element", state_id: "s_multi", handle: win2Close.handle });
  assert.ok(helperCalls[0].includes("--expected-window-id") && helperCalls[0].includes("2002"));

  // Clicking non-AXPress Qt link in Window 2 passes --window-id 2002 (NOT Window 1's 1001!)
  helperCalls.length = 0;
  await mac.click({ type: "element", state_id: "s_multi", handle: win2Study.handle });
  assert.equal(helperCalls[0][0], "click-coord");
  const widIdx = helperCalls[0].indexOf("--window-id");
  assert.ok(widIdx >= 0);
  assert.equal(helperCalls[0][widIdx + 1], "2002");

  // On Darwin: inspect with nonexistent --window-id fails with window_not_found
  if (process.platform === "darwin") {
    const apps = JSON.parse(spawnSync(macHelperBin, ["list-apps"], { encoding: "utf-8" }).stdout);
    const finder = apps.find((a) => a.bundle_id === "com.apple.finder") || apps[0];
    if (finder) {
      const badInspect = spawnSync(
        macHelperBin,
        ["inspect", "--pid", String(finder.pid), "--window-id", "999999999"],
        { encoding: "utf-8", timeout: 5000 }
      );
      assert.equal(badInspect.status, 1);
      assert.equal(JSON.parse(badInspect.stdout.trim()).code, "window_not_found");
    }
  }
});

test("Bug 7 & Bug 10: Localized macOS app name resolution ('Finder' <-> '访达') and overlay-free list-windows", async () => {
  const mac = new MacOSAdapter();
  mac.runHelper = async (args) => {
    if (args[0] === "list-apps") {
      return [
        {
          pid: 312,
          name: "访达",
          bundle_id: "com.apple.finder",
          bundle_name: "Finder",
          executable_name: "Finder",
          aliases: ["访达", "Finder"],
          active: false,
        },
      ];
    }
    if (args[0] === "inspect") {
      return {
        app: { pid: 312, name: "访达", bundle_id: "com.apple.finder", active: false },
        elements: [],
      };
    }
    throw new Error("Unexpected: " + args.join(" "));
  };

  const st = await mac.getAppState({ name: "Finder" });
  assert.equal(st.app.pid, 312);

  if (process.platform === "darwin") {
    const resolvedFinder = spawnSync(macHelperBin, ["resolve-app", "--query", "Finder"], {
      encoding: "utf-8",
      timeout: 5000,
    });
    assert.equal(resolvedFinder.status, 0, resolvedFinder.stdout);
    const finderObj = JSON.parse(resolvedFinder.stdout.trim());
    assert.ok(finderObj.pid > 0);
    assert.equal(finderObj.bundle_id, "com.apple.finder");

    const winsRes = spawnSync(macHelperBin, ["list-windows"], { encoding: "utf-8", timeout: 5000 });
    assert.equal(winsRes.status, 0);
    const wins = JSON.parse(winsRes.stdout.trim());
    const focusedCount = wins.filter((w) => w.is_focused).length;
    assert.ok(focusedCount <= 1, "At most one window may report is_focused=true");
    assert.ok(!wins.some((w) => w.app_name === "Cua Driver"), "Accessory overlay Cua Driver must be filtered");

    // Non-vacuous CI check: verify running .accessory system daemons exist on Darwin and zero .accessory PIDs appear in unfiltered list-windows
    const regApps = JSON.parse(spawnSync(macHelperBin, ["list-apps"], { encoding: "utf-8", timeout: 5000 }).stdout);
    const allApps = JSON.parse(
      spawnSync(macHelperBin, ["list-apps", "--include-accessory"], { encoding: "utf-8", timeout: 5000 }).stdout
    );
    const regPids = new Set(regApps.map((a) => a.pid));
    const accessoryOnlyPids = new Set(allApps.filter((a) => !regPids.has(a.pid)).map((a) => a.pid));
    assert.ok(accessoryOnlyPids.size > 0, "macOS session must have at least one .accessory process for non-vacuous filtering check");
    for (const w of wins) {
      assert.equal(accessoryOnlyPids.has(w.pid), false, `Accessory process window leaked into unfiltered list-windows: ${w.app_name} (pid=${w.pid})`);
    }
  }
});

test("Bug 8: typeText reports action_sent=true after partial click/clearFirst mutation and checks Windows foreground BEFORE clicking", async () => {
  const mac = new MacOSAdapter();
  mac.runHelper = async (args) => {
    if (args[0] === "key") return { ok: true };
    if (args[0] === "type-unicode") {
      throw new ComputerUseError("helper died before typing", "operation_failed", false, false);
    }
    return { ok: true };
  };

  await assert.rejects(
    () => mac.typeText("hello", { clearFirst: true }),
    (err) => {
      assert.equal(err.actionSent, true, "After clearFirst mutated OS state, error MUST report actionSent=true");
      return true;
    }
  );

  // WindowsAdapter: editable element whose setValue fails when app is in background MUST throw foreground_required BEFORE click-coord
  const win = new WindowsAdapter();
  const winCalls = [];
  win.runHelper = async (args) => {
    winCalls.push(args[0]);
    if (args[0] === "act-element") {
      throw new ComputerUseError("ValuePattern not supported", "not_settable", false, false);
    }
    if (args[0] === "list-apps") {
      return [{ pid: 6060, name: "CustomApp", bundle_id: "CustomApp.exe", active: false, windows_count: 1 }];
    }
    throw new Error("MUST NOT reach click-coord when background app fails setValue: " + args.join(" "));
  };
  win.activeStates.set("s_win_b8", {
    appRef: { pid: 6060, name: "CustomApp" },
    tree: assignHandlesToTree(6060, [
      {
        index: 0,
        handle: "",
        role: "textfield",
        name: "Search",
        bounds: { x: 50, y: 50, width: 200, height: 30 },
        capabilities: ["editable"],
        actions: [],
        ax_path: [6060, 0],
      },
    ]),
  });

  await assert.rejects(
    () => win.typeText("query", undefined, { type: "element", state_id: "s_win_b8", index: 0 }),
    (err) => err.code === "foreground_required" && err.actionSent === false
  );
  assert.deepEqual(winCalls, ["act-element", "list-apps"]);
});

test("Bug 9 & Improvement 2: CompactAppState folds redundant child statictext and click_element / set_element_value prioritize actionable roles", async () => {
  const rawTree = assignHandlesToTree(500, [
    {
      index: 0,
      handle: "",
      role: "window",
      name: "Dialog",
      capabilities: [],
      actions: [],
      children: [
        {
          index: 0,
          handle: "",
          role: "button",
          name: "Study Now",
          capabilities: ["pressable"],
          actions: ["AXPress"],
          children: [
            {
              index: 0,
              handle: "",
              role: "statictext",
              name: "Study Now",
              capabilities: [],
              actions: [],
            },
          ],
        },
        {
          index: 0,
          handle: "",
          role: "statictext",
          name: "Username",
          capabilities: [],
          actions: [],
        },
        {
          index: 0,
          handle: "",
          role: "textfield",
          name: "Username",
          value: "",
          capabilities: ["editable"],
          actions: ["setValue"],
        },
      ],
    },
  ]);

  const state = {
    state_id: "s_fold_1",
    app: { pid: 500, name: "Anki", active: false },
    tree: rawTree,
    element_count: 5,
    timestamp: Date.now(),
  };

  const compact = reduceToCompactState(state);
  const studyMatches = compact.elements.filter((e) => e.n === "Study Now");
  assert.equal(studyMatches.length, 1, "Redundant single-child statictext under button must be folded");
  assert.equal(studyMatches[0].r, "button");

  const clickedTargets = [];
  const valuedTargets = [];
  const server = new MCPServer({
    platform: "darwin",
    async getAppState() {
      return state;
    },
    async click(target) {
      clickedTargets.push(target);
      return { ok: true, action: "click", action_sent: true, receipt: "Clicked" };
    },
    async setValue(target, val) {
      valuedTargets.push({ target, val });
      return { ok: true, action: "set_value", action_sent: true, receipt: "Set" };
    },
  });

  const clickRes = await server.handleCallTool("click_element", { app_ref: { pid: 500 }, name: "Study Now" });
  assert.equal(clickRes.isError, undefined);
  assert.equal(clickedTargets.length, 1);

  const setRes = await server.handleCallTool("set_element_value", {
    app_ref: { pid: 500 },
    name: "Username",
    value: "alice",
  });
  assert.equal(setRes.isError, undefined, "set_element_value must prioritize editable textfield over statictext label");
  assert.equal(valuedTargets.length, 1);
  assert.equal(valuedTargets[0].val, "alice");
});

test("Bug 12 & Improvement 3: JSON-RPC -32700/-32600/notifications, canonical diff keying, hold_key release, --preserve-skills probe sync, and mid-task PID exit reporting", async () => {
  // 1. Stdio JSON-RPC -32700, -32600, and silent notifications
  const serverPath = join(repoRoot, "packages", "mcp-server", "dist", "bin", "server.js");
  const proc = spawn(process.execPath, [serverPath], { stdio: ["pipe", "pipe", "pipe"] });
  const responses = [];
  let outBuf = "";
  proc.stdout.on("data", (chunk) => {
    outBuf += chunk.toString("utf8");
    let nl = outBuf.indexOf("\n");
    while (nl >= 0) {
      const line = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
      nl = outBuf.indexOf("\n");
    }
  });

  const rpcStream =
    [
      "{ malformed json",
      "[]",
      JSON.stringify({ jsonrpc: "1.0", id: 10, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", method: "ping" }), // notification without id -> must NOT emit response
      JSON.stringify({ jsonrpc: "2.0", id: 42, method: "ping" }),
    ].join("\n") + "\n";

  proc.stdin.write(rpcStream);
  proc.stdin.end();
  const code = await new Promise((r) => proc.on("close", r));
  assert.equal(code, 0);
  assert.equal(responses.length, 4, `Expected 4 responses (zero for notifications), got ${responses.length}`);
  assert.equal(responses[0].error.code, -32700);
  assert.equal(responses[1].error.code, -32600);
  assert.equal(responses[2].id, 10);
  assert.equal(responses[2].error.code, -32600);
  assert.equal(responses[3].id, 42);
  assert.deepEqual(responses[3].result, {});

  // 2. Canonical pid:window_id diff baseline across { name } and { pid }
  let rev = 1;
  const diffServer = new MCPServer({
    platform: "darwin",
    async getAppState() {
      return {
        state_id: `s_canon_${rev}`,
        app: { pid: 321, name: "Finder", active: false },
        active_window: {
          id: 901,
          pid: 321,
          title: "Downloads",
          app_name: "Finder",
          bounds: { x: 0, y: 0, width: 600, height: 400 },
          is_minimized: false,
          is_focused: false,
        },
        tree: [
          {
            index: 0,
            handle: "h_item",
            role: "textfield",
            name: "Filter",
            value: `v${rev++}`,
            capabilities: ["editable"],
            actions: [],
          },
        ],
        element_count: 1,
        timestamp: Date.now(),
      };
    },
  });
  await diffServer.handleCallTool("get_app_state", { app_ref: { name: "Finder" }, detail: "compact" });
  const diffRes = await diffServer.handleCallTool("get_app_state", { app_ref: { pid: 321 }, detail: "diff" });
  const diffJson = JSON.parse(diffRes.content[0].text);
  assert.equal(diffJson.diff_baseline_missing, undefined, "Diff must match baseline by resolved pid:window_id");
  assert.equal(diffJson.modified_elements.length, 1);

  // 3. hold_key duration_ms and releaseHeldInputs key-up cleanup
  const holdAdapter = new MacOSAdapter();
  const holdCalls = [];
  holdAdapter.runHelper = async (args) => {
    holdCalls.push(args);
    if (args.includes("--hold-ms")) {
      throw new ComputerUseError("interrupted mid-hold", "operation_cancelled", true, true);
    }
    return { ok: true };
  };
  await assert.rejects(() => holdAdapter.holdKey("shift", 400, ["cmd"]));
  assert.deepEqual(holdCalls[0], ["key", "--key", "shift", "--hold-ms", "400", "--modifiers", "cmd"]);
  assert.deepEqual(holdCalls[1], ["key", "--key", "shift", "--op", "up", "--modifiers", "cmd"]);

  // 4. install.mjs --preserve-skills still installs/updates scripts/rpc_probe.py
  const fakeHome = mkdtempSync(join(tmpdir(), "zov-preserve-probe-"));
  try {
    const skillDir = join(fakeHome, ".gemini", "config", "skills", "zov-computer-use");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: zov-computer-use\n---\nCUSTOM", "utf-8");
    writeFileSync(join(fakeHome, ".gemini", "config", "mcp_config.json"), "{}", "utf-8");

    execFileSync(
      process.execPath,
      [join(repoRoot, "scripts", "install.mjs"), "--home", fakeHome, "--client", "antigravity", "--preserve-skills", "--skip-probe"],
      { cwd: repoRoot, stdio: "pipe" }
    );
    assert.equal(readFileSync(join(skillDir, "SKILL.md"), "utf-8"), "---\nname: zov-computer-use\n---\nCUSTOM");
    assert.equal(
      existsSync(join(skillDir, "scripts", "rpc_probe.py")),
      true,
      "--preserve-skills must still sync scripts/rpc_probe.py"
    );
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }

  // 5. Mid-batch target PID exit detection
  let stepOneDone = false;
  const batchReport = await executeSequentialBatch(
    {
      platform: "darwin",
      async listApps() {
        return stepOneDone ? [] : [{ pid: 7777, name: "TempApp", active: false }];
      },
      async pressKey() {
        stepOneDone = true;
        return { ok: true, action: "press_key", action_sent: true, receipt: "ok" };
      },
    },
    [
      { name: "First key", action: "pressKey", key: "tab" },
      { name: "Second key after exit", action: "pressKey", key: "return" },
    ],
    { throttleMs: 5, appRef: { pid: 7777 } }
  );
  assert.equal(batchReport.overall_success, false);
  assert.equal(batchReport.completed_steps, 1);
  assert.equal(batchReport.error_code, "app_not_found");

  // 6. cua screenshot CLI flags (--window-id / --display-id / --native-resolution)
  const helpOut = spawnSync(process.execPath, [join(repoRoot, "packages", "cli", "bin", "cua.mjs"), "help"], {
    encoding: "utf-8",
  });
  assert.equal(helpOut.status, 0);
  assert.match(helpOut.stdout, /--window-id/);
  assert.match(helpOut.stdout, /--display-id/);

  const badCliWin = spawnSync(
    process.execPath,
    [join(repoRoot, "packages", "cli", "bin", "cua.mjs"), "screenshot", "--window-id", "0"],
    { encoding: "utf-8" }
  );
  assert.equal(badCliWin.status, 1);
});
