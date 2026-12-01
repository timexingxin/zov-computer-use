import ApplicationServices
import Cocoa
import CoreGraphics
import Darwin
import Foundation
import ImageIO

// Weak runtime lookup for _AXUIElementGetWindow so future macOS changes never cause a dyld launch failure.
typealias AXGetWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
let axGetWindowSymbol: AXGetWindowFn? = {
    let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
    guard let sym = dlsym(rtldDefault, "_AXUIElementGetWindow") else { return nil }
    return unsafeBitCast(sym, to: AXGetWindowFn.self)
}()

func getAXWindowID(_ element: AXUIElement) -> Int? {
    guard let fn = axGetWindowSymbol else { return nil }
    var wid: CGWindowID = 0
    if fn(element, &wid) == .success, wid != 0 {
        return Int(wid)
    }
    return nil
}

// SkyLight per-window background event bridge (zero cursor warp, zero window raise, occlusion-safe)
struct ZovPSN {
    var high: UInt32 = 0
    var low: UInt32 = 0
}

var gReceivedTerminateSignal: sig_atomic_t = 0
private let handleTerminateSignal: @convention(c) (Int32) -> Void = { _ in
    gReceivedTerminateSignal = 1
}

func installTerminationSignalHandlers() {
    signal(SIGTERM, handleTerminateSignal)
    signal(SIGINT, handleTerminateSignal)
    signal(SIGHUP, handleTerminateSignal)
}

enum SkyLightBridge {
    typealias SLEventPostToPidFn = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Int32
    typealias SLEventSetIntFieldFn = @convention(c) (UnsafeMutableRawPointer, UInt32, Int64) -> Void
    typealias CGEventSetWindowLocFn = @convention(c) (UnsafeMutableRawPointer, CGPoint) -> Void
    typealias SLPSPostEventRecordToFn = @convention(c) (UnsafeMutableRawPointer, UnsafeMutablePointer<UInt8>) -> Int32
    typealias GetProcessForPIDFn = @convention(c) (pid_t, UnsafeMutableRawPointer) -> OSStatus

    private static let skyHandle: UnsafeMutableRawPointer? = dlopen(
        "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",
        RTLD_LAZY | RTLD_GLOBAL
    )
    private static let appSvcHandle: UnsafeMutableRawPointer? = dlopen(
        "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
        RTLD_LAZY | RTLD_GLOBAL
    )

    static let postToPid: SLEventPostToPidFn? = {
        guard let h = skyHandle, let s = dlsym(h, "SLEventPostToPid") else { return nil }
        return unsafeBitCast(s, to: SLEventPostToPidFn.self)
    }()

    static let setIntField: SLEventSetIntFieldFn? = {
        guard let h = skyHandle, let s = dlsym(h, "SLEventSetIntegerValueField") else { return nil }
        return unsafeBitCast(s, to: SLEventSetIntFieldFn.self)
    }()

    static let setWindowLocation: CGEventSetWindowLocFn? = {
        let h = skyHandle ?? appSvcHandle
        guard let handle = h,
              let s = dlsym(handle, "CGEventSetWindowLocation") ?? appSvcHandle.flatMap({ dlsym($0, "CGEventSetWindowLocation") })
        else {
            return nil
        }
        return unsafeBitCast(s, to: CGEventSetWindowLocFn.self)
    }()

    static let postFocusRecordFn: SLPSPostEventRecordToFn? = {
        guard let h = skyHandle, let s = dlsym(h, "SLPSPostEventRecordTo") else { return nil }
        return unsafeBitCast(s, to: SLPSPostEventRecordToFn.self)
    }()

    static let getProcessForPidFn: GetProcessForPIDFn? = {
        guard let h = appSvcHandle, let s = dlsym(h, "GetProcessForPID") else { return nil }
        return unsafeBitCast(s, to: GetProcessForPIDFn.self)
    }()

    private(set) static var lastFocusRecordStatus: Int32 = 0

    static var isAvailable: Bool {
        return postToPid != nil && setIntField != nil && setWindowLocation != nil
    }

    static var isFocusRecordAvailable: Bool {
        return postFocusRecordFn != nil && getProcessForPidFn != nil
    }

    static func hasOpenPopupLayer(pid: pid_t) -> Bool {
        let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        guard let info = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
            return false
        }
        for item in info {
            guard let ownerPid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, ownerPid == pid else {
                continue
            }
            let layer = (item[kCGWindowLayer as String] as? Int) ?? 0
            let alpha = (item[kCGWindowAlpha as String] as? Double) ?? 1.0
            if layer > 0 && alpha > 0.01 {
                return true
            }
        }
        return false
    }

    static func sendPairedClickPrimer(pid: pid_t, windowId: UInt32) {
        guard let post = postToPid, let setInt = setIntField, let setWinLoc = setWindowLocation else { return }
        for (nsType, evNum) in [(NSEvent.EventType.leftMouseDown, 1), (NSEvent.EventType.leftMouseUp, 2)] {
            guard let nsEv = NSEvent.mouseEvent(
                with: nsType,
                location: NSPoint(x: -1.0, y: -1.0),
                modifierFlags: [],
                timestamp: 0,
                windowNumber: Int(windowId),
                context: nil,
                eventNumber: evNum,
                clickCount: 1,
                pressure: 1.0
            ), let cg = nsEv.cgEvent?.copy() else {
                continue
            }
            cg.location = CGPoint(x: -1.0, y: -1.0)
            let raw = Unmanaged.passUnretained(cg).toOpaque()
            setInt(raw, 3, 0)
            setInt(raw, 7, 3)
            setInt(raw, 40, Int64(pid))
            setInt(raw, 51, Int64(windowId))
            setInt(raw, 91, Int64(windowId))
            setInt(raw, 92, Int64(windowId))
            setWinLoc(raw, CGPoint(x: -1.0, y: -1.0))
            let rc = post(pid, raw)
            verifyPostStatus(rc, pid: pid, actionSentBefore: false)
        }
    }

    @discardableResult
    static func sendFocusRecord(psn: inout ZovPSN, windowId: UInt32, activate: Bool) -> Int32 {
        guard let postRec = postFocusRecordFn else { return 0 }
        var rec = [UInt8](repeating: 0, count: 0xf8)
        rec[0x04] = 0xf8
        rec[0x08] = 0x0d
        rec[0x3c] = UInt8(windowId & 0xff)
        rec[0x3d] = UInt8((windowId >> 8) & 0xff)
        rec[0x3e] = UInt8((windowId >> 16) & 0xff)
        rec[0x3f] = UInt8((windowId >> 24) & 0xff)
        rec[0x8a] = activate ? 0x01 : 0x02
        return withUnsafeMutablePointer(to: &psn) { psnPtr in
            rec.withUnsafeMutableBufferPointer { buf in
                postRec(UnsafeMutableRawPointer(psnPtr), buf.baseAddress!)
            }
        }
    }

    private static func verifyPostStatus(_ rc: Int32, pid: pid_t, actionSentBefore: Bool) {
        if rc != 0 {
            failJSON(
                "SkyLight SLEventPostToPid(pid=\(pid)) failed with CGError \(rc)",
                code: "operation_failed",
                extra: [
                    "cg_error": Int(rc),
                    "focus_rc": Int(lastFocusRecordStatus),
                    "action_sent": actionSentBefore,
                ]
            )
        }
    }

    /// Establishes synthetic per-window key status for background apps without:
    /// 1) holding leftMouseDown(-1,-1) across body(),
    /// 2) sending default 0x02 resign-key after body() unless explicitly requested via resignAfter (preserving context menus & popups), or
    /// 3) mutating focus state if the target PID is already frontmost.
    static func withBackgroundWindowSession<T>(
        pid: pid_t,
        windowId: UInt32,
        winBounds _: CGRect,
        primeForLeftClick: Bool = false,
        resignAfter: Bool = false,
        body: () -> T
    ) -> T {
        let isFrontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        var psn = ZovPSN()
        var hasPsn = false
        lastFocusRecordStatus = 0
        if !isFrontmost, let getPsn = getProcessForPidFn {
            let status = withUnsafeMutablePointer(to: &psn) { ptr in
                getPsn(pid, UnsafeMutableRawPointer(ptr))
            }
            hasPsn = (status == 0)
        }

        if hasPsn {
            lastFocusRecordStatus = sendFocusRecord(psn: &psn, windowId: windowId, activate: true)
            if primeForLeftClick && !hasOpenPopupLayer(pid: pid) {
                sendPairedClickPrimer(pid: pid, windowId: windowId)
            }
            usleep(12_000)
        }
        defer {
            if hasPsn && resignAfter {
                usleep(8_000)
                _ = sendFocusRecord(psn: &psn, windowId: windowId, activate: false)
            }
        }
        return body()
    }

    static func postMouseToWindow(
        event: CGEvent,
        pid: pid_t,
        windowId: UInt32,
        winBounds: CGRect,
        screenPt: CGPoint,
        clickCount: Int64,
        eventNum: Int64,
        buttonNum: Int64,
        actionSentBefore: Bool = false
    ) {
        guard let post = postToPid, let setInt = setIntField, let setWinLoc = setWindowLocation else {
            event.postToPid(pid)
            return
        }
        event.location = screenPt
        let raw = Unmanaged.passUnretained(event).toOpaque()
        setInt(raw, 0, eventNum)
        setInt(raw, 1, clickCount)
        setInt(raw, 3, buttonNum)
        setInt(raw, 7, 3)
        setInt(raw, 40, Int64(pid))
        setInt(raw, 51, Int64(windowId))
        setInt(raw, 91, Int64(windowId))
        setInt(raw, 92, Int64(windowId))
        let relPt = CGPoint(x: screenPt.x - winBounds.origin.x, y: screenPt.y - winBounds.origin.y)
        setWinLoc(raw, relPt)
        let rc = post(pid, raw)
        verifyPostStatus(rc, pid: pid, actionSentBefore: actionSentBefore)
    }

    static func postScrollToWindow(
        event: CGEvent,
        pid: pid_t,
        windowId: UInt32,
        winBounds: CGRect,
        screenPt: CGPoint,
        actionSentBefore: Bool = false
    ) {
        guard let post = postToPid, let setInt = setIntField, let setWinLoc = setWindowLocation else {
            event.postToPid(pid)
            return
        }
        event.location = screenPt
        let raw = Unmanaged.passUnretained(event).toOpaque()
        setInt(raw, 40, Int64(pid))
        setInt(raw, 51, Int64(windowId))
        setInt(raw, 91, Int64(windowId))
        setInt(raw, 92, Int64(windowId))
        let relPt = CGPoint(x: screenPt.x - winBounds.origin.x, y: screenPt.y - winBounds.origin.y)
        setWinLoc(raw, relPt)
        let rc = post(pid, raw)
        verifyPostStatus(rc, pid: pid, actionSentBefore: actionSentBefore)
    }

    static func postKeyToWindow(
        event: CGEvent,
        pid: pid_t,
        windowId: UInt32,
        actionSentBefore: Bool = false
    ) {
        guard let post = postToPid, let setInt = setIntField else {
            event.postToPid(pid)
            return
        }
        let raw = Unmanaged.passUnretained(event).toOpaque()
        setInt(raw, 40, Int64(pid))
        setInt(raw, 51, Int64(windowId))
        setInt(raw, 91, Int64(windowId))
        setInt(raw, 92, Int64(windowId))
        let rc = post(pid, raw)
        verifyPostStatus(rc, pid: pid, actionSentBefore: actionSentBefore)
    }
}

