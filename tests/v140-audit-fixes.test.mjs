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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AppNotFoundError,
  ComputerUseError,
  InvalidArgumentError,
  UnsupportedPlatformError,
  assignHandlesToTree,
  computeStateDiff,
  countGraphemeClusters,
  parsePngDimensions,
  reduceToCompactState,
  validateSafeOutputPath,
  writePngOutputSafe,
} from "../packages/core/dist/index.js";
import { MCPServer, createPlatformAdapter } from "../packages/mcp-server/dist/index.js";
import { MacOSAdapter } from "../packages/platform-macos/dist/index.js";
import { WindowsAdapter } from "../packages/platform-windows/dist/index.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const macHelperBin = join(repoRoot, "packages", "platform-macos", "dist", "bin", "macos-ax-helper");
const swiftSrcPath = join(repoRoot, "packages", "platform-macos", "native", "macos-ax-helper.swift");
const winCsSrcPath = join(repoRoot, "packages", "platform-windows", "native", "windows-uia-helper.cs");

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
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rowBytes = 1 + width * 4;
  const raw = Buffer.alloc(rowBytes * height, 0);
  const idat = deflateSync(raw);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

function findElementWithIdentifier(nodes) {
  for (const n of nodes) {
    if (n.identifier && n.identifier.trim().length > 0 && Array.isArray(n.ax_path) && n.ax_path.length > 0) {
      return n;
    }
    if (Array.isArray(n.children)) {
      const found = findElementWithIdentifier(n.children);
      if (found) return found;
    }
  }
  return null;
}

test("Audit #1 & #14b: screenshot.output_path blocks traversal, non-PNG overwrite, symlinks, dot-dirs, and corrupt PNGs", async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "zov-outpath-sec-"));
  const nonTmpDir = join(repoRoot, "dist", `.non-tmp-test-${process.pid}-${Date.now()}`);
  mkdirSync(nonTmpDir, { recursive: true });

  try {
    const validPng = makeMinimalValidPng(32, 24);
    const subDir = join(tmpRoot, "sub");
    mkdirSync(subDir, { recursive: true });

    const preciousConf = join(tmpRoot, "precious.conf");
    writeFileSync(preciousConf, "SECRET_CONFIG=keep_me\n", "utf-8");

    const disguisedNonPng = join(tmpRoot, "disguised.png");
    writeFileSync(disguisedNonPng, "NOT_A_PNG_SECRET_DATA", "utf-8");

    const existingOutsidePng = join(nonTmpDir, "existing.png");
    writeFileSync(existingOutsidePng, validPng);

    // 1. Path traversal `..` and non-.png extension must be rejected at both MCPServer & writePngOutputSafe layers
    const server = new MCPServer({
      platform: "darwin",
      async takeScreenshot() {
        throw new Error("MUST NOT reach adapter.takeScreenshot on unsafe output_path");
      },
    });

    const badPaths = [
      `${subDir}/../precious.conf`,
      `${subDir}/../escaped.png`,
      `../../escaped.png`,
      process.platform === "win32" ? "C:\\Windows\\zov-forbidden.png" : "/etc/zov-forbidden.png",
      preciousConf,
      join(tmpRoot, ".png"),
      join(tmpRoot, "bad\x00.png"),
      join(tmpRoot, ".ssh", "authorized.png"),
      join(tmpRoot, ".git", "hook.png"),
      disguisedNonPng,
      existingOutsidePng,
      tmpRoot, // directory
    ];

    if (process.platform !== "win32") {
      const symlinkFile = join(tmpRoot, "sym-target.png");
      symlinkSync(preciousConf, symlinkFile);
      badPaths.push(symlinkFile);

      const outsideTargetDir = join(nonTmpDir, "real-dir");
      mkdirSync(outsideTargetDir, { recursive: true });
      const symlinkDir = join(tmpRoot, "sym-dir");
      symlinkSync(outsideTargetDir, symlinkDir);
      badPaths.push(join(symlinkDir, "escape.png"));
    }

    for (const bad of badPaths) {
      const res = await server.handleCallTool("screenshot", { output_path: bad });
      assert.equal(res.isError, true, `Unsafe output_path '${bad}' must fail closed`);
      const errJson = JSON.parse(res.content[0].text);
      assert.equal(errJson.code, "invalid_argument");
      assert.equal(errJson.action_sent, false);
      await assert.rejects(() => writePngOutputSafe(bad, validPng), InvalidArgumentError);
    }

    // Verify precious.conf and disguised.png were NOT modified
    assert.equal(readFileSync(preciousConf, "utf-8"), "SECRET_CONFIG=keep_me\n");
    assert.equal(readFileSync(disguisedNonPng, "utf-8"), "NOT_A_PNG_SECRET_DATA");

    // 2. Valid new .png path inside tmpdir (and new .png path in non-tmp dir when file does NOT yet exist) succeeds
    const cleanTmpPng = join(tmpRoot, "nested", "clean-shot.png");
    const writtenTmp = await writePngOutputSafe(cleanTmpPng, validPng);
    assert.equal(existsSync(writtenTmp), true);
    assert.deepEqual(parsePngDimensions(readFileSync(writtenTmp)), { width: 32, height: 24 });

    const freshNonTmpPng = join(nonTmpDir, "brand-new.png");
    const writtenFresh = await writePngOutputSafe(freshNonTmpPng, validPng);
    assert.equal(existsSync(writtenFresh), true);
    // Second write to existing non-tmp file must fail closed!
    await assert.rejects(() => writePngOutputSafe(freshNonTmpPng, validPng), InvalidArgumentError);

    // 3. WindowsAdapter.takeScreenshot validates output_path BEFORE helper spawn and rejects corrupt non-PNG bytes (#14b)
    const win = new WindowsAdapter();
    let helperCalled = false;
    win.runHelper = async () => {
      helperCalled = true;
      return { ok: true, width: 32, height: 24, scale_factor: 1, point_width: 32, point_height: 24 };
    };
    await assert.rejects(
      () => win.takeScreenshot({ output_path: join(subDir, "..", "precious.conf") }),
      InvalidArgumentError
    );
    assert.equal(helperCalled, false, "Must reject bad output_path before invoking native helper");

    // Corrupt non-PNG bytes written by helper must throw ComputerUseError instead of defaulting to 1920x1080
    assert.throws(() => parsePngDimensions(Buffer.from("not a png"), "screencapture"), ComputerUseError);
    assert.ok(validateSafeOutputPath(join(tmpRoot, "ok-next.png")).endsWith("ok-next.png"));
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
    rmSync(nonTmpDir, { recursive: true, force: true });
  }
});

test("Audit #2: macOS & Windows act-element enforce BOTH --expected-identifier AND --expected-name (Qt6 shared ID TOCTOU)", async () => {
  // 1. Static guard against regression back to `else if` / `string.IsNullOrEmpty(expId)` in Swift & C#
  const swiftSrc = readFileSync(swiftSrcPath, "utf-8");
  const csSrc = readFileSync(winCsSrcPath, "utf-8");
  assert.ok(
    !/\}\s*else\s+if\s+let\s+expName\s*=\s*expectedName/.test(swiftSrc),
    "Swift act-element must NOT skip expectedName via else-if when expectedIdentifier is present"
  );
  assert.ok(
    !csSrc.includes("&& string.IsNullOrEmpty(expId) && !string.Equals(actualName"),
    "C# act-element must NOT skip expName when expId is non-empty"
  );

  // 2. Live zero-mutation Darwin native binary test against a real AXUIElement with AXIdentifier
  if (process.platform === "darwin" && existsSync(macHelperBin)) {
    const appsRes = spawnSync(macHelperBin, ["list-apps"], { encoding: "utf-8", timeout: 5000 });
    if (appsRes.status === 0) {
      const apps = JSON.parse(appsRes.stdout.trim());
      const finder = apps.find((a) => a.bundle_id === "com.apple.finder") || apps[0];
      if (finder) {
        const inspectRes = spawnSync(
          macHelperBin,
          ["inspect", "--pid", String(finder.pid), "--max-depth", "8", "--max-nodes", "400"],
          { encoding: "utf-8", timeout: 8000 }
        );
        if (inspectRes.status === 0) {
          const inspected = JSON.parse(inspectRes.stdout.trim());
          const elemWithId = findElementWithIdentifier(inspected.elements || []);
          if (elemWithId) {
            // Pass matching --expected-identifier AND intentionally mismatched --expected-name, plus a non-existent action
            // so zero GUI actions can ever execute even if TOCTOU were bypassed!
            const actRes = spawnSync(
              macHelperBin,
              [
                "act-element",
                "--pid",
                String(finder.pid),
                "--path",
                JSON.stringify(elemWithId.ax_path),
                "--action",
                "__ZOV_NOOP_NEVER_EXECUTES__",
                "--expected-role",
                elemWithId.role,
                "--expected-identifier",
                elemWithId.identifier,
                "--expected-name",
                "__MISMATCHED_SIBLING_LABEL_999__",
              ],
              { encoding: "utf-8", timeout: 5000 }
            );
            assert.equal(actRes.status, 1);
            const actErr = JSON.parse(actRes.stdout.trim());
            assert.equal(
              actErr.code,
              "stale_handle",
              `Expected stale_handle from joint identifier+name TOCTOU check, got: ${actRes.stdout}`
            );
            assert.match(actErr.error, /label changed/i);
          }
        }
      }
    }
  }
});