struct RectOut: Codable {
    let x: Int
    let y: Int
    let width: Int
    let height: Int
}

struct AppOut: Codable {
    let pid: Int32
    let name: String
    let bundle_id: String?
    let bundle_name: String?
    let executable_name: String?
    let aliases: [String]?
    let active: Bool
    let windows_count: Int?
}

struct WindowOut: Codable {
    let id: Int
    let pid: Int32
    let title: String
    let app_name: String
    let bundle_id: String?
    let bundle_name: String?
    let bounds: RectOut
    let is_minimized: Bool
    let is_focused: Bool
}

struct ElementOut: Codable {
    let window_id: Int?
    let role: String
    let subrole: String?
    let identifier: String?
    let name: String
    let description: String?
    let value: String?
    let bounds: RectOut?
    let enabled: Bool
    let focused: Bool
    let capabilities: [String]
    let actions: [String]
    let ax_path: [Int]
    let children: [ElementOut]?
}

struct InspectOut: Codable {
    let app: AppOut
    let active_window: WindowOut?
    let elements: [ElementOut]
}

func failJSON(_ message: String, code: String = "operation_failed", extra: [String: Any] = [:]) -> Never {
    var payload: [String: Any] = [
        "ok": false,
        "error": message,
        "code": code,
    ]
    for (k, v) in extra { payload[k] = v }
    if let data = try? JSONSerialization.data(withJSONObject: payload),
       let str = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write((str + "\n").data(using: .utf8)!)
    }
    exit(1)
}

func emitJSON<T: Encodable>(_ value: T) -> Never {
    let encoder = JSONEncoder()
    guard let data = try? encoder.encode(value), let str = String(data: data, encoding: .utf8) else {
        failJSON("Failed to serialize JSON response", code: "operation_failed")
    }
    FileHandle.standardOutput.write((str + "\n").data(using: .utf8)!)
    exit(0)
}

func emitDict(_ dict: [String: Any]) -> Never {
    guard JSONSerialization.isValidJSONObject(dict),
          let data = try? JSONSerialization.data(withJSONObject: dict)
    else {
        failJSON("Failed to serialize JSON dictionary", code: "operation_failed")
    }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
    exit(0)
}

func isTargetProcessAlive(_ pid: pid_t) -> Bool {
    if pid <= 0 { return false }
    if kill(pid, 0) != 0 && errno != EPERM {
        return false
    }
    if let rApp = NSRunningApplication(processIdentifier: pid), rApp.isTerminated {
        return false
    }
    return true
}

func ensureTargetAlive(_ pid: pid_t?, actionSent: Bool = false) {
    guard let p = pid else { return }
    if !isTargetProcessAlive(p) {
        failJSON(
            "Target application process (pid=\(p)) exited before or during input dispatch",
            code: "app_not_found",
            extra: ["action_sent": actionSent, "process_exited": true]
        )
    }
}

func strAttr(_ el: AXUIElement, _ attr: String) -> String? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success, let val = ref else {
        return nil
    }
    if let s = val as? String { return s }
    if let n = val as? NSNumber { return n.stringValue }
    return nil
}

func boolAttr(_ el: AXUIElement, _ attr: String, default defVal: Bool) -> Bool {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success, let val = ref else {
        return defVal
    }
    if let b = val as? Bool { return b }
    if let n = val as? NSNumber { return n.boolValue }
    return defVal
}

func doubleAttr(_ el: AXUIElement, _ attr: String) -> Double? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success, let val = ref else {
        return nil
    }
    if let n = val as? NSNumber { return n.doubleValue }
    if let s = val as? String, let d = Double(s) { return d }
    return nil
}

func boundsAttr(_ el: AXUIElement) -> RectOut? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let pVal = posRef, let sVal = sizeRef,
          CFGetTypeID(pVal) == AXValueGetTypeID(),
          CFGetTypeID(sVal) == AXValueGetTypeID()
    else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    AXValueGetValue(pVal as! AXValue, .cgPoint, &pt)
    AXValueGetValue(sVal as! AXValue, .cgSize, &sz)
    if !pt.x.isFinite || !pt.y.isFinite || !sz.width.isFinite || !sz.height.isFinite {
        return nil
    }
    if abs(pt.x) > 200_000 || abs(pt.y) > 200_000 || abs(sz.width) > 200_000 || abs(sz.height) > 200_000 {
        return nil
    }
    return RectOut(
        x: Int(pt.x.rounded()),
        y: Int(pt.y.rounded()),
        width: Int(sz.width.rounded()),
        height: Int(sz.height.rounded())
    )
}

func actionNames(_ el: AXUIElement) -> [String] {
    var arr: CFArray?
    if AXUIElementCopyActionNames(el, &arr) == .success, let list = arr as? [String] {
        return list
    }
    return []
}

let passwordKeywordRegex = try! NSRegularExpression(
    pattern: "(\\b(password|passcode|passwd|pin\\s*code)\\b|密码|口令)",
    options: [.caseInsensitive]
)

func isPasswordField(role: String, subrole: String?, name: String, desc: String, identifier: String?) -> Bool {
    if role == "securetextfield" || subrole == "securetextfield" {
        return true
    }
    if ["textfield", "textarea", "combobox", "searchfield"].contains(role) {
        let combined = "\(name) \(desc) \(identifier ?? "")"
        let range = NSRange(combined.startIndex..<combined.endIndex, in: combined)
        if passwordKeywordRegex.firstMatch(in: combined, options: [], range: range) != nil {
            return true
        }
    }
    return false
}