test("Audit #3 & v1.4.0: SkyLightBridge checks SLEventPostToPid return codes and exposes skylight_available diagnostics", async () => {
  const swiftSrc = readFileSync(swiftSrcPath, "utf-8");
  assert.ok(!swiftSrc.includes("_ = post(pid, raw)"), "SkyLightBridge must never discard SLEventPostToPid return codes");
  assert.ok(swiftSrc.includes("verifyPostStatus(rc, pid: pid, actionSentBefore: actionSentBefore)"));

  if (process.platform === "darwin" && existsSync(macHelperBin)) {
    const permRes = spawnSync(macHelperBin, ["permissions"], { encoding: "utf-8", timeout: 5000 });
    assert.equal(permRes.status, 0);
    const permJson = JSON.parse(permRes.stdout.trim());
    assert.equal(permJson.skylight_available, true, "SkyLight private symbols must resolve on macOS");

    const server = new MCPServer(new MacOSAdapter());
    const capRes = await server.handleCallTool("get_capabilities", {});
    assert.equal(capRes.isError, undefined);
    const caps = JSON.parse(capRes.content[0].text);
    assert.equal(caps.background_session?.skylight_available, true);

    // Verify --resign-key boolean flag is accepted by sequential CLI parser
    const dryResign = spawnSync(
      macHelperBin,
      ["click-coord", "--x", "10", "--y", "20", "--resign-key", "--dry-run"],
      { encoding: "utf-8", timeout: 5000 }
    );
    assert.equal(dryResign.status, 0, dryResign.stdout);
  }

  // Verify MacOSAdapter surfaces SkyLight CGError failures with exact action_sent truthfulness
  const mac = new MacOSAdapter();
  mac.runHelper = async () => {
    throw new ComputerUseError("SkyLight SLEventPostToPid(pid=555) failed with CGError 1000", "operation_failed", false, true);
  };
  await assert.rejects(
    () => mac.click({ type: "coordinate", x: 100, y: 100 }),
    (err) => err.code === "operation_failed" && err.actionSent === true
  );
});

test("Audit #4, #11 & #14d: WindowsAdapter passes --pid on typeText/pressKey, checks scroll occlusion before moving cursor, rejects pid:0 launch, and warns on CopyFromScreen fallback", async () => {
  const win = new WindowsAdapter();
  const seen = [];
  win.runHelper = async (args) => {
    seen.push(args);
    if (args[0] === "list-apps") {
      return [{ pid: 9100, name: "notepad", bundle_id: "notepad.exe", active: true, windows_count: 1 }];
    }
    if (args[0] === "pointer-op" && args.includes("scroll")) {
      throw new ComputerUseError("Scroll target point is occluded by pid=8888", "foreground_required", false, false);
    }
    return { ok: true };
  };

  // 1. pressKey & typeText pass --pid when appRef resolves
  await win.pressKey("enter", [], { appRef: { pid: 9100 }, repeat: 2 });
  assert.deepEqual(seen[1], ["key", "--key", "enter", "--repeat", "2", "--pid", "9100"]);

  seen.length = 0;
  await win.typeText("abc", { appRef: { pid: 9100 } });
  assert.deepEqual(seen[1], ["type-unicode", "--text", "abc", "--pid", "9100"]);

  // 2. scroll on occluded point MUST NOT call pointer-op --op move before occlusion check fails!
  seen.length = 0;
  await assert.rejects(
    () =>
      win.scroll({
        target: { type: "coordinate", x: 300, y: 400 },
        appRef: { pid: 9100, window_id: 65536 },
        deltaY: 120,
      }),
    (err) => err.code === "foreground_required" && err.actionSent === false
  );
  assert.equal(
    seen.some((a) => a[0] === "pointer-op" && a.includes("move")),
    false,
    "WindowsAdapter.scroll must NOT warp physical cursor before WindowFromPoint occlusion check"
  );
  const scrollCall = seen.find((a) => a[0] === "pointer-op" && a.includes("scroll"));
  assert.deepEqual(scrollCall, [
    "pointer-op",
    "--op",
    "scroll",
    "--delta-y",
    "120",
    "--delta-x",
    "0",
    "--x",
    "300",
    "--y",
    "400",
    "--require-pid",
    "9100",
    "--window-id",
    "65536",
  ]);

  // 3. launchApp throws AppNotFoundError when helper returns pid: 0 and listApps stays empty
  const winLaunch = new WindowsAdapter();
  winLaunch.runHelper = async (args) => {
    if (args[0] === "launch-app") return { ok: true, pid: 0 };
    if (args[0] === "list-apps") return [];
    throw new Error("Unexpected: " + args.join(" "));
  };
  await assert.rejects(
    () => winLaunch.launchApp("nonexistent-uwp"),
    (err) => err instanceof AppNotFoundError && err.code === "app_not_found"
  );

  // 4. PrintWindow -> CopyFromScreen fallback surfaces capture_fallback & bounds_warning
  const samplePng = makeMinimalValidPng(64, 48);
  const winShot = new WindowsAdapter();
  winShot.runHelper = async (args) => {
    const outIdx = args.indexOf("--out");
    writeFileSync(args[outIdx + 1], samplePng);
    return {
      ok: true,
      width: 64,
      height: 48,
      scale_factor: 1,
      point_width: 64,
      point_height: 48,
      bounds: { x: 0, y: 0, width: 64, height: 48 },
      capture_fallback: "screen_copy",
      bounds_warning: "PrintWindow returned false; fell back to CopyFromScreen",
    };
  };
  const shot = await winShot.takeScreenshot({ window_id: 12345 });
  assert.equal(shot.capture_fallback, "screen_copy");
  assert.match(shot.bounds_warning, /CopyFromScreen/);
});

test("Audit #6, #7 & #15e: String chord modifiers on keyboard tools, target.role/name type checks, and fail-closed unknown platform", async () => {
  const keyCalls = [];
  const holdCalls = [];
  const server = new MCPServer({
    platform: "darwin",
    async pressKey(key, mods) {
      keyCalls.push({ key, mods });
      return { ok: true, action: "press_key", action_sent: true, receipt: "ok" };
    },
    async holdKey(key, durationMs, mods) {
      holdCalls.push({ key, durationMs, mods });
      return { ok: true, action: "hold_key", action_sent: true, receipt: "ok" };
    },
  });

  // 1. Chord string modifiers succeed on press_key, key, and hold_key
  for (const tool of ["press_key", "key"]) {
    const res = await server.handleCallTool(tool, { key: "g", modifiers: "cmd+shift" });
    assert.equal(res.isError, undefined, `${tool} must accept chord string modifiers`);
  }
  assert.deepEqual(keyCalls, [
    { key: "g", mods: ["cmd", "shift"] },
    { key: "g", mods: ["cmd", "shift"] },
  ]);

  const holdRes = await server.handleCallTool("hold_key", {
    key: "space",
    duration_ms: 100,
    modifiers: "alt+shift",
  });
  assert.equal(holdRes.isError, undefined);
  assert.deepEqual(holdCalls, [{ key: "space", durationMs: 100, mods: ["alt", "shift"] }]);

  // 2. Non-string target.role / target.name / whitespace handle / empty click_element.name return invalid_argument (never TypeError!)
  const badTargets = [
    ["click", { target: { type: "element", state_id: "s_t1", name: "OK", role: 12345 } }],
    ["click", { target: { type: "element", state_id: "s_t1", index: 0, name: 999 } }],
    ["click", { target: { type: "element", state_id: "s_t1", index: 0, role: "" } }],
    ["click", { target: { type: "element", state_id: "s_t1", handle: "   " } }],
    ["click_element", { app_ref: { pid: 10 }, name: "   " }],
    ["find_element", { app_ref: { pid: 10 }, name: "OK", role: "" }],
    ["perform_action", { target: { type: "element", state_id: "s_t1", index: 0 }, action: "  " }],
  ];

  for (const [tool, args] of badTargets) {
    const res = await server.handleCallTool(tool, args);
    assert.equal(res.isError, true, `${tool} ${JSON.stringify(args)} must fail closed`);
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.code, "invalid_argument", `Expected invalid_argument, got: ${res.content[0].text}`);
  }

  // 3. Unknown OS platform fails closed via LinuxAdapter instead of instantiating MacOSAdapter
  const freebsdAdapter = createPlatformAdapter("freebsd");
  assert.equal(freebsdAdapter.platform, "freebsd");
  await assert.rejects(() => freebsdAdapter.listApps(), UnsupportedPlatformError);
  const freebsdServer = new MCPServer(freebsdAdapter);
  const fbClick = await freebsdServer.handleCallTool("click", { target: { type: "coordinate", x: 1, y: 2 } });
  assert.equal(fbClick.isError, true);
  assert.equal(JSON.parse(fbClick.content[0].text).code, "unsupported_platform");
});