func synthesizeElementName(el: AXUIElement, role: String, subrole: String?, precomputedChildTexts: [String]? = nil) -> String {
    let title = (strAttr(el, kAXTitleAttribute as String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !title.isEmpty { return title }

    let val = strAttr(el, kAXValueAttribute as String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if (role == "statictext" || role == "heading"), !val.isEmpty {
        return val
    }

    if ["button", "link", "menuitem", "tab", "checkbox", "radiobutton"].contains(role) {
        let childTexts: [String]
        if let pre = precomputedChildTexts {
            childTexts = pre
        } else {
            var collected: [String] = []
            var chRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
               let chList = chRef as? [AXUIElement] {
                for c in chList {
                    let cRole = (strAttr(c, kAXRoleAttribute as String) ?? "").replacingOccurrences(of: "^AX", with: "", options: .regularExpression).lowercased()
                    if cRole == "statictext" {
                        let ct = (strAttr(c, kAXTitleAttribute as String) ?? strAttr(c, kAXValueAttribute as String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        if !ct.isEmpty { collected.append(ct) }
                    }
                }
            }
            childTexts = collected
        }
        let joined = childTexts.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        if !joined.isEmpty { return joined }

        let desc = (strAttr(el, kAXDescriptionAttribute as String) ?? strAttr(el, kAXHelpAttribute as String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !desc.isEmpty { return desc }

        if subrole == "closebutton" { return "Close" }
        if subrole == "minimizebutton" { return "Minimize" }
        if subrole == "fullscreenbutton" || subrole == "zoombutton" { return "Zoom" }
    }
    return ""
}

func buildAppOut(_ app: NSRunningApplication, windowsCount: Int? = nil) -> AppOut {
    let bundleName = app.bundleURL?.deletingPathExtension().lastPathComponent
    let execName = app.executableURL?.lastPathComponent
    let locName = app.localizedName
    let primaryName = locName ?? bundleName ?? execName ?? "Unknown"

    var rawInfoNames: [String] = []
    if let bUrl = app.bundleURL, let info = Bundle(url: bUrl)?.infoDictionary {
        if let cfbName = info["CFBundleName"] as? String, !cfbName.isEmpty {
            rawInfoNames.append(cfbName)
        }
        if let cfbDisp = info["CFBundleDisplayName"] as? String, !cfbDisp.isEmpty {
            rawInfoNames.append(cfbDisp)
        }
    }

    var aliasList: [String] = []
    for candidate in [locName, bundleName, execName] + rawInfoNames.map({ Optional($0) }) {
        guard let c = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !c.isEmpty else { continue }
        if !aliasList.contains(where: { $0.caseInsensitiveCompare(c) == .orderedSame }) {
            aliasList.append(c)
        }
    }

    return AppOut(
        pid: app.processIdentifier,
        name: primaryName,
        bundle_id: app.bundleIdentifier,
        bundle_name: bundleName,
        executable_name: execName,
        aliases: aliasList.isEmpty ? nil : aliasList,
        active: app.isActive,
        windows_count: windowsCount
    )
}

func listRegularApps(includeAccessory: Bool = false) -> [AppOut] {
    var out: [AppOut] = []
    for app in NSWorkspace.shared.runningApplications {
        guard !app.isTerminated, app.processIdentifier > 0 else { continue }
        if includeAccessory {
            guard app.activationPolicy == .regular || app.activationPolicy == .accessory else { continue }
        } else {
            guard app.activationPolicy == .regular else { continue }
        }
        out.append(buildAppOut(app))
    }
    return out
}

func listCGWindows(filterPid: Int32? = nil) -> [WindowOut] {
    let runningApps = NSWorkspace.shared.runningApplications
    let frontmostPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
    var bundleByPid: [Int32: String] = [:]
    var bundleNameByPid: [Int32: String] = [:]
    var policyByPid: [Int32: NSApplication.ActivationPolicy] = [:]
    for app in runningApps where app.processIdentifier > 0 {
        let p = app.processIdentifier
        policyByPid[p] = app.activationPolicy
        if let bid = app.bundleIdentifier { bundleByPid[p] = bid }
        if let bName = app.bundleURL?.deletingPathExtension().lastPathComponent {
            bundleNameByPid[p] = bName
        }
    }

    let mainDisp = CGMainDisplayID()
    let mainW = CGDisplayPixelsWide(mainDisp)
    let mainH = CGDisplayPixelsHigh(mainDisp)

    let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let info = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    var out: [WindowOut] = []
    var markedFocusedWindow = false

    for item in info {
        let layer = (item[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        let alpha = (item[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
        if alpha <= 0.01 { continue }
        guard let pidNum = item[kCGWindowOwnerPID as String] as? NSNumber else { continue }
        let pid = pidNum.int32Value

        let policy = policyByPid[pid]
        if filterPid == nil {
            // Exclude .accessory / .prohibited overlay daemons (e.g. Cua Driver, HUD helpers) from desktop window lists
            if policy != .regular {
                continue
            }
        } else if pid != filterPid {
            continue
        }

        let wid = (item[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
        let owner = (item[kCGWindowOwnerName as String] as? String) ?? ""
        let title = (item[kCGWindowName as String] as? String) ?? ""
        var rect = RectOut(x: 0, y: 0, width: 0, height: 0)
        if let b = item[kCGWindowBounds as String] as? [String: Any] {
            let x = (b["X"] as? NSNumber)?.doubleValue ?? 0
            let y = (b["Y"] as? NSNumber)?.doubleValue ?? 0
            let w = (b["Width"] as? NSNumber)?.doubleValue ?? 0
            let h = (b["Height"] as? NSNumber)?.doubleValue ?? 0
            if x.isFinite && y.isFinite && w.isFinite && h.isFinite {
                rect = RectOut(x: Int(x.rounded()), y: Int(y.rounded()), width: Int(w.rounded()), height: Int(h.rounded()))
            }
        }
        if rect.width <= 10 || rect.height <= 10 { continue }

        // Filter full-screen untitled accessory overlays even when queried by PID
        if policy == .accessory && title.isEmpty && rect.width >= mainW && rect.height >= mainH {
            continue
        }

        let isFocused: Bool
        if let fg = frontmostPid {
            if pid == fg && !markedFocusedWindow {
                isFocused = true
                markedFocusedWindow = true
            } else {
                isFocused = false
            }
        } else if !markedFocusedWindow {
            isFocused = true
            markedFocusedWindow = true
        } else {
            isFocused = false
        }

        out.append(WindowOut(
            id: wid,
            pid: pid,
            title: title,
            app_name: owner,
            bundle_id: bundleByPid[pid],
            bundle_name: bundleNameByPid[pid],
            bounds: rect,
            is_minimized: false,
            is_focused: isFocused
        ))
    }
    return out
}

func treeHasInteractiveDescendant(_ nodes: [ElementOut]) -> Bool {
    for n in nodes {
        if !n.capabilities.isEmpty && n.role != "window" {
            return true
        }
        if let ch = n.children, treeHasInteractiveDescendant(ch) {
            return true
        }
    }
    return false
}

func appLikelyUsesWebOrQtRuntime(_ appInfo: AppOut) -> Bool {
    let bid = (appInfo.bundle_id ?? "").lowercased()
    if bid.hasPrefix("com.apple.") && bid != "com.apple.safari" {
        return false
    }
    if let rApp = NSRunningApplication(processIdentifier: appInfo.pid),
       let bUrl = rApp.bundleURL {
        let fwPath = bUrl.appendingPathComponent("Contents/Frameworks").path
        if let items = try? FileManager.default.contentsOfDirectory(atPath: fwPath) {
            for item in items {
                let lower = item.lowercased()
                if lower.contains("electron") || lower.contains("qtwebengine") || lower.contains("qtcore") || lower.contains("chromium") || lower.contains("cef") {
                    return true
                }
            }
        }
    }
    return false
}

func inspectApp(pid: Int32, windowId: Int?, maxDepth: Int, maxNodes: Int) -> InspectOut {
    let regularApps = listRegularApps()
    let appInfo: AppOut
    if let found = regularApps.first(where: { $0.pid == pid }) {
        appInfo = found
    } else if let rApp = NSRunningApplication(processIdentifier: pid), !rApp.isTerminated, rApp.activationPolicy == .accessory {
        appInfo = buildAppOut(rApp)
    } else {
        failJSON("Application not found for pid \(pid)", code: "app_not_found")
    }

    let deadline = CFAbsoluteTimeGetCurrent() + 8.0
    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(axApp, 1.2)

    if !boolAttr(axApp, "AXManualAccessibility", default: false) {
        _ = AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }

    let alreadyEnhanced = boolAttr(axApp, "AXEnhancedUserInterface", default: false)
    if !alreadyEnhanced && appLikelyUsesWebOrQtRuntime(appInfo) {
        _ = AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    }

    func fetchAXWindows() -> [AXUIElement] {
        var winsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
           let wList = winsRef as? [AXUIElement] {
            return wList
        }
        return []
    }

    var axWindows = fetchAXWindows()
    let cgWins = listCGWindows(filterPid: pid)

    func walkWindows(_ windows: [AXUIElement]) -> (roots: [ElementOut], matchedTargetWindow: Bool) {
        var visitedCount = 0

        func walk(_ el: AXUIElement, depth: Int, path: [Int], rootWid: Int?) -> ElementOut? {
            if depth > maxDepth || visitedCount >= maxNodes || CFAbsoluteTimeGetCurrent() > deadline {
                return nil
            }
            visitedCount += 1

            let rawRole = strAttr(el, kAXRoleAttribute as String) ?? "AXUnknown"
            let role = rawRole.replacingOccurrences(of: "^AX", with: "", options: .regularExpression).lowercased()
            let rawSubrole = strAttr(el, kAXSubroleAttribute as String)
            let subrole = rawSubrole?.replacingOccurrences(of: "^AX", with: "", options: .regularExpression).lowercased()
            let identifier = strAttr(el, kAXIdentifierAttribute as String) ?? strAttr(el, "AXDOMIdentifier")
            let desc = strAttr(el, kAXDescriptionAttribute as String) ?? strAttr(el, kAXHelpAttribute as String) ?? ""
            let rawVal = strAttr(el, kAXValueAttribute as String)

            let bounds = boundsAttr(el)
            let enabled = boolAttr(el, kAXEnabledAttribute as String, default: true)
            let focused = boolAttr(el, kAXFocusedAttribute as String, default: false)
            let acts = actionNames(el)

            var childrenOut: [ElementOut] = []
            if depth < maxDepth && visitedCount < maxNodes && CFAbsoluteTimeGetCurrent() <= deadline {
                var chRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
                   let chList = chRef as? [AXUIElement] {
                    for (idx, child) in chList.enumerated() {
                        if visitedCount >= maxNodes || CFAbsoluteTimeGetCurrent() > deadline { break }
                        if let cNode = walk(child, depth: depth + 1, path: path + [idx], rootWid: nil) {
                            childrenOut.append(cNode)
                        }
                    }
                }
            }

            let childStaticTexts = childrenOut.filter { $0.role == "statictext" && !$0.name.isEmpty }.map { $0.name }
            let name = synthesizeElementName(el: el, role: role, subrole: subrole, precomputedChildTexts: childStaticTexts)
            let isSecure = isPasswordField(role: role, subrole: subrole, name: name, desc: desc, identifier: identifier)
            let val = isSecure ? ((rawVal?.isEmpty == false) ? "[REDACTED_PASSWORD]" : rawVal) : rawVal

            var caps: [String] = []
            let hasNativePress = acts.contains("AXPress") || acts.contains("press")
            let hasValidBounds = (bounds?.width ?? 0) > 0 && (bounds?.height ?? 0) > 0
            let isClickableRole = ["button", "link", "menuitem", "popupbutton", "checkbox", "radiobutton", "tab"].contains(role)

            if hasNativePress {
                caps.append("pressable")
            } else if enabled && hasValidBounds && isClickableRole {
                caps.append("clickable")
            }
            if acts.contains("AXConfirm") {
                caps.append("confirmable")
            }
            if acts.contains("AXShowMenu") {
                caps.append("has_menu")
            }
            if ["textfield", "textarea", "combobox", "searchfield", "securetextfield"].contains(role) {
                caps.append("editable")
            }
            if ["checkbox", "radiobutton", "switch"].contains(role) {
                caps.append("checkable")
            }
            if role == "scrollarea" {
                caps.append("scrollable")
            }

            let cleanDesc = desc.trimmingCharacters(in: .whitespacesAndNewlines)
            return ElementOut(
                window_id: rootWid,
                role: role,
                subrole: (subrole?.isEmpty == false) ? subrole : nil,
                identifier: (identifier?.isEmpty == false) ? identifier : nil,
                name: name,
                description: (!cleanDesc.isEmpty && cleanDesc != name) ? cleanDesc : nil,
                value: val,
                bounds: bounds,
                enabled: enabled,
                focused: focused,
                capabilities: caps,
                actions: acts,
                ax_path: path,
                children: childrenOut.isEmpty ? nil : childrenOut
            )
        }

        var roots: [ElementOut] = []
        var matched = false
        for (wIdx, w) in windows.enumerated() {
            let cgWid = getAXWindowID(w)
            if let targetWid = windowId {
                guard cgWid == targetWid else {
                    continue
                }
                matched = true
            }
            if let node = walk(w, depth: 0, path: [wIdx], rootWid: cgWid) {
                roots.append(node)
            }
        }
        return (roots, matched)
    }

    var (roots, matchedAxWin) = walkWindows(axWindows)

    // On-demand lazy AXEnhancedUserInterface activation ONLY if not already set and tree has zero interactive nodes
    if !alreadyEnhanced && !roots.isEmpty && !treeHasInteractiveDescendant(roots) && !(appInfo.bundle_id ?? "").lowercased().hasPrefix("com.apple.") {
        if !boolAttr(axApp, "AXEnhancedUserInterface", default: false) {
            _ = AXUIElementSetAttributeValue(axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
            usleep(30_000)
            axWindows = fetchAXWindows()
            let retry = walkWindows(axWindows)
            roots = retry.roots
            matchedAxWin = matchedAxWin || retry.matchedTargetWindow
        }
    }

    let activeWin: WindowOut?
    if let targetWid = windowId {
        let cgMatch = cgWins.first(where: { $0.id == targetWid })
        if !matchedAxWin && cgMatch == nil {
            failJSON("Window not found for pid \(pid): \(targetWid)", code: "window_not_found")
        }
        activeWin = cgMatch
    } else {
        activeWin = cgWins.first
    }

    return InspectOut(
        app: AppOut(
            pid: appInfo.pid,
            name: appInfo.name,
            bundle_id: appInfo.bundle_id,
            bundle_name: appInfo.bundle_name,
            executable_name: appInfo.executable_name,
            aliases: appInfo.aliases,
            active: appInfo.active,
            windows_count: axWindows.count
        ),
        active_window: activeWin,
        elements: roots
    )
}

func resolveByPath(axApp: AXUIElement, path: [Int], expectedWindowId: Int? = nil) -> AXUIElement? {
    guard !path.isEmpty else { return nil }
    var winsRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
          let wins = winsRef as? [AXUIElement],
          path[0] >= 0 && path[0] < wins.count
    else {
        return nil
    }
    let rootWin = wins[path[0]]
    if let expWid = expectedWindowId, expWid > 0 {
        if let actualWid = getAXWindowID(rootWin), actualWid != expWid {
            failJSON(
                "Target window changed at AX path (expected window_id \(expWid), got \(actualWid)); re-observe state",
                code: "stale_handle"
            )
        }
    }
    var current = rootWin
    for idx in path.dropFirst() {
        var chRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(current, kAXChildrenAttribute as CFString, &chRef) == .success,
              let ch = chRef as? [AXUIElement],
              idx >= 0 && idx < ch.count
        else {
            return nil
        }
        current = ch[idx]
    }
    return current
}

func performAXScroll(on element: AXUIElement, deltaY: Double, deltaX: Double) -> Bool {
    func findScrollBar(_ start: AXUIElement, attr: String) -> AXUIElement? {
        var cur: AXUIElement? = start
        for _ in 0..<8 {
            guard let el = cur else { break }
            var sbRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, attr as CFString, &sbRef) == .success,
               let sb = sbRef,
               CFGetTypeID(sb) == AXUIElementGetTypeID() {
                return (sb as! AXUIElement)
            }
            var parentRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, kAXParentAttribute as CFString, &parentRef) == .success,
               let p = parentRef,
               CFGetTypeID(p) == AXUIElementGetTypeID() {
                cur = (p as! AXUIElement)
            } else {
                break
            }
        }
        return nil
    }

    var scrolledY = false
    if abs(deltaY) > 0.001, let vsb = findScrollBar(element, attr: kAXVerticalScrollBarAttribute as String) {
        if let curVal = doubleAttr(vsb, kAXValueAttribute as String) {
            let step = max(-1.0, min(1.0, deltaY / 800.0))
            let nextVal = max(0.0, min(1.0, curVal + step))
            if AXUIElementSetAttributeValue(vsb, kAXValueAttribute as CFString, NSNumber(value: nextVal)) == .success {
                scrolledY = true
            }
        }
        if !scrolledY {
            let act = deltaY > 0 ? "AXIncrementPage" : "AXDecrementPage"
            if AXUIElementPerformAction(vsb, act as CFString) == .success {
                scrolledY = true
            }
        }
    }

    var scrolledX = false
    if abs(deltaX) > 0.001, let hsb = findScrollBar(element, attr: kAXHorizontalScrollBarAttribute as String) {
        if let curVal = doubleAttr(hsb, kAXValueAttribute as String) {
            let step = max(-1.0, min(1.0, deltaX / 800.0))
            let nextVal = max(0.0, min(1.0, curVal + step))
            if AXUIElementSetAttributeValue(hsb, kAXValueAttribute as CFString, NSNumber(value: nextVal)) == .success {
                scrolledX = true
            }
        }
        if !scrolledX {
            let act = deltaX > 0 ? "AXIncrementPage" : "AXDecrementPage"
            if AXUIElementPerformAction(hsb, act as CFString) == .success {
                scrolledX = true
            }
        }
    }

    if abs(deltaY) <= 0.001 && abs(deltaX) <= 0.001 {
        return findScrollBar(element, attr: kAXVerticalScrollBarAttribute as String) != nil ||
               findScrollBar(element, attr: kAXHorizontalScrollBarAttribute as String) != nil
    }
    return scrolledY || scrolledX
}

func topWindowAtPoint(x: Double, y: Double) -> (pid: Int32, owner: String, windowId: Int)? {
    let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let info = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    for item in info {
        let layer = (item[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        let alpha = (item[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
        if alpha <= 0.01 { continue }
        guard let b = item[kCGWindowBounds as String] as? [String: Any] else { continue }
        let bx = (b["X"] as? NSNumber)?.doubleValue ?? 0
        let by = (b["Y"] as? NSNumber)?.doubleValue ?? 0
        let bw = (b["Width"] as? NSNumber)?.doubleValue ?? 0
        let bh = (b["Height"] as? NSNumber)?.doubleValue ?? 0
        if bw <= 2 || bh <= 2 { continue }
        if x >= bx && x <= bx + bw && y >= by && y <= by + bh {
            let pid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
            let owner = (item[kCGWindowOwnerName as String] as? String) ?? "Unknown"
            let wid = (item[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
            return (pid, owner, wid)
        }
    }
    return nil
}

func axHitTestMatchesPid(x: Double, y: Double, expectedPid: Int32) -> Bool {
    let sysWide = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(sysWide, 0.4)
    var hitEl: AXUIElement?
    guard AXUIElementCopyElementAtPosition(sysWide, Float(x), Float(y), &hitEl) == .success,
          let elem = hitEl
    else {
        return false
    }
    var hitPid: pid_t = 0
    if AXUIElementGetPid(elem, &hitPid) == .success {
        return hitPid == expectedPid
    }
    return false
}

let KEY_CODES: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "!": 18, "2": 19, "@": 19, "3": 20, "#": 20, "4": 21, "$": 21,
    "6": 22, "^": 22, "5": 23, "%": 23, "=": 24, "+": 24, "9": 25, "(": 25,
    "7": 26, "&": 26, "-": 27, "_": 27, "8": 28, "*": 28, "0": 29, ")": 29,
    "]": 30, "}": 30, "o": 31, "u": 32, "[": 33, "{": 33, "i": 34, "p": 35,
    "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "\"": 39, "k": 40,
    ";": 41, ":": 41, "\\": 42, "|": 42, ",": 43, "<": 43, "/": 44, "?": 44,
    "n": 45, "m": 46, ".": 47, ">": 47, "tab": 48, "space": 49, " ": 49,
    "`": 50, "~": 50, "backspace": 51, "delete": 51, "escape": 53, "esc": 53,
    "rightcmd": 54, "rightcommand": 54,
    "cmd": 55, "command": 55, "meta": 55, "super": 55, "win": 55, "windows": 55,
    "shift": 56, "leftshift": 56, "capslock": 57,
    "alt": 58, "option": 58, "opt": 58, "leftalt": 58, "leftoption": 58,
    "ctrl": 59, "control": 59, "leftctrl": 59, "leftcontrol": 59,
    "rightshift": 60, "rightalt": 61, "rightoption": 61, "rightctrl": 62, "rightcontrol": 62,
    "fn": 63,
    "help": 114, "ins": 114, "insert": 114,
    "home": 115, "pageup": 116, "pgup": 116,
    "forwarddelete": 117, "del": 117,
    "end": 119, "pagedown": 121, "pgdn": 121,
    "left": 123, "arrowleft": 123, "right": 124, "arrowright": 124,
    "down": 125, "arrowdown": 125, "up": 126, "arrowup": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "f13": 105, "f14": 107, "f15": 113, "f16": 106, "f17": 64, "f18": 79, "f19": 80, "f20": 90
]

func standaloneModifierMask(forKeyCode kc: CGKeyCode) -> CGEventFlags? {
    switch kc {
    case 54, 55: return .maskCommand
    case 56, 60: return .maskShift
    case 58, 61: return .maskAlternate
    case 59, 62: return .maskControl
    default: return nil
    }
}

func modifierFlags(from mods: [String]) -> CGEventFlags {
    var flags = CGEventFlags()
    for m in mods {
        let norm = m.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        switch norm {
        case "cmd", "command", "meta", "super", "win", "windows":
            flags.insert(.maskCommand)
        case "ctrl", "control":
            flags.insert(.maskControl)
        case "alt", "option", "opt":
            flags.insert(.maskAlternate)
        case "shift":
            flags.insert(.maskShift)
        default:
            failJSON("Invalid or unrecognized modifier key: '\(m)'", code: "invalid_argument")
        }
    }
    return flags
}

func findPopupOrWindowContainingPoint(pid: pid_t, point: CGPoint, onlyElevatedLayers: Bool = false) -> WindowOut? {
    guard let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    for item in info {
        guard let ownerPid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
              ownerPid == pid
        else { continue }
        let layer = (item[kCGWindowLayer as String] as? Int) ?? 0
        if onlyElevatedLayers && layer <= 0 { continue }
        let alpha = (item[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
        if alpha <= 0.01 { continue }
        guard let b = item[kCGWindowBounds as String] as? [String: Any] else { continue }
        let bx = (b["X"] as? NSNumber)?.doubleValue ?? 0
        let by = (b["Y"] as? NSNumber)?.doubleValue ?? 0
        let bw = (b["Width"] as? NSNumber)?.doubleValue ?? 0
        let bh = (b["Height"] as? NSNumber)?.doubleValue ?? 0
        if bw <= 2 || bh <= 2 { continue }
        if point.x >= bx - 1 && point.x <= bx + bw + 1 && point.y >= by - 1 && point.y <= by + bh + 1 {
            let wid = (item[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
            if wid > 0 {
                return WindowOut(
                    id: wid,
                    pid: pid,
                    title: (item[kCGWindowName as String] as? String) ?? "",
                    app_name: (item[kCGWindowOwnerName as String] as? String) ?? "",
                    bundle_id: nil,
                    bundle_name: nil,
                    bounds: RectOut(x: Int(bx.rounded()), y: Int(by.rounded()), width: Int(bw.rounded()), height: Int(bh.rounded())),
                    is_minimized: false,
                    is_focused: false
                )
            }
        }
    }
    return nil
}

func verifyPointWithinWindowOrPopup(win: WindowOut, pid: pid_t, point: CGPoint?) -> WindowOut? {
    guard let pt = point else { return win }
    let bx = Double(win.bounds.x)
    let by = Double(win.bounds.y)
    let bw = Double(win.bounds.width)
    let bh = Double(win.bounds.height)
    if pt.x >= bx - 1 && pt.x <= bx + bw + 1 && pt.y >= by - 1 && pt.y <= by + bh + 1 {
        return win
    }
    // Allow attached context menus / popovers owned by the same process (layer > 0) extending beyond primary bounds
    if let popup = findPopupOrWindowContainingPoint(pid: pid, point: pt, onlyElevatedLayers: true) {
        return popup
    }
    return nil
}

func resolveBackgroundWindow(pid: pid_t, preferredWindowId: Int?, point: CGPoint?) -> WindowOut? {
    let wins = listCGWindows(filterPid: pid)
    if let wid = preferredWindowId, wid > 0 {
        if let exact = wins.first(where: { $0.id == wid }) {
            return verifyPointWithinWindowOrPopup(win: exact, pid: pid, point: point)
        }
        // Check non-layer-0 on-screen windows (e.g. open popup/context menus owned by pid)
        if let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(wid)) as? [[String: Any]],
           let item = info.first,
           let ownerPid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
           ownerPid == pid,
           let b = item[kCGWindowBounds as String] as? [String: Any] {
            let onScreen = (item[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
            if !onScreen {
                // Check AXWindows to distinguish minimized windows cleanly
                let axApp = AXUIElementCreateApplication(pid)
                AXUIElementSetMessagingTimeout(axApp, 1.0)
                var winsRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
                   let axWins = winsRef as? [AXUIElement] {
                    for w in axWins where getAXWindowID(w) == wid {
                        if boolAttr(w, kAXMinimizedAttribute as String, default: false) {
                            failJSON(
                                "Target window \(wid) (pid=\(pid)) is minimized; unminimize before dispatching background events",
                                code: "window_not_found",
                                extra: ["window_minimized": true]
                            )
                        }
                    }
                }
            }
            let x = (b["X"] as? NSNumber)?.doubleValue ?? 0
            let y = (b["Y"] as? NSNumber)?.doubleValue ?? 0
            let w = (b["Width"] as? NSNumber)?.doubleValue ?? 0
            let h = (b["Height"] as? NSNumber)?.doubleValue ?? 0
            if w > 1 && h > 1 {
                let candidate = WindowOut(
                    id: wid,
                    pid: pid,
                    title: (item[kCGWindowName as String] as? String) ?? "",
                    app_name: (item[kCGWindowOwnerName as String] as? String) ?? "",
                    bundle_id: nil,
                    bundle_name: nil,
                    bounds: RectOut(x: Int(x.rounded()), y: Int(y.rounded()), width: Int(w.rounded()), height: Int(h.rounded())),
                    is_minimized: false,
                    is_focused: false
                )
                return verifyPointWithinWindowOrPopup(win: candidate, pid: pid, point: point)
            }
        }
        // Fallback scan via AXWindows in case window is off-screen/minimized
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, 1.0)
        var winsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
           let axWins = winsRef as? [AXUIElement] {
            for w in axWins {
                if getAXWindowID(w) == wid, let b = boundsAttr(w) {
                    let isMin = boolAttr(w, kAXMinimizedAttribute as String, default: false)
                    if isMin {
                        failJSON(
                            "Target window \(wid) (pid=\(pid)) is minimized; unminimize before dispatching background events",
                            code: "window_not_found",
                            extra: ["window_minimized": true]
                        )
                    }
                    let candidate = WindowOut(
                        id: wid,
                        pid: pid,
                        title: strAttr(w, kAXTitleAttribute as String) ?? "",
                        app_name: "",
                        bundle_id: nil,
                        bundle_name: nil,
                        bounds: b,
                        is_minimized: false,
                        is_focused: false
                    )
                    return verifyPointWithinWindowOrPopup(win: candidate, pid: pid, point: point)
                }
            }
        }
        return nil
    }

    if let pt = point {
        // Strict bounds contract: check any on-screen window of pid (including open popups/menus) containing pt
        return findPopupOrWindowContainingPoint(pid: pid, point: pt, onlyElevatedLayers: false)
    }

    return wins.first
}

let initialParentPid: pid_t = getppid()
func exitIfParentDied() {
    if initialParentPid > 1 && getppid() != initialParentPid {
        exit(1)
    }
}

func parseCoord(_ raw: String?, name: String) -> Double {
    guard let s = raw, let v = Double(s), v.isFinite, abs(v) <= 100_000 else {
        failJSON("Invalid or non-finite coordinate for \(name): '\(raw ?? "")'", code: "invalid_argument")
    }
    return v
}

// Explicit boolean vs value flag sets prevent trailing boolean flag loss while preserving flag-shaped string values.
let booleanFlags: Set<String> = [
    "--dry-run",
    "--force-hid",
    "--restore-cursor",
    "--allow-overlay",
    "--include-accessory",
    "--resign-key",
]

let valueFlags: Set<String> = [
    "--pid",
    "--require-pid",
    "--window-id",
    "--display-id",
    "--max-depth",
    "--max-nodes",
    "--path",
    "--action",
    "--value",
    "--expected-role",
    "--expected-identifier",
    "--expected-name",
    "--expected-bounds",
    "--expected-window-id",
    "--x",
    "--y",
    "--to-x",
    "--to-y",
    "--from-x",
    "--from-y",
    "--width",
    "--height",
    "--button",
    "--count",
    "--modifiers",
    "--delta-x",
    "--delta-y",
    "--text",
    "--key",
    "--repeat",
    "--hold-ms",
    "--op",
    "--in",
    "--out",
    "--query",
]

let rawArgs = Array(CommandLine.arguments.dropFirst())
guard let subcmd = rawArgs.first else {
    failJSON("Missing subcommand", code: "invalid_argument")
}

var flagMap: [String: String] = [:]
var idx = 1
while idx < rawArgs.count {
    let key = rawArgs[idx]
    if booleanFlags.contains(key) {
        if idx + 1 < rawArgs.count {
            let nextLower = rawArgs[idx + 1].lowercased()
            if ["0", "1", "true", "false"].contains(nextLower) {
                flagMap[key] = (nextLower == "1" || nextLower == "true") ? "1" : "0"
                idx += 2
                continue
            }
        }
        flagMap[key] = "1"
        idx += 1
    } else if valueFlags.contains(key) {
        guard idx + 1 < rawArgs.count else {
            failJSON("Missing value for flag \(key)", code: "invalid_argument")
        }
        flagMap[key] = rawArgs[idx + 1]
        idx += 2
    } else {
        failJSON("Unknown or unexpected flag: '\(key)'", code: "invalid_argument")
    }
}

func argVal(_ flag: String) -> String? {
    return flagMap[flag]
}

installTerminationSignalHandlers()

switch subcmd {
case "permissions":
    emitDict([
        "accessibility": AXIsProcessTrusted(),
        "screen_recording": CGPreflightScreenCaptureAccess(),
        "skylight_available": SkyLightBridge.isAvailable,
        "focus_record_available": SkyLightBridge.isFocusRecordAvailable,
    ])

case "list-apps":
    let includeAcc = argVal("--include-accessory") == "1"
    emitJSON(listRegularApps(includeAccessory: includeAcc))

case "resolve-app":
    guard let rawQuery = argVal("--query")?.trimmingCharacters(in: .whitespacesAndNewlines), !rawQuery.isEmpty else {
        failJSON("Missing --query", code: "invalid_argument")
    }
    let cleaned = rawQuery
        .replacingOccurrences(of: "\\.app$", with: "", options: [.regularExpression, .caseInsensitive])
        .lowercased()
    let baseName = URL(fileURLWithPath: cleaned).lastPathComponent.lowercased()

    for includeAcc in [false, true] {
        let candidates = listRegularApps(includeAccessory: includeAcc)
        if let exact = candidates.first(where: { app in
            if app.bundle_id?.lowercased() == rawQuery.lowercased() || app.bundle_id?.lowercased() == cleaned {
                return true
            }
            let names = ([app.name, app.bundle_name ?? "", app.executable_name ?? ""] + (app.aliases ?? []))
                .map { $0.lowercased() }
                .filter { !$0.isEmpty }
            return names.contains(cleaned) || names.contains(baseName)
        }) {
            emitJSON(exact)
        }
        if let partial = candidates.first(where: { app in
            let names = ([app.name, app.bundle_name ?? "", app.executable_name ?? ""] + (app.aliases ?? []))
                .map { $0.lowercased() }
                .filter { !$0.isEmpty }
            return names.contains(where: { $0.contains(cleaned) || (!baseName.isEmpty && $0.contains(baseName)) })
        }) {
            emitJSON(partial)
        }
    }
    failJSON("Application not found or not running: \(rawQuery)", code: "app_not_found")

case "list-windows":
    let pid = argVal("--pid").flatMap { Int32($0) }
    emitJSON(listCGWindows(filterPid: pid))

case "window-info":
    guard let widStr = argVal("--window-id"), let targetWid = Int(widStr), targetWid > 0 else {
        failJSON("Valid positive --window-id is required", code: "invalid_argument")
    }
    let hasScreenCapture = CGPreflightScreenCaptureAccess()
    if let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(targetWid)) as? [[String: Any]],
       let item = info.first {
        let pid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
        let onScreen = (item[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
        var rect: [String: Int] = ["x": 0, "y": 0, "width": 0, "height": 0]
        if let b = item[kCGWindowBounds as String] as? [String: Any] {
            let x = (b["X"] as? NSNumber)?.doubleValue ?? 0
            let y = (b["Y"] as? NSNumber)?.doubleValue ?? 0
            let w = (b["Width"] as? NSNumber)?.doubleValue ?? 0
            let h = (b["Height"] as? NSNumber)?.doubleValue ?? 0
            if x.isFinite && y.isFinite && w.isFinite && h.isFinite {
                rect = [
                    "x": Int(x.rounded()),
                    "y": Int(y.rounded()),
                    "width": Int(w.rounded()),
                    "height": Int(h.rounded()),
                ]
            }
        }
        emitDict([
            "ok": true,
            "id": targetWid,
            "pid": pid,
            "on_screen": onScreen,
            "bounds": rect,
            "screen_recording": hasScreenCapture,
        ])
    }
    failJSON("Window not found: \(targetWid)", code: "window_not_found")

case "downsample-png":
    guard let inPath = argVal("--in"),
          let outPath = argVal("--out"),
          let wStr = argVal("--width"), let targetW = Int(wStr), targetW > 0,
          let hStr = argVal("--height"), let targetH = Int(hStr), targetH > 0
    else {
        failJSON("Missing --in, --out, --width, or --height", code: "invalid_argument")
    }
    let inUrl = URL(fileURLWithPath: inPath)
    guard let imgSrc = CGImageSourceCreateWithURL(inUrl as CFURL, nil),
          let srcImg = CGImageSourceCreateImageAtIndex(imgSrc, 0, nil)
    else {
        failJSON("Failed to decode PNG at \(inPath)", code: "operation_failed")
    }
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: targetW,
        height: targetH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        failJSON("Failed to create CGContext for downsampling", code: "operation_failed")
    }
    ctx.interpolationQuality = .high
    ctx.draw(srcImg, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))
    guard let scaledImg = ctx.makeImage() else {
        failJSON("Failed to render downsampled CGImage", code: "operation_failed")
    }
    let bitmapRep = NSBitmapImageRep(cgImage: scaledImg)
    guard let pngData = bitmapRep.representation(using: .png, properties: [:]) else {
        failJSON("Failed to encode downsampled PNG", code: "operation_failed")
    }
    do {
        try pngData.write(to: URL(fileURLWithPath: outPath), options: .atomic)
    } catch {
        failJSON("Failed to write downsampled PNG: \(error.localizedDescription)", code: "operation_failed")
    }
    emitDict(["ok": true, "width": targetW, "height": targetH])

case "inspect":
    guard let pidStr = argVal("--pid"), let pid = Int32(pidStr), pid > 0 else {
        failJSON("Missing or invalid --pid", code: "invalid_argument")
    }
    let wid: Int?
    if let widRaw = argVal("--window-id") {
        guard let parsedWid = Int(widRaw), parsedWid > 0 else {
            failJSON("Invalid --window-id: '\(widRaw)'", code: "invalid_argument")
        }
        wid = parsedWid
    } else {
        wid = nil
    }
    let maxDepth = min(30, max(1, argVal("--max-depth").flatMap { Int($0) } ?? 20))
    let maxNodes = min(10_000, max(50, argVal("--max-nodes").flatMap { Int($0) } ?? 3000))
    emitJSON(inspectApp(pid: pid, windowId: wid, maxDepth: maxDepth, maxNodes: maxNodes))

case "act-element":
    guard let pidStr = argVal("--pid"), let pid = Int32(pidStr), pid > 0,
          let pathJson = argVal("--path"),
          let pathData = pathJson.data(using: .utf8),
          let path = try? JSONDecoder().decode([Int].self, from: pathData),
          let action = argVal("--action")
    else {
        failJSON("Missing --pid, --path, or --action", code: "invalid_argument")
    }
    ensureTargetAlive(pid, actionSent: false)

    let expectedRole = argVal("--expected-role")?.lowercased()
    let expectedIdent = argVal("--expected-identifier")
    let expectedName = argVal("--expected-name")
    let expectedWinId = argVal("--expected-window-id").flatMap { Int($0) }

    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(axApp, 2.0)

    guard let el = resolveByPath(axApp: axApp, path: path, expectedWindowId: expectedWinId) else {
        failJSON("Element no longer exists at observed AX path; re-observe with get_app_state", code: "stale_handle")
    }

    let actualRawRole = strAttr(el, kAXRoleAttribute as String) ?? ""
    let actualRole = actualRawRole.replacingOccurrences(of: "^AX", with: "", options: .regularExpression).lowercased()
    let actualSubrole = strAttr(el, kAXSubroleAttribute as String)?.replacingOccurrences(of: "^AX", with: "", options: .regularExpression).lowercased()

    if let exp = expectedRole, !exp.isEmpty, actualRole != exp {
        failJSON("Element role changed at AX path (expected \(exp), got \(actualRole)); re-observe state", code: "stale_handle")
    }

    // Secondary TOCTOU identity check: enforce BOTH expectedIdentifier AND expectedName independently
    // so shared framework identifiers (e.g. Qt6 QWebEngineNode siblings) cannot bypass label verification.
    let hasExpId = (expectedIdent?.isEmpty == false)
    let hasExpName = (expectedName?.isEmpty == false)
    if let expId = expectedIdent, !expId.isEmpty {
        let actualId = strAttr(el, kAXIdentifierAttribute as String) ?? strAttr(el, "AXDOMIdentifier") ?? ""
        if actualId != expId {
            failJSON("Element identifier changed at AX path (expected '\(expId)', got '\(actualId)'); re-observe state", code: "stale_handle")
        }
    }
    if let expName = expectedName, !expName.isEmpty {
        let actualName = synthesizeElementName(el: el, role: actualRole, subrole: actualSubrole)
        if actualName != expName {
            failJSON("Element label changed at AX path (expected '\(expName)', got '\(actualName)'); re-observe state", code: "stale_handle")
        }
    }
    if !hasExpId && !hasExpName, let expBoundsRaw = argVal("--expected-bounds") {
        let nums = expBoundsRaw.split(separator: ",").compactMap { Double($0) }
        if nums.count == 4, let actualB = boundsAttr(el) {
            let expCx = nums[0] + nums[2] / 2.0
            let expCy = nums[1] + nums[3] / 2.0
            let actCx = Double(actualB.x) + Double(actualB.width) / 2.0
            let actCy = Double(actualB.y) + Double(actualB.height) / 2.0
            let tolX = max(40.0, nums[2] / 2.0)
            let tolY = max(40.0, nums[3] / 2.0)
            if abs(actCx - expCx) > tolX || abs(actCy - expCy) > tolY {
                failJSON("Anonymous element bounds drifted at AX path; re-observe state", code: "stale_handle")
            }
        }
    }

    if action == "setValue" {
        let value = argVal("--value") ?? ""
        let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, value as CFTypeRef)
        if err == .success {
            emitDict(["ok": true, "ax_error": 0])
        } else {
            failJSON("AXUIElementSetAttributeValue failed with AXError \(err.rawValue)", code: "not_settable", extra: ["ax_error": err.rawValue])
        }
    } else if action == "scroll" {
        let dy = parseCoord(argVal("--delta-y") ?? "0", name: "--delta-y")
        let dx = parseCoord(argVal("--delta-x") ?? "0", name: "--delta-x")
        if performAXScroll(on: el, deltaY: dy, deltaX: dx) {
            emitDict(["ok": true, "performed": "AXScroll"])
        } else {
            failJSON("Element does not expose native Accessibility scroll bars; retry with strategy='auto'", code: "action_unavailable")
        }
    } else {
        let axAction = action.hasPrefix("AX") ? action : (action == "press" ? "AXPress" : action)
        let acts = actionNames(el)
        if !acts.contains(axAction) {
            failJSON(
                "Element does not advertise '\(axAction)' (advertised actions: \(acts))",
                code: "action_unavailable",
                extra: ["advertised_actions": acts]
            )
        }
        let err = AXUIElementPerformAction(el, axAction as CFString)
        if err == .success {
            emitDict(["ok": true, "ax_error": 0, "performed": axAction])
        } else {
            failJSON(
                "AX action '\(axAction)' returned AXError \(err.rawValue) (advertised actions: \(acts))",
                code: "action_unavailable",
                extra: ["ax_error": err.rawValue, "advertised_actions": acts]
            )
        }
    }

case "click-coord":
    let x = parseCoord(argVal("--x"), name: "--x")
    let y = parseCoord(argVal("--y"), name: "--y")
    let button = argVal("--button") ?? "left"
    guard ["left", "right", "middle"].contains(button) else {
        failJSON("Invalid mouse button: '\(button)'", code: "invalid_argument")
    }
    let count: Int64
    if let cs = argVal("--count") {
        guard let parsed = Int64(cs), parsed >= 1, parsed <= 10 else {
            failJSON("clickCount must be an integer between 1 and 10", code: "invalid_argument")
        }
        count = parsed
    } else {
        count = 1
    }

    let modsCsv = argVal("--modifiers") ?? ""
    let mods = modsCsv.isEmpty ? [] : modsCsv.split(separator: ",").map(String.init)
    let flags = modifierFlags(from: mods)
    let targetPid = (argVal("--pid") ?? argVal("--require-pid")).flatMap { Int32($0) }
    let preferredWid = argVal("--window-id").flatMap { Int($0) }
    let forceHid = argVal("--force-hid") == "1"
    let restoreCursor = argVal("--restore-cursor") == "1"

    let pt = CGPoint(x: x, y: y)
    let (downType, upType, cgBtn, btnNum): (CGEventType, CGEventType, CGMouseButton, Int64) = {
        switch button {
        case "right": return (.rightMouseDown, .rightMouseUp, .right, 1)
        case "middle": return (.otherMouseDown, .otherMouseUp, .center, 2)
        default: return (.leftMouseDown, .leftMouseUp, .left, 0)
        }
    }()

    if argVal("--dry-run") == "1" {
        emitDict(["ok": true, "dry_run": true, "x": Int(x.rounded()), "y": Int(y.rounded()), "scoped_pid": targetPid as Any])
    }

    ensureTargetAlive(targetPid, actionSent: false)

    // Background-first SkyLight per-window click when pid is provided and strategy != event:
    // Delivers directly to target window even when completely occluded, with zero cursor warp and zero window raise.
    if let pid = targetPid, !forceHid, SkyLightBridge.isAvailable {
        guard let targetWin = resolveBackgroundWindow(pid: pid, preferredWindowId: preferredWid, point: pt) else {
            if let wid = preferredWid {
                failJSON(
                    "Window \(wid) not found for pid \(pid) or coordinate (\(Int(x.rounded())), \(Int(y.rounded()))) is outside window bounds",
                    code: "window_not_found"
                )
            }
            failJSON(
                "Target coordinate (\(Int(x.rounded())), \(Int(y.rounded()))) does not fall within any window of pid \(pid)",
                code: "window_not_found"
            )
        }
        let wid = UInt32(targetWin.id)
        let winRect = CGRect(
            x: CGFloat(targetWin.bounds.x),
            y: CGFloat(targetWin.bounds.y),
            width: CGFloat(targetWin.bounds.width),
            height: CGFloat(targetWin.bounds.height)
        )
        let privSrc = CGEventSource(stateID: .privateState)
        let resignKey = argVal("--resign-key") == "1"
        SkyLightBridge.withBackgroundWindowSession(
            pid: pid,
            windowId: wid,
            winBounds: winRect,
            primeForLeftClick: button == "left",
            resignAfter: resignKey
        ) {
            if let moveEv = CGEvent(mouseEventSource: privSrc, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
                if !flags.isEmpty { moveEv.flags = flags }
                SkyLightBridge.postMouseToWindow(
                    event: moveEv,
                    pid: pid,
                    windowId: wid,
                    winBounds: winRect,
                    screenPt: pt,
                    clickCount: 0,
                    eventNum: 100,
                    buttonNum: 0,
                    actionSentBefore: false
                )
                usleep(12_000)
            }
            for clickIdx in 1...count {
                exitIfParentDied()
                ensureTargetAlive(pid, actionSent: clickIdx > 1)
                let evSeq = Int64(100 + clickIdx * 2)
                if let down = CGEvent(mouseEventSource: privSrc, mouseType: downType, mouseCursorPosition: pt, mouseButton: cgBtn),
                   let up = CGEvent(mouseEventSource: privSrc, mouseType: upType, mouseCursorPosition: pt, mouseButton: cgBtn) {
                    if !flags.isEmpty {
                        down.flags = flags
                        up.flags = flags
                    }
                    SkyLightBridge.postMouseToWindow(
                        event: down,
                        pid: pid,
                        windowId: wid,
                        winBounds: winRect,
                        screenPt: pt,
                        clickCount: clickIdx,
                        eventNum: evSeq,
                        buttonNum: btnNum,
                        actionSentBefore: clickIdx > 1
                    )
                    usleep(15_000)
                    SkyLightBridge.postMouseToWindow(
                        event: up,
                        pid: pid,
                        windowId: wid,
                        winBounds: winRect,
                        screenPt: pt,
                        clickCount: clickIdx,
                        eventNum: evSeq + 1,
                        buttonNum: btnNum,
                        actionSentBefore: true
                    )
                    if clickIdx < count { usleep(25_000) }
                }
            }
        }
        emitDict([
            "ok": true,
            "x": Int(x.rounded()),
            "y": Int(y.rounded()),
            "mode": "skylight_background",
            "window_id": targetWin.id,
            "focus_rc": Int(SkyLightBridge.lastFocusRecordStatus),
        ])
    }

    let allowOverlay = argVal("--allow-overlay") == "1"
    if let expectedPid = targetPid, !allowOverlay {
        if let top = topWindowAtPoint(x: x, y: y), top.pid != expectedPid {
            // Secondary AX hit-test disambiguates click-through transparent overlays (ignoresMouseEvents)
            if !axHitTestMatchesPid(x: x, y: y, expectedPid: expectedPid) {
                failJSON(
                    "Target point (\(Int(x.rounded())), \(Int(y.rounded()))) is occluded by '\(top.owner)' (pid=\(top.pid), window_id=\(top.windowId)). Use element target or strategy='auto' instead of strategy='event'.",
                    code: "foreground_required",
                    extra: ["covering_pid": top.pid, "covering_app": top.owner, "covering_window_id": top.windowId]
                )
            }
        }
    }

    let origPos = CGEvent(source: nil)?.location
    let src = CGEventSource(stateID: .hidSystemState)

    for clickIdx in 1...count {
        exitIfParentDied()
        ensureTargetAlive(targetPid, actionSent: clickIdx > 1)
        if let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: cgBtn),
           let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: cgBtn) {
            if !flags.isEmpty {
                down.flags = flags
                up.flags = flags
            }
            down.setIntegerValueField(.mouseEventClickState, value: clickIdx)
            up.setIntegerValueField(.mouseEventClickState, value: clickIdx)
            down.post(tap: .cghidEventTap)
            usleep(12_000)
            up.post(tap: .cghidEventTap)
            if clickIdx < count { usleep(25_000) }
        }
    }

    if restoreCursor, let orig = origPos {
        usleep(15_000)
        if let moveBack = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: orig, mouseButton: .left) {
            moveBack.post(tap: .cghidEventTap)
        }
    }

    emitDict(["ok": true, "x": Int(x.rounded()), "y": Int(y.rounded())])

case "key":
    guard let rawKey = argVal("--key"), !rawKey.isEmpty else {
        failJSON("Missing --key", code: "invalid_argument")
    }
    let keyOp = argVal("--op") ?? "press"
    guard ["press", "down", "up"].contains(keyOp) else {
        failJSON("Invalid --op for key: '\(keyOp)'", code: "invalid_argument")
    }
    let modsCsv = argVal("--modifiers") ?? ""
    var mods = modsCsv.isEmpty ? [] : modsCsv.split(separator: ",").map(String.init)
    var mainKey = rawKey

    // Parse chord syntax safely (including "cmd++" -> cmd & "+", while rejecting "cmd+" or "+a")
    if rawKey != "+" && rawKey.contains("+") {
        if rawKey.hasSuffix("++") {
            let prefix = String(rawKey.dropLast(2))
            if prefix.isEmpty {
                failJSON("Malformed key chord: '\(rawKey)'", code: "invalid_argument")
            }
            let modParts = prefix.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
            if modParts.contains(where: { $0.isEmpty }) {
                failJSON("Malformed key chord: '\(rawKey)'", code: "invalid_argument")
            }
            mods.append(contentsOf: modParts)
            mainKey = "+"
        } else {
            let parts = rawKey.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
            if parts.contains(where: { $0.isEmpty }) || parts.count < 2 {
                failJSON("Malformed key chord: '\(rawKey)'", code: "invalid_argument")
            }
            mods.append(contentsOf: parts.dropLast())
            mainKey = parts.last!
        }
    }

    let lower = mainKey.lowercased()
    let hasCmdOrCtrl = mods.contains {
        ["cmd", "command", "meta", "super", "ctrl", "control"].contains($0.lowercased().trimmingCharacters(in: .whitespaces))
    }

    if ["!", "@", "#", "$", "%", "^", "&", "*", "(", ")", "_", "+", "{", "}", "|", ":", "\"", "<", ">", "?", "~"].contains(mainKey) {
        if !mods.contains(where: { $0.lowercased() == "shift" }) {
            mods.append("shift")
        }
    } else if !hasCmdOrCtrl, mainKey.count == 1, mainKey != lower, mainKey.uppercased() == mainKey {
        // Only auto-add shift for standalone uppercase letters, never for cmd+G / ctrl+C shortcuts
        if !mods.contains(where: { $0.lowercased() == "shift" }) {
            mods.append("shift")
        }
    }

    let repeatCount: Int
    if let rs = argVal("--repeat") {
        guard let parsed = Int(rs), parsed >= 1, parsed <= 100 else {
            failJSON("repeat must be an integer between 1 and 100", code: "invalid_argument")
        }
        repeatCount = parsed
    } else {
        repeatCount = 1
    }

    let holdMs: Int
    if let hs = argVal("--hold-ms") {
        guard let parsed = Int(hs), parsed >= 0, parsed <= 10_000 else {
            failJSON("hold-ms must be an integer between 0 and 10000", code: "invalid_argument")
        }
        holdMs = parsed
    } else {
        holdMs = 0
    }

    let flags = modifierFlags(from: mods)
    let normalizedMods = mods.map { $0.lowercased().trimmingCharacters(in: .whitespaces) }
    if KEY_CODES[lower] == nil && mainKey.count > 1 {
        failJSON("Unsupported or unrecognized key: '\(mainKey)'", code: "invalid_argument")
    }

    if argVal("--dry-run") == "1" {
        emitDict([
            "ok": true,
            "dry_run": true,
            "key": lower,
            "key_code": KEY_CODES[lower].map { Int($0) } as Any,
            "modifiers": normalizedMods,
            "repeat": repeatCount,
            "hold_ms": holdMs,
        ])
    }

    let targetPid = argVal("--pid").flatMap { Int32($0) }
    let preferredWid = argVal("--window-id").flatMap { Int($0) }
    ensureTargetAlive(targetPid, actionSent: false)

    let bgWin: WindowOut? = targetPid.flatMap { resolveBackgroundWindow(pid: $0, preferredWindowId: preferredWid, point: nil) }
    if let pid = targetPid, let wid = preferredWid, bgWin == nil {
        failJSON("Window not found for pid \(pid): \(wid)", code: "window_not_found")
    }

    let src = CGEventSource(stateID: .privateState)

    let dispatchSingleKeyEvent = { (ev: CGEvent, sentBefore: Bool) in
        if let pid = targetPid {
            if let win = bgWin, SkyLightBridge.isAvailable {
                SkyLightBridge.postKeyToWindow(event: ev, pid: pid, windowId: UInt32(win.id), actionSentBefore: sentBefore)
            } else {
                // 0-window regular app fallback (e.g. Finder with 0 open windows receiving Cmd+N)
                ev.postToPid(pid)
            }
        } else {
            ev.post(tap: .cghidEventTap)
        }
    }

    let makeKeyEvent = { (isDown: Bool) -> CGEvent in
        if let keyCode = KEY_CODES[lower] {
            guard let ev = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: isDown) else {
                failJSON("Failed to allocate CGEvent for key '\(mainKey)'")
            }
            var evFlags = flags
            if let modMask = standaloneModifierMask(forKeyCode: keyCode) {
                ev.type = .flagsChanged
                if isDown {
                    evFlags.insert(modMask)
                } else {
                    evFlags.remove(modMask)
                }
                ev.flags = evFlags
            } else if !evFlags.isEmpty || !isDown {
                ev.flags = evFlags
            }
            return ev
        } else {
            let utf16 = Array(mainKey.utf16)
            guard let ev = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: isDown) else {
                failJSON("Failed to allocate Unicode CGEvent")
            }
            ev.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
            if !flags.isEmpty {
                ev.flags = flags
            }
            return ev
        }
    }

    let runKeyLoop = {
        if keyOp == "down" {
            dispatchSingleKeyEvent(makeKeyEvent(true), false)
            return
        }
        if keyOp == "up" {
            dispatchSingleKeyEvent(makeKeyEvent(false), false)
            return
        }
        if holdMs > 0 {
            dispatchSingleKeyEvent(makeKeyEvent(true), false)
            var remainingUs = holdMs * 1000
            while remainingUs > 0 {
                if gReceivedTerminateSignal != 0 || (initialParentPid > 1 && getppid() != initialParentPid) {
                    dispatchSingleKeyEvent(makeKeyEvent(false), true)
                    exit(1)
                }
                if let p = targetPid, !isTargetProcessAlive(p) {
                    failJSON(
                        "Target application process (pid=\(p)) exited while holding key",
                        code: "app_not_found",
                        extra: ["action_sent": true, "process_exited": true]
                    )
                }
                let chunk = min(15_000, remainingUs)
                usleep(useconds_t(chunk))
                remainingUs -= chunk
            }
            dispatchSingleKeyEvent(makeKeyEvent(false), true)
            return
        }

        for repIdx in 0..<repeatCount {
            if gReceivedTerminateSignal != 0 {
                exit(1)
            }
            exitIfParentDied()
            ensureTargetAlive(targetPid, actionSent: repIdx > 0)
            dispatchSingleKeyEvent(makeKeyEvent(true), repIdx > 0)
            usleep(8_000)
            dispatchSingleKeyEvent(makeKeyEvent(false), true)
            if repIdx + 1 < repeatCount {
                usleep(repIdx % 10 == 9 ? 25_000 : 15_000)
            }
        }
    }

    let resignKey = argVal("--resign-key") == "1"
    if let pid = targetPid, let win = bgWin, SkyLightBridge.isAvailable {
        let winRect = CGRect(
            x: CGFloat(win.bounds.x),
            y: CGFloat(win.bounds.y),
            width: CGFloat(win.bounds.width),
            height: CGFloat(win.bounds.height)
        )
        SkyLightBridge.withBackgroundWindowSession(pid: pid, windowId: UInt32(win.id), winBounds: winRect, resignAfter: resignKey) {
            runKeyLoop()
        }
    } else {
        runKeyLoop()
    }

    emitDict(["ok": true, "key": lower, "scoped_pid": targetPid as Any, "window_id": bgWin?.id as Any])

case "type-unicode":
    guard let rawText = argVal("--text") else {
        failJSON("Missing --text", code: "invalid_argument")
    }
    let text = rawText.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    if argVal("--dry-run") == "1" {
        emitDict(["ok": true, "dry_run": true, "length": text.count])
    }

    let targetPid = argVal("--pid").flatMap { Int32($0) }
    let preferredWid = argVal("--window-id").flatMap { Int($0) }
    ensureTargetAlive(targetPid, actionSent: false)

    let bgWin: WindowOut? = targetPid.flatMap { resolveBackgroundWindow(pid: $0, preferredWindowId: preferredWid, point: nil) }
    if let pid = targetPid, let wid = preferredWid, bgWin == nil {
        failJSON("Window not found for pid \(pid): \(wid)", code: "window_not_found")
    }

    let src = CGEventSource(stateID: .privateState)

    let postCharEvent = { (down: CGEvent, up: CGEvent, sentBefore: Bool) in
        if let pid = targetPid {
            if let win = bgWin, SkyLightBridge.isAvailable {
                let wid = UInt32(win.id)
                SkyLightBridge.postKeyToWindow(event: down, pid: pid, windowId: wid, actionSentBefore: sentBefore)
                SkyLightBridge.postKeyToWindow(event: up, pid: pid, windowId: wid, actionSentBefore: true)
            } else {
                down.postToPid(pid)
                up.postToPid(pid)
            }
        } else {
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
    }

    let runTypeLoop = {
        for (charIdx, scalar) in text.enumerated() {
            if gReceivedTerminateSignal != 0 {
                exit(1)
            }
            exitIfParentDied()
            if charIdx % 8 == 0 {
                ensureTargetAlive(targetPid, actionSent: charIdx > 0)
            }
            let s = String(scalar)
            if s == "\n" {
                if let down = CGEvent(keyboardEventSource: src, virtualKey: 36, keyDown: true),
                   let up = CGEvent(keyboardEventSource: src, virtualKey: 36, keyDown: false) {
                    postCharEvent(down, up, charIdx > 0)
                }
                usleep(6_000)
                continue
            }
            let utf16 = Array(s.utf16)
            if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
               let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
                down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
                up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
                postCharEvent(down, up, charIdx > 0)
            }
            usleep(charIdx % 32 == 31 ? 12_000 : 4_000)
        }
    }

    let resignKey = argVal("--resign-key") == "1"
    if let pid = targetPid, let win = bgWin, SkyLightBridge.isAvailable {
        let winRect = CGRect(
            x: CGFloat(win.bounds.x),
            y: CGFloat(win.bounds.y),
            width: CGFloat(win.bounds.width),
            height: CGFloat(win.bounds.height)
        )
        SkyLightBridge.withBackgroundWindowSession(pid: pid, windowId: UInt32(win.id), winBounds: winRect, resignAfter: resignKey) {
            runTypeLoop()
        }
    } else {
        runTypeLoop()
    }
    emitDict(["ok": true, "length": text.count, "scoped_pid": targetPid as Any, "window_id": bgWin?.id as Any])

case "screen-info":
    let mainDisp = CGMainDisplayID()
    let w = CGDisplayPixelsWide(mainDisp)
    let h = CGDisplayPixelsHigh(mainDisp)
    let matchingScreen = NSScreen.screens.first { scr in
        (scr.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == mainDisp
    } ?? NSScreen.main
    let scale = Double(matchingScreen?.backingScaleFactor ?? 2.0)
    let primaryHeight: CGFloat = NSScreen.screens.first?.frame.height ?? CGFloat(h)

    let displaysDetail: [[String: Any]] = NSScreen.screens.enumerated().map { (idx, scr) in
        let did = (scr.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
        let f = scr.frame
        // Convert AppKit bottom-left origin to Quartz global top-left point space
        let qY = primaryHeight - (f.origin.y + f.size.height)
        let s = Double(scr.backingScaleFactor)
        return [
            "id": Int(did),
            "display_index": idx + 1,
            "is_main": did == mainDisp,
            "bounds": [
                "x": Int(f.origin.x.rounded()),
                "y": Int(qY.rounded()),
                "width": Int(f.size.width.rounded()),
                "height": Int(f.size.height.rounded()),
            ],
            "scale": s,
        ]
    }

    var dispCount: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &dispCount)
    emitDict([
        "displays": max(1, Int(dispCount)),
        "main_display": [
            "width": w,
            "height": h,
            "scale": scale,
            "pixel_width": Int((Double(w) * scale).rounded()),
            "pixel_height": Int((Double(h) * scale).rounded()),
        ],
        "displays_detail": displaysDetail,
        "platform": "darwin",
    ])

case "focus-app":
    guard let pidStr = argVal("--pid"), let pid = Int32(pidStr),
          let rApp = NSRunningApplication(processIdentifier: pid)
    else {
        emitDict(["ok": false])
    }
    let ok = rApp.activate()
    emitDict(["ok": ok])

case "window-op":
    guard let op = argVal("--op"),
          let widStr = argVal("--window-id"), let targetWid = Int(widStr), targetWid > 0
    else {
        failJSON("Valid positive --window-id and --op are required", code: "window_not_found")
    }

    var candidatePids: [Int32] = []
    if let pStr = argVal("--pid"), let p = Int32(pStr), p > 0 {
        candidatePids.append(p)
    }
    if let cgMatch = listCGWindows().first(where: { $0.id == targetWid }), !candidatePids.contains(cgMatch.pid) {
        candidatePids.append(cgMatch.pid)
    }
    if candidatePids.isEmpty {
        // Also search regular apps for minimized windows, strictly matching exact CGWindowID only
        candidatePids = listRegularApps().map { $0.pid }
    }

    var foundWin: AXUIElement?
    var foundPid: Int32 = 0
    outerLoop: for pid in candidatePids {
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, 1.0)
        var winsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
           let wins = winsRef as? [AXUIElement] {
            for w in wins {
                if getAXWindowID(w) == targetWid {
                    foundWin = w
                    foundPid = pid
                    break outerLoop
                }
            }
        }
    }

    guard let winEl = foundWin else {
        failJSON("Window not found: \(targetWid)", code: "window_not_found")
    }

    var success = false
    switch op {
    case "focus":
        _ = NSRunningApplication(processIdentifier: foundPid)?.activate()
        success = AXUIElementPerformAction(winEl, kAXRaiseAction as CFString) == .success
    case "move":
        let x = parseCoord(argVal("--x"), name: "--x")
        let y = parseCoord(argVal("--y"), name: "--y")
        var pt = CGPoint(x: x, y: y)
        if let axVal = AXValueCreate(.cgPoint, &pt) {
            success = AXUIElementSetAttributeValue(winEl, kAXPositionAttribute as CFString, axVal) == .success
        }
    case "resize":
        let w = parseCoord(argVal("--width"), name: "--width")
        let h = parseCoord(argVal("--height"), name: "--height")
        guard w > 10 && h > 10 else {
            failJSON("Window width and height must be > 10", code: "invalid_argument")
        }
        var sz = CGSize(width: w, height: h)
        if let axVal = AXValueCreate(.cgSize, &sz) {
            success = AXUIElementSetAttributeValue(winEl, kAXSizeAttribute as CFString, axVal) == .success
        }
    case "minimize":
        success = AXUIElementSetAttributeValue(winEl, kAXMinimizedAttribute as CFString, kCFBooleanTrue) == .success
    case "maximize":
        if boolAttr(winEl, "AXFullScreen", default: false) {
            success = true
        } else {
            var alreadyZoomed = false
            if let curBounds = boundsAttr(winEl) {
                let primaryH = NSScreen.screens.first?.frame.height ?? 1080
                let cx = CGFloat(curBounds.x) + CGFloat(curBounds.width) / 2.0
                let cy = CGFloat(curBounds.y) + CGFloat(curBounds.height) / 2.0
                let hostScreen = NSScreen.screens.first { scr in
                    let f = scr.frame
                    let qY = primaryH - (f.origin.y + f.size.height)
                    return cx >= f.origin.x && cx <= f.origin.x + f.size.width && cy >= qY && cy <= qY + f.size.height
                } ?? NSScreen.main
                if let vis = hostScreen?.visibleFrame,
                   abs(Double(curBounds.width) - Double(vis.width)) <= 4 &&
                   abs(Double(curBounds.height) - Double(vis.height)) <= 4 {
                    alreadyZoomed = true
                }
            }
            if alreadyZoomed {
                success = true
            } else {
                var btnRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(winEl, kAXZoomButtonAttribute as CFString, &btnRef) == .success, let btn = btnRef {
                    success = AXUIElementPerformAction(btn as! AXUIElement, kAXPressAction as CFString) == .success
                } else if AXUIElementCopyAttributeValue(winEl, kAXFullScreenButtonAttribute as CFString, &btnRef) == .success, let btn = btnRef {
                    success = AXUIElementPerformAction(btn as! AXUIElement, kAXPressAction as CFString) == .success
                }
            }
        }
    default:
        failJSON("Unknown window op: \(op)", code: "invalid_argument")
    }

    emitDict(["ok": success])

case "pointer-op":
    guard let op = argVal("--op") else {
        failJSON("Missing --op", code: "invalid_argument")
    }
    let src = CGEventSource(stateID: .hidSystemState)
    let curPos = CGEvent(source: nil)?.location ?? .zero
    let button = argVal("--button") ?? "left"
    guard ["left", "right", "middle"].contains(button) else {
        failJSON("Invalid button: '\(button)'", code: "invalid_argument")
    }
    let (downType, upType, dragType, cgBtn): (CGEventType, CGEventType, CGEventType, CGMouseButton) = {
        switch button {
        case "right": return (.rightMouseDown, .rightMouseUp, .rightMouseDragged, .right)
        case "middle": return (.otherMouseDown, .otherMouseUp, .otherMouseDragged, .center)
        default: return (.leftMouseDown, .leftMouseUp, .leftMouseDragged, .left)
        }
    }()

    switch op {
    case "move":
        let x = parseCoord(argVal("--x"), name: "--x")
        let y = parseCoord(argVal("--y"), name: "--y")
        if argVal("--dry-run") == "1" {
            emitDict(["ok": true, "dry_run": true, "x": Int(x.rounded()), "y": Int(y.rounded())])
        }
        if let ev = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left) {
            ev.post(tap: .cghidEventTap)
        }
    case "down":
        if argVal("--dry-run") == "1" {
            emitDict(["ok": true, "dry_run": true, "op": "down", "button": button])
        }
        if let ev = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: curPos, mouseButton: cgBtn) {
            ev.post(tap: .cghidEventTap)
        }
    case "up":
        if argVal("--dry-run") == "1" {
            emitDict(["ok": true, "dry_run": true, "op": "up", "button": button])
        }
        if let ev = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: curPos, mouseButton: cgBtn) {
            ev.post(tap: .cghidEventTap)
        }
    case "drag":
        let tx = parseCoord(argVal("--to-x"), name: "--to-x")
        let ty = parseCoord(argVal("--to-y"), name: "--to-y")
        let startPt: CGPoint = {
            if argVal("--from-x") != nil || argVal("--from-y") != nil {
                let fx = parseCoord(argVal("--from-x"), name: "--from-x")
                let fy = parseCoord(argVal("--from-y"), name: "--from-y")
                return CGPoint(x: fx, y: fy)
            }
            return curPos
        }()
        if argVal("--dry-run") == "1" {
            emitDict(["ok": true, "dry_run": true, "to_x": Int(tx.rounded()), "to_y": Int(ty.rounded())])
        }
        let endPt = CGPoint(x: tx, y: ty)
        if let mv = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: startPt, mouseButton: .left) {
            mv.post(tap: .cghidEventTap)
            usleep(10_000)
        }
        if let dn = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: startPt, mouseButton: cgBtn),
           let dr = CGEvent(mouseEventSource: src, mouseType: dragType, mouseCursorPosition: endPt, mouseButton: cgBtn),
           let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: endPt, mouseButton: cgBtn) {
            dn.post(tap: .cghidEventTap)
            usleep(15_000)
            dr.post(tap: .cghidEventTap)
            usleep(15_000)
            up.post(tap: .cghidEventTap)
        }
    case "scroll":
        let dyRaw = parseCoord(argVal("--delta-y") ?? "0", name: "--delta-y")
        let dxRaw = parseCoord(argVal("--delta-x") ?? "0", name: "--delta-x")
        let dy = Int32(dyRaw.rounded())
        let dx = Int32(dxRaw.rounded())
        // Quartz scrollWheelEvent2Source uses positive wheel1 for UP and positive wheel2 for LEFT;
        // Zov protocol uses positive deltaY for DOWN and positive deltaX for RIGHT.
        let wheelY = -dy
        let wheelX = -dx
        let targetPid = argVal("--pid").flatMap { Int32($0) }
        let preferredWid = argVal("--window-id").flatMap { Int($0) }
        let scrollPt: CGPoint? = {
            if argVal("--x") != nil && argVal("--y") != nil {
                return CGPoint(x: parseCoord(argVal("--x"), name: "--x"), y: parseCoord(argVal("--y"), name: "--y"))
            }
            return nil
        }()

        if argVal("--dry-run") == "1" {
            emitDict([
                "ok": true,
                "dry_run": true,
                "wheel_y": wheelY,
                "wheel_x": wheelX,
                "scoped_pid": targetPid as Any,
                "window_id": preferredWid as Any,
            ])
        }

        if let pid = targetPid {
            ensureTargetAlive(pid, actionSent: false)
            guard let win = resolveBackgroundWindow(pid: pid, preferredWindowId: preferredWid, point: scrollPt) else {
                if let wid = preferredWid {
                    failJSON("Window \(wid) not found for pid \(pid) or scroll point is outside window bounds", code: "window_not_found")
                }
                failJSON("No target window found for pid \(pid) to receive background scroll", code: "window_not_found")
            }
            let privSrc = CGEventSource(stateID: .privateState)
            let resignKey = argVal("--resign-key") == "1"
            if SkyLightBridge.isAvailable {
                let wid = UInt32(win.id)
                let winRect = CGRect(
                    x: CGFloat(win.bounds.x),
                    y: CGFloat(win.bounds.y),
                    width: CGFloat(win.bounds.width),
                    height: CGFloat(win.bounds.height)
                )
                let pt = scrollPt ?? CGPoint(x: winRect.midX, y: winRect.midY)
                SkyLightBridge.withBackgroundWindowSession(pid: pid, windowId: wid, winBounds: winRect, resignAfter: resignKey) {
                    if let ev = CGEvent(scrollWheelEvent2Source: privSrc, units: .pixel, wheelCount: 2, wheel1: wheelY, wheel2: wheelX, wheel3: 0) {
                        SkyLightBridge.postScrollToWindow(
                            event: ev,
                            pid: pid,
                            windowId: wid,
                            winBounds: winRect,
                            screenPt: pt,
                            actionSentBefore: false
                        )
                    }
                }
            } else if let ev = CGEvent(scrollWheelEvent2Source: privSrc, units: .pixel, wheelCount: 2, wheel1: wheelY, wheel2: wheelX, wheel3: 0) {
                ev.postToPid(pid)
            }
        } else if let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: wheelY, wheel2: wheelX, wheel3: 0) {
            ev.post(tap: .cghidEventTap)
        }
    default:
        failJSON("Unknown pointer op: \(op)", code: "invalid_argument")
    }

    emitDict(["ok": true])

default:
    failJSON("Unknown subcommand: \(subcmd)", code: "invalid_argument")
}