test("Audit #8, #13 & #14a: Multi-window diff scope isolation, click_element secondary-window return_state, statictext description preservation, and 0-window screenshot guard", async () => {
  // 1. Multi-window state mock (Window 1001 + Window 2002)
  let clickedCount = 0;
  const makeMultiWinState = (onlyWinId) => {
    const w1 = {
      index: 0,
      handle: "",
      window_id: 1001,
      role: "window",
      name: "Deck List",
      capabilities: [],
      actions: [],
      ax_path: [0],
      children: [
        {
          index: 0,
          handle: "",
          role: "button",
          name: "Btn1",
          capabilities: ["pressable"],
          actions: ["AXPress"],
          ax_path: [0, 0],
        },
      ],
    };
    const w2 = {
      index: 0,
      handle: "",
      window_id: 2002,
      role: "window",
      name: "Card Browser",
      capabilities: [],
      actions: [],
      ax_path: [1],
      children: [
        {
          index: 0,
          handle: "",
          role: "button",
          name: "Btn2",
          value: `clicks=${clickedCount}`,
          capabilities: ["pressable"],
          actions: ["AXPress"],
          ax_path: [1, 0],
        },
      ],
    };
    const roots = onlyWinId === 1001 ? [w1] : onlyWinId === 2002 ? [w2] : [w1, w2];
    const assigned = assignHandlesToTree(onlyWinId || 1001, roots);
    return {
      state_id: `s_mw_${Date.now()}_${Math.random()}`,
      app: { pid: 555, name: "MultiApp", active: false },
      active_window: {
        id: onlyWinId || 1001,
        pid: 555,
        title: onlyWinId === 2002 ? "Card Browser" : "Deck List",
        app_name: "MultiApp",
        bounds: { x: 0, y: 0, width: 500, height: 400 },
        is_minimized: false,
        is_focused: false,
      },
      tree: assigned,
      element_count: assigned.length,
      timestamp: Date.now(),
    };
  };

  const server = new MCPServer({
    platform: "darwin",
    async getAppState(appRef) {
      return makeMultiWinState(appRef?.window_id);
    },
    async click(target) {
      clickedCount++;
      return { ok: true, action: "click", action_sent: true, receipt: "Clicked", target };
    },
  });

  // Whole-app observation (`555:all`) followed by single-window diff (`555:1001`) MUST NOT collide or report false removals!
  await server.handleCallTool("get_app_state", { app_ref: { pid: 555 }, detail: "compact" });
  const firstWinDiffRes = await server.handleCallTool("get_app_state", {
    app_ref: { pid: 555, window_id: 1001 },
    detail: "diff",
  });
  const firstWinDiff = JSON.parse(firstWinDiffRes.content[0].text);
  assert.equal(firstWinDiff.diff_baseline_missing, true, "Single-window diff must not collide with whole-app baseline");
  assert.equal(firstWinDiff.removed_handles, undefined);

  // click_element on Btn2 (in Window 2002) without specifying window_id must refresh whole-app state so Btn2 is present in compact_state!
  const clickW2Res = await server.handleCallTool("click_element", {
    app_ref: { pid: 555 },
    name: "Btn2",
    return_state: "compact",
  });
  assert.equal(clickW2Res.isError, undefined);
  const clickW2Payload = JSON.parse(clickW2Res.content[0].text);
  const btn2After = clickW2Payload.compact_state.elements.find((e) => e.n === "Btn2");
  assert.ok(btn2After, "return_state='compact' after clicking secondary window element must include secondary window elements");
  assert.equal(btn2After.v, "clicks=1");

  // 2. Audit #13: CompactAppState preserves child statictext when it carries distinct description metadata
  const inboxTree = assignHandlesToTree(700, [
    {
      index: 0,
      handle: "",
      role: "button",
      name: "Inbox",
      capabilities: ["pressable"],
      actions: ["AXPress"],
      children: [
        {
          index: 0,
          handle: "",
          role: "statictext",
          name: "Inbox",
          description: "3 unread messages",
          capabilities: [],
          actions: [],
        },
      ],
    },
  ]);
  const baseInboxState = {
    state_id: "s_ib_1",
    app: { pid: 700, name: "Mail", active: false },
    tree: inboxTree,
    element_count: 2,
    timestamp: 1,
  };
  const compactInbox = reduceToCompactState(baseInboxState);
  assert.equal(
    compactInbox.elements.some((e) => e.d === "3 unread messages"),
    true,
    "Child statictext with distinct description must NOT be discarded during compact folding"
  );

  // Also verify computeStateDiff detects description changes
  const nextInboxTree = JSON.parse(JSON.stringify(inboxTree));
  nextInboxTree[0].children[0].description = "0 unread messages";
  const diffInbox = computeStateDiff(baseInboxState, {
    ...baseInboxState,
    state_id: "s_ib_2",
    tree: nextInboxTree,
  });
  assert.equal(diffInbox.modified_elements.length, 1);
  assert.equal(diffInbox.modified_elements[0].d, "0 unread messages");

  // 3. Audit #14a: 0-window getAppState(include_screenshot=true) sets window_not_found instead of capturing full desktop
  const macZeroWin = new MacOSAdapter();
  macZeroWin.runHelper = async (args) => {
    if (args[0] === "list-apps") return [{ pid: 404, name: "Finder", active: false }];
    if (args[0] === "inspect") {
      return { app: { pid: 404, name: "Finder", active: false, windows_count: 0 }, elements: [] };
    }
    throw new Error("MUST NOT invoke screenshot when app has 0 windows: " + args.join(" "));
  };
  const zeroWinState = await macZeroWin.getAppState({ pid: 404 }, { include_screenshot: true });
  assert.equal(zeroWinState.screenshot_base64, undefined);
  assert.equal(zeroWinState.screenshot_error_code, "window_not_found");
});

test("Audit #9 & #10: Stdio out-of-band stop_computer_control preemption, multi-codepoint emoji grapheme keys, and Swift key --dry-run validation", async () => {
  // 1. Multi-codepoint single-grapheme emojis ("❤️", "👨‍👩‍👧‍👦", "👍🏽") count as 1 grapheme cluster
  assert.equal(countGraphemeClusters("❤️"), 1);
  assert.equal(countGraphemeClusters("👨‍👩‍👧‍👦"), 1);
  assert.equal(countGraphemeClusters("👍🏽"), 1);
  assert.ok(countGraphemeClusters("ArrowUpward") > 1);

  const mac = new MacOSAdapter();
  const seenKeys = [];
  mac.runHelper = async (args) => {
    seenKeys.push(args);
    return { ok: true };
  };
  await mac.pressKey("❤️");
  await mac.pressKey("👨‍👩‍👧‍👦");
  assert.equal(seenKeys.length, 2);

  if (process.platform === "darwin" && existsSync(macHelperBin)) {
    for (const emoji of ["❤️", "👨‍👩‍👧‍👦"]) {
      const r = spawnSync(macHelperBin, ["key", "--key", emoji, "--dry-run", "1"], {
        encoding: "utf-8",
        timeout: 5000,
      });
      assert.equal(r.status, 0, `Emoji '${emoji}' must pass Swift key --dry-run: ${r.stdout}`);
    }
    const badDry = spawnSync(macHelperBin, ["key", "--key", "ArrowUpward", "--dry-run", "1"], {
      encoding: "utf-8",
      timeout: 5000,
    });
    assert.equal(badDry.status, 1, "Unrecognized multi-char key must fail even with --dry-run 1");
    assert.equal(JSON.parse(badDry.stdout.trim()).code, "invalid_argument");
  }

  // 2. Out-of-band stdio preemption: stop_computer_control preempts BOTH same-chunk pipelined wait AND warm mid-flight wait in < 500ms!
  const serverPath = join(repoRoot, "packages", "mcp-server", "dist", "bin", "server.js");
  const proc = spawn(process.execPath, [serverPath], { stdio: ["pipe", "pipe", "pipe"] });
  const timedResponses = new Map();
  const waiters = new Map();
  let buf = "";

  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const parsed = JSON.parse(line);
        timedResponses.set(parsed.id, { at: Date.now(), msg: parsed });
        const w = waiters.get(parsed.id);
        if (w) w();
      }
      nl = buf.indexOf("\n");
    }
  });

  const waitForId = (id) =>
    timedResponses.has(id)
      ? Promise.resolve()
      : new Promise((res) => {
          waiters.set(id, res);
        });

  // Warm up stdio loop via initialize so mid-flight preemption is genuinely tested
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }) + "\n");
  await waitForId(0);

  const tWarm = Date.now();
  proc.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wait", arguments: { ms: 3000 } } }) +
      "\n"
  );
  await new Promise((r) => setTimeout(r, 50));
  const stopSentAt = Date.now();
  proc.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "stop_computer_control", arguments: {} },
    }) + "\n"
  );

  await Promise.all([waitForId(1), waitForId(2)]);
  // Also verify post-kill-switch short wait remains allowed per R8/B7 contract
  proc.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wait", arguments: { ms: 10 } } }) +
      "\n"
  );
  await waitForId(3);
  proc.stdin.end();
  await new Promise((r) => proc.on("close", r));

  const stopLatency = timedResponses.get(2).at - stopSentAt;
  const waitElapsed = timedResponses.get(1).at - tWarm;
  assert.ok(
    stopLatency < 600,
    `stop_computer_control must preempt in-flight wait out-of-band (took ${stopLatency}ms vs 3000ms wait)`
  );
  assert.ok(waitElapsed < 1000, `Aborted mid-flight wait must resolve promptly (took ${waitElapsed}ms)`);
  assert.equal(timedResponses.get(3).msg.result.isError, undefined);

  // Also test cold-start / coalesced single-chunk pipelining (wait(3000) + stop_computer_control in one write)
  const procBatch = spawn(process.execPath, [serverPath], { stdio: ["pipe", "pipe", "pipe"] });
  const tBatch = Date.now();
  const batchIds = new Set();
  let batchBuf = "";
  await new Promise((resolveBatch) => {
    procBatch.stdout.on("data", (chunk) => {
      batchBuf += chunk.toString("utf8");
      let nl = batchBuf.indexOf("\n");
      while (nl >= 0) {
        const line = batchBuf.slice(0, nl).trim();
        batchBuf = batchBuf.slice(nl + 1);
        if (line) {
          const p = JSON.parse(line);
          batchIds.add(p.id);
          if (batchIds.has(11) && batchIds.has(12)) resolveBatch();
        }
        nl = batchBuf.indexOf("\n");
      }
    });
    procBatch.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "wait", arguments: { ms: 3000 } } }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "stop_computer_control", arguments: {} } }) +
        "\n"
    );
  });
  procBatch.stdin.end();
  await new Promise((r) => procBatch.on("close", r));
  assert.ok(Date.now() - tBatch < 1500, "Coalesced single-chunk wait + stop_computer_control must finish < 1.5s");
});

test("Audit #12, #15c & #15d: macOS .accessory window/PID resolution, window_id coordinate bounds check, username-free lint, and qoderwork/dsh installer", async () => {
  // 1. MacOSAdapter resolves .accessory apps in listWindows({ name }) and getAppState({ pid })
  const mac = new MacOSAdapter();
  const calls = [];
  mac.runHelper = async (args) => {
    calls.push(args);
    if (args[0] === "list-windows" && !args.includes("--pid")) {
      return []; // unfiltered list-windows excludes .accessory apps
    }
    if (args[0] === "list-apps" && !args.includes("--include-accessory")) {
      return [{ pid: 100, name: "Finder", bundle_id: "com.apple.finder", active: true }];
    }
    if (args[0] === "list-apps" && args.includes("--include-accessory")) {
      return [
        { pid: 100, name: "Finder", bundle_id: "com.apple.finder", active: true },
        { pid: 777, name: "聚焦", bundle_id: "com.apple.Spotlight", aliases: ["聚焦", "Spotlight"], active: false },
      ];
    }
    if (args[0] === "resolve-app") {
      return { pid: 777, name: "聚焦", bundle_id: "com.apple.Spotlight", aliases: ["聚焦", "Spotlight"], active: false };
    }
    if (args[0] === "list-windows" && args.includes("777")) {
      return [
        {
          id: 8801,
          pid: 777,
          title: "Spotlight",
          app_name: "聚焦",
          bundle_id: "com.apple.Spotlight",
          bounds: { x: 400, y: 200, width: 680, height: 430 },
          is_minimized: false,
          is_focused: false,
        },
      ];
    }
    if (args[0] === "inspect") {
      return { app: { pid: 777, name: "聚焦", bundle_id: "com.apple.Spotlight", active: false }, elements: [] };
    }
    throw new Error("Unexpected call: " + args.join(" "));
  };

  const spotWins = await mac.listWindows({ name: "Spotlight" });
  assert.equal(spotWins.length, 1);
  assert.equal(spotWins[0].id, 8801);
  const spotStateByPid = await mac.getAppState({ pid: 777 });
  assert.equal(spotStateByPid.app.pid, 777);

  // 2. On Darwin: out-of-bounds coordinate click even with a valid --window-id must fail closed with window_not_found
  if (process.platform === "darwin" && existsSync(macHelperBin)) {
    const winsRes = spawnSync(macHelperBin, ["list-windows"], { encoding: "utf-8", timeout: 5000 });
    if (winsRes.status === 0) {
      const wins = JSON.parse(winsRes.stdout.trim());
      if (wins.length > 0) {
        const w = wins[0];
        const oobRes = spawnSync(
          macHelperBin,
          [
            "click-coord",
            "--x",
            "99999",
            "--y",
            "99999",
            "--require-pid",
            String(w.pid),
            "--window-id",
            String(w.id),
          ],
          { encoding: "utf-8", timeout: 5000 }
        );
        assert.equal(oobRes.status, 1, "Out-of-bounds click on valid window_id must fail closed");
        assert.equal(JSON.parse(oobRes.stdout.trim()).code, "window_not_found");
      }
    }
  }

  // 3. scripts/lint.mjs embeds zero personal usernames
  const lintText = readFileSync(join(repoRoot, "scripts", "lint.mjs"), "utf-8");
  assert.ok(!/timexing/i.test(lintText), "scripts/lint.mjs must not embed personal author username");

  // 4. scripts/install.mjs supports skills-only clients (`qoderwork`, `dsh`) including live --entry probe & clean uninstall
  const fakeHome = mkdtempSync(join(tmpdir(), "zov-cua-dsh-qoderwork-"));
  try {
    mkdirSync(join(fakeHome, ".qoderwork"), { recursive: true });
    mkdirSync(join(fakeHome, ".dsh"), { recursive: true });

    const installOut = execFileSync(
      process.execPath,
      [join(repoRoot, "scripts", "install.mjs"), "--home", fakeHome, "--client", "dsh"],
      { cwd: repoRoot, encoding: "utf-8" }
    );
    assert.match(installOut, /"status":\s*"PASS"/, "Skills-only --client dsh must still run live rpc_probe.py via --entry");
    assert.equal(existsSync(join(fakeHome, ".dsh", "skills", "zov-computer-use", "SKILL.md")), true);
    assert.equal(existsSync(join(fakeHome, ".dsh", "skills", "computer-use-orchestrator", "SKILL.md")), true);

    execFileSync(
      process.execPath,
      [join(repoRoot, "scripts", "install.mjs"), "--home", fakeHome, "--client", "auto", "--skip-probe"],
      { cwd: repoRoot, encoding: "utf-8" }
    );
    assert.equal(existsSync(join(fakeHome, ".qoderwork", "skills", "zov-computer-use", "SKILL.md")), true);

    execFileSync(
      process.execPath,
      [join(repoRoot, "scripts", "install.mjs"), "--home", fakeHome, "--client", "auto", "--uninstall"],
      { cwd: repoRoot, encoding: "utf-8" }
    );
    assert.equal(existsSync(join(fakeHome, ".dsh", "skills", "zov-computer-use")), false);
    assert.equal(existsSync(join(fakeHome, ".qoderwork", "skills", "zov-computer-use")), false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
