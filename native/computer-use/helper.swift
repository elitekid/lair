import AVFoundation
// Lair computer-use helper (macOS prototype).
// stdin: JSON lines {op:"state"|"feed"|"end"|"reset"|"abort", text?}. stdout: JSON lines of events.
// The model's JavaScript arrives as a text stream; each complete top-level statement runs as soon as it parses.
import AppKit
import ApplicationServices
import JavaScriptCore
import ScreenCaptureKit
import PDFKit
import Vision

let outLock = NSLock()
func emit(_ v: [String: Any]) { let d = try! JSONSerialization.data(withJSONObject: v); outLock.lock(); defer { outLock.unlock() }; let all = [UInt8](d) + [10]; var i = 0; while i < all.count { let n = all[i...].withUnsafeBytes { write(1, $0.baseAddress, $0.count) }; if n <= 0 { return }; i += n } }
// Stage clock. Only the outermost stage counts, so the parts add up to the script time.
var stages: [String: (Double, Int)] = [:]; var stageDepth = 0
func staged<T>(_ n: String, _ f: () throws -> T) rethrows -> T { stageDepth += 1; let t = ms(); defer { stageDepth -= 1; if stageDepth == 0 { let o = stages[n] ?? (0, 0); stages[n] = (o.0 + ms() - t, o.1 + 1) } }; return try f() }
let stageOf: [String: String] = ["open": "wait", "newDocument": "wait", "save": "wait", "app": "wait", "wait": "wait", "gone": "wait", "settled": "wait", "done": "wait", "sleep": "sleep", "frame": "capture", "color": "pixels", "blobs": "pixels", "moving": "pixels", "chase": "chase", "seekColor": "seek", "ocr": "pixels", "look": "look", "find": "find", "all": "find", "text": "find"]
func ms() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e6 }
// halt: "user", "target" or "limit" when the program is cut for good and nothing in it may act after this.
struct Fail: Error { let m: String; var halt: String? = nil }

// MARK: screen frames
// One stream per display, one pixel per point, so a point on any display is (point - display origin) in that display's picture.
// Working behind other windows, the streams show only the windows of the target app: covered windows can still be read, and its menus and sheets come along.
final class Screen: NSObject, SCStreamOutput, SCStreamDelegate {
  struct Slot { var stream: SCStream, display: SCDisplay, rect: CGRect; var buf: CVPixelBuffer?; var at = 0.0 }
  private var slots: [Slot] = [], cur = 0, only: pid_t = 0, want: pid_t = 0, turnNo = 0; private let c = NSCondition()
  static func layout() -> [CGRect] { var n: UInt32 = 0; CGGetActiveDisplayList(0, nil, &n); var l = [CGDirectDisplayID](repeating: 0, count: Int(n)); CGGetActiveDisplayList(n, &l, &n); return l.prefix(Int(n)).map { CGDisplayBounds($0) }.sorted { ($0.minX, $0.minY) < ($1.minX, $1.minY) } }
  private var known: [CGRect] = []; var on = false
  // Windows of the shown app to leave out, those the streams leave out now, and the time before which a picture may still hold them.
  private var hide: Set<CGWindowID> = [], applied: Set<CGWindowID> = [], since = 0.0
  private func start(_ no: Int) async throws { let c0 = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true); var l: [Slot] = []; let main = CGMainDisplayID()
    for d in c0.displays.sorted(by: { a, _ in a.displayID == main }) {
      let cfg = SCStreamConfiguration(); cfg.width = d.width; cfg.height = d.height; cfg.pixelFormat = kCVPixelFormatType_32BGRA; cfg.minimumFrameInterval = CMTime(value: 1, timescale: 60); cfg.queueDepth = 5; cfg.showsCursor = false; cfg.colorSpaceName = CGColorSpace.sRGB
      let s = SCStream(filter: SCContentFilter(display: d, excludingWindows: []), configuration: cfg, delegate: self)
      try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: DispatchQueue(label: "frames\(d.displayID)", qos: .userInteractive)); l.append(Slot(stream: s, display: d, rect: CGDisplayBounds(d.displayID))) }
    guard c.withLock({ if turnNo != no { return false }; slots = l; cur = 0; only = 0; applied = []; known = Screen.layout(); on = true; return true }) else { return }
    for s in l { try await s.stream.startCapture(); if c.withLock({ turnNo != no }) { try? await s.stream.stopCapture(); return } } }
  // macOS can leave a start unanswered when two programs start reading the screen at the same moment: try again a little later.
  // A start that answers after it was given up belongs to an old attempt and changes nothing.
  func begin() async throws { let ticks = 100 + 50 * max(1, Screen.layout().count); for i in 1...4 { let w = Wait(), no = c.withLock { turnNo += 1; return turnNo }; Task.detached { do { try await self.start(no); w.put(1) } catch { w.put(2) } }; for _ in 0..<ticks { if w.got != 0 { break }; try await Task.sleep(nanoseconds: 10_000_000) }; if w.got == 1 { return }; let old = c.withLock { turnNo += 1; let l = slots; slots = []; return l }; Task.detached { for s in old { try? await s.stream.stopCapture() } }; try await Task.sleep(nanoseconds: UInt64.random(in: 100...900) * 1_000_000 * UInt64(i)) }; throw Fail(m: "the screen cannot be read") }
  func stop() async { let l = c.withLock { let l = slots; slots = []; return l }; for s in l { try? await s.stream.stopCapture() } }
  // Runs async work from the script queue and waits for it.
  private func sync(_ limit: Double = 3, _ f: @escaping () async throws -> Void) { let s = DispatchSemaphore(value: 0); Task.detached { try? await f(); s.signal() }; _ = s.wait(timeout: .now() + limit) }
  // A display was added, removed or moved.
  func fresh() { if on, c.withLock({ known }) != Screen.layout() { again() } }
  func again() { guard on else { return }; let p = c.withLock { want }; sync(12) { await self.stop(); try await self.begin() }; show(p) }
  // macOS can end a stream by itself, for instance when other programs start reading the screen. Its last picture is old by then.
  func stream(_ s: SCStream, didStopWithError e: Error) { c.withLock { for i in slots.indices where slots[i].stream === s { slots[i].buf = nil; slots[i].at = 0 } } }
  private var tried = -1e9
  // No picture: wait a moment for the first one, then start reading the screen anew, at most every five seconds.
  func ensure(_ pid: pid_t?) { if latest != nil { return }; if let pid { show(pid) }; if next(after: c.withLock({ since }), wait: 400), latest != nil { return }; guard ms() - tried > 5000 else { _ = next(after: 0, wait: 1500); return }; tried = ms(); again(); _ = next(after: 0, wait: 800) }
  // Shows only this app's windows (0: everything). Until the streams really show it there is no picture at all, so nobody reads another app's windows by mistake.
  // hiding: windows of that app to leave out of its picture; nil keeps what was asked for that app before.
  func show(_ pid: pid_t, hiding: Set<CGWindowID>? = nil) { guard on else { return }; var at = 0.0
    c.lock(); if let hiding { hide = hiding } else if want != pid { hide = [] }; want = pid; let h = hide, same = only == pid && applied == hide; c.unlock(); if same { return }
    c.withLock { only = -1; for i in slots.indices { slots[i].buf = nil; slots[i].at = 0 } } // after a change that fails no app counts as shown, so the next call tries again
    sync { let all = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false); let app = all.applications.filter { $0.processID == pid }; if pid != 0 && app.isEmpty { return }
      for s in self.c.withLock({ self.slots }) { if self.c.withLock({ self.want != pid }) { return }; try await s.stream.updateContentFilter(pid == 0 ? SCContentFilter(display: s.display, excludingWindows: []) : SCContentFilter(display: s.display, including: app, exceptingWindows: all.windows.filter { h.contains($0.windowID) })) }
      self.c.withLock { if self.want == pid { at = ms(); if !h.isEmpty || !self.applied.isEmpty { self.since = at }; self.applied = h; self.only = pid } } }
    // A screen that does not move gives the new filter's picture only once, maybe before the last display was changed: better that one than none.
    if c.withLock({ only == pid }), !next(after: at, wait: 400) { c.withLock { if want == pid { since = 0 } } } }
  func forget(_ pid: pid_t) { c.withLock { if only == pid { only = -1 } } }
  // Reads from the display that shows most of this area.
  @discardableResult func aim(_ r: CGRect) -> CGRect { c.lock(); defer { c.unlock() }; if slots.isEmpty { return r }; var best = -1.0; for (i, s) in slots.enumerated() { let z = s.rect.intersection(r), a = z.isNull ? 0 : z.width * z.height; if a > best { best = a; cur = i } }; return slots[cur].rect }
  func stream(_ s: SCStream, didOutputSampleBuffer b: CMSampleBuffer, of t: SCStreamOutputType) {
    guard let p = b.imageBuffer else { return }
    let shown = CMTimeGetSeconds(b.presentationTimeStamp) * 1000
    c.lock(); if let i = slots.firstIndex(where: { $0.stream === s }) { slots[i].buf = p; slots[i].at = shown }; c.broadcast(); c.unlock()
  }
  // The picture, its time and where its top left corner is on the desktop.
  var latest: (CVPixelBuffer, Double, CGPoint)? { c.lock(); defer { c.unlock() }; guard cur < slots.count, only == want else { return nil }; let s = slots[cur]; return s.at >= since ? s.buf.map { ($0, s.at, s.rect.origin) } : nil }
  func next(after t: Double, wait: Double) -> Bool { c.lock(); defer { c.unlock() }; let end = Date(timeIntervalSinceNow: wait / 1000); while !(cur < slots.count && slots[cur].at > t) { if !c.wait(until: end) { return false } }; return true }
}
final class Wait: @unchecked Sendable { private let l = NSLock(); private var v = 0; func put(_ n: Int) { l.withLock { v = n } }; var got: Int { l.withLock { v } } }
func whole(_ b: CVPixelBuffer) -> CGRect { CGRect(x: 0, y: 0, width: CVPixelBufferGetWidth(b), height: CVPixelBufferGetHeight(b)) }
let screen = Screen()

// MARK: accessibility
func attr(_ e: AXUIElement, _ n: String) -> AnyObject? { var v: CFTypeRef?; return AXUIElementCopyAttributeValue(e, n as CFString, &v) == .success ? v : nil }
func kids(_ e: AXUIElement) -> [AXUIElement] { (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
struct El { var ax: AXUIElement; var role = "", name = "", value = "", id = ""; var f = CGRect.zero; var on = true, focused = false, selected = false; var depth = 0; var n = 0; var echo = false; var app: pid_t = 0 }
let names = [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute, kAXFocusedAttribute, "AXPlaceholderValue", kAXHelpAttribute, "AXFilename", kAXChildrenAttribute, kAXSubroleAttribute, kAXSelectedAttribute, kAXTitleUIElementAttribute, kAXIdentifierAttribute] as CFArray
func short(_ s: String, _ n: Int = 120) -> String { let t = s.replacingOccurrences(of: "\n", with: "⏎"); return t.count > n ? String(t.prefix(n)) + "…" : t }
// Of two that read the same, an input by name means neither.
func alike(_ a: El, _ b: El) -> Bool { a.role == b.role && a.name == b.name && a.value == b.value && a.on == b.on }
func several(_ q: String, _ n: Int) -> Fail { Fail(m: "\(n) things read \"\(short(q, 60))\", so none was used; pick one with near(target, text beside it) or from all()") }
// A date field gives a moment; it is shown the way the field shows it, in the time of this Mac.
let day: DateFormatter = { let f = DateFormatter(); f.locale = Locale(identifier: "en_US_POSIX"); f.dateFormat = "yyyy-MM-dd HH:mm"; return f }()
// While a part of such a field is blank the page has no value, but the moment reported is filled in with today or now.
// A blank number reads 0 and blank AM or PM reads -1, so every number has to be a part of the moment.
func unfinished(_ children: [AXUIElement], _ moment: Date) -> Bool {
  var numbers: [Int] = [], left = children, depth = 0
  while !left.isEmpty, depth < 5 { var next: [AXUIElement] = []; depth += 1
    for x in left { guard (attr(x, kAXRoleAttribute) as? String) == "AXIncrementor" else { next += kids(x); continue }
      guard let n = (attr(x, kAXValueAttribute) as? NSNumber)?.intValue else { return true }
      if Int(attr(x, "AXValueDescription") as? String ?? "") != nil { numbers.append(n) } else if n < 0 { return true } }
    left = next }
  let c = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: moment)
  // A time alone is told on the first day of 1970; otherwise the date comes first.
  var parts = c.year == 1970 && c.month == 1 && c.day == 1 ? [c.hour!, c.minute!, c.second!] : [c.year!, c.month!, c.day!, c.hour!, c.minute!, c.second!]
  parts = Array(parts.prefix(numbers.count))
  // A twelve hour clock shows the hour another way, and a week field shows the week in place of the month.
  let other = [c.hour!: (c.hour! + 11) % 12 + 1, c.month!: Calendar(identifier: .iso8601).component(.weekOfYear, from: moment)]
  return numbers.contains { n in guard let i = parts.firstIndex(of: n) ?? parts.firstIndex(where: { other[$0] == n }) else { return true }; parts.remove(at: i); return false }
}
func read(_ e: AXUIElement) -> (El, [AXUIElement]) {
  var out: CFArray?; var el = El(ax: e); guard AXUIElementCopyMultipleAttributeValues(e, names, AXCopyMultipleAttributeOptions(), &out) == .success, let a = out as? [AnyObject], a.count == 16 else { return (el, []) }
  func s(_ i: Int) -> String { a[i] as? String ?? "" }
  el.role = s(0).replacingOccurrences(of: "AX", with: ""); let sub = s(12)
  if sub == "AXSecureTextField" { el.role = "SecureTextField" }; if sub == "AXSearchField" { el.role = "SearchField" }
  if el.role == "Group", sub == "AXApplicationDialog" || sub == "AXApplicationAlertDialog" { el.role = "Dialog" }
  let v = a[3]; if let t = v as? String { el.value = t } else if CFGetTypeID(v) == CFBooleanGetTypeID() || CFGetTypeID(v) == CFNumberGetTypeID() { el.value = "\(v)" } else if CFGetTypeID(v) == CFDateGetTypeID() { el.value = unfinished((a[11] as? [AXUIElement]) ?? [], v as! Date) ? "incomplete, no value yet" : day.string(from: v as! Date) }
  el.name = [s(1), s(2), s(10)].first { !$0.isEmpty } ?? ""
  if el.name.isEmpty, CFGetTypeID(a[14]) == AXUIElementGetTypeID() { let t = a[14] as! AXUIElement; el.name = (attr(t, kAXValueAttribute) as? String) ?? (attr(t, kAXTitleAttribute) as? String) ?? "" }
  if el.name.isEmpty { el.name = [s(8), s(9)].first { !$0.isEmpty } ?? "" }
  if el.name.isEmpty && el.role == "StaticText" { el.name = el.value; el.value = "" }
  el.id = s(15)
  var p = CGPoint.zero, z = CGSize.zero
  if CFGetTypeID(a[4]) == AXValueGetTypeID() { AXValueGetValue(a[4] as! AXValue, .cgPoint, &p) }; if CFGetTypeID(a[5]) == AXValueGetTypeID() { AXValueGetValue(a[5] as! AXValue, .cgSize, &z) }
  // Some apps report a place or size that is not a number while a window is being laid out.
  if ![p.x, p.y, z.width, z.height].allSatisfy({ $0.isFinite && abs($0) < 1e6 }) { p = .zero; z = .zero }
  el.f = CGRect(origin: p, size: z); el.on = (a[6] as? Bool) ?? true; el.focused = (a[7] as? Bool) ?? false; el.selected = (a[13] as? Bool) ?? false
  return (el, (a[11] as? [AXUIElement]) ?? [])
}
// MARK: working behind other windows (CUH_BACK=1)
// The user keeps the front app, the mouse and the keyboard. Events go straight to the target app's queue, and what accessibility can do itself is done without events.
let back = ProcessInfo.processInfo.environment["CUH_BACK"] == "1"
typealias SetSpot = @convention(c) (CGEvent, CGPoint) -> Void
let setSpot: SetSpot? = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation").map { unsafeBitCast($0, to: SetSpot.self) }
func windows(_ pid: pid_t) -> [(id: CGWindowID, layer: Int, f: CGRect)] { ((CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []).compactMap { w in guard w[kCGWindowOwnerPID as String] as? pid_t == pid, let n = w[kCGWindowNumber as String] as? CGWindowID, let b = w[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: b) else { return nil }; return (n, w[kCGWindowLayer as String] as? Int ?? 0, r) } }
// Of several copies running under one name, one with a window on screen: a copy without any may never answer accessibility.
func named(_ same: (String?) -> Bool) -> NSRunningApplication? { let l = NSWorkspace.shared.runningApplications.filter { same($0.localizedName) || same($0.bundleURL?.deletingPathExtension().lastPathComponent) }; return l.first { windows($0.processIdentifier).contains { $0.layer == 0 } } ?? l.first }
// The window number behind an accessibility window.
let axNumber = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow").map { unsafeBitCast($0, to: (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError).self) }
// When a process began: a process number that comes back belongs to another process with another time.
func started(_ p: pid_t) -> UInt64 { var i = proc_bsdinfo(); let n = Int32(MemoryLayout<proc_bsdinfo>.size); return proc_pidinfo(p, PROC_PIDTBSDINFO, 0, &i, n) == n ? i.pbi_start_tvsec * 1_000_000 + i.pbi_start_tvusec : 0 }
// The session clock also counts input that a remote screen puts in for the user; what this helper sends to one app is on neither clock.
func real(_ t: [CGEventType], _ within: Double) -> Bool { t.contains { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) * 1000 < within } }
// When the user last held Command or Control or pressed Return. A person changes apps with a click, a shortcut or Return in a launcher; plain typing goes on in their own app and says nothing about the front.
// A program that posts a shortcut can leave the key held in the session for hours, so a held key counts only shortly after a key went down or up.
var choseAt = -1e9
func watchUser() { Thread.detachNewThread { while true { if !CGEventSource.flagsState(.combinedSessionState).isDisjoint(with: [.maskCommand, .maskControl]) || CGEventSource.keyState(.combinedSessionState, key: 36) || CGEventSource.keyState(.combinedSessionState, key: 76), real([.flagsChanged, .keyDown], 10000) { choseAt = ms() }; usleep(20000) } } }
typealias Record = @convention(c) (UnsafeMutableRawPointer, UnsafeMutableRawPointer) -> Int32
typealias Serial = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Int32
let frontPsn = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_SLPSGetFrontProcess").map { unsafeBitCast($0, to: (@convention(c) (UnsafeMutablePointer<UInt32>) -> Int32).self) }, psnPid = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "GetProcessPID").map { unsafeBitCast($0, to: (@convention(c) (UnsafeMutablePointer<UInt32>, UnsafeMutablePointer<pid_t>) -> Int32).self) }
let record = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "SLPSPostEventRecordTo").map { unsafeBitCast($0, to: Record.self) }, serial = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "GetProcessForPID").map { unsafeBitCast($0, to: Serial.self) }
typealias Stop = @convention(c) (JSContextRef?, UnsafeMutableRawPointer?) -> Bool
let limitScript = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "JSContextGroupSetExecutionTimeLimit").map { unsafeBitCast($0, to: (@convention(c) (JSContextGroupRef, Double, Stop?, UnsafeMutableRawPointer?) -> Void).self) }
final class UI {
  // The app the program works in: the one in front, or in back mode the one it opened last.
  // Back mode has no app until the program names one, and none again when that app has quit: the front app is the user's and is never a substitute.
  func target() -> pid_t { if !back || fixed != 0 { return front() }; guard pid != 0, NSRunningApplication(processIdentifier: pid)?.isTerminated == false else { return 0 }
    // Another process under the same number is not the app that was worked in.
    if let b = born[pid], b != started(pid) { forget(pid); return 0 }; return pid }
  var born: [pid_t: UInt64] = [:] // the start of each process that something here is kept of: seen, held elements, window numbers
  func meet(_ p: pid_t) { if p == 0 { return }; let s = started(p); if let b = born[p], b != s { forget(p) }; born[p] = s }
  func forget(_ p: pid_t) { seen[p] = nil; held = held.filter { $0.value.app != p }; picked = []; entered = []; asked = nil; blank = nil; aside = []; veiled = []; woken[p] = nil; screen.forget(p)
    if p == pid { held0 = nil; spot = nil }; if menuKeys.0 == p { menuKeys = (0, []) }; if told.pid == p { told = (0, 0) }; if launched == p { launched = 0 }; if user == p { user = 0 }; if taken == p { taken = 0 }; if from?.pid == p { from?.pid = 0 }
    runner.words[p] = nil; if runner.drawn == p { runner.drawn = 0 } }
  var held0: (id: CGWindowID, layer: Int, f: CGRect)? // the window a drag started in gets the whole drag
  func send(_ e: CGEvent) { guard back && !up else { posted = ms(); e.post(tap: .cghidEventTap); letGo(e); return }
    // An event names its window; without that the app drops it (51 is the window number AppKit reads, seen in events AppKit makes itself).
    let l = windows(pid), keys = [.keyDown, .keyUp, .flagsChanged].contains(e.type); let w = keys ? l.first { $0.layer == 0 } ?? l.first : (held0 ?? l.first { $0.f.contains(e.location) })
    if keys, let w, let (p, n) = panelHost(w.f) { e.setIntegerValueField(CGEventField(rawValue: 51)!, value: Int64(n)); e.timestamp = CGEventTimestamp(DispatchTime.now().uptimeNanoseconds); e.postToPid(p); return }
    if let w { e.setIntegerValueField(CGEventField(rawValue: 51)!, value: Int64(w.id)); if !keys { e.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(w.id)); e.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(w.id)); setSpot?(e, CGPoint(x: e.location.x - w.f.minX, y: e.location.y - w.f.minY)) } }
    if e.type == .leftMouseDown || e.type == .rightMouseDown { held0 = w } else if e.type == .leftMouseUp || e.type == .rightMouseUp { held0 = nil }
    e.timestamp = CGEventTimestamp(DispatchTime.now().uptimeNanoseconds)
    e.postToPid(pid) }
  // An event posted for the whole session leaves the modifiers it carried held, also after the key or button went up: the user's next click would be a Command click.
  func letGo(_ e: CGEvent) { guard [.keyUp, .leftMouseUp, .rightMouseUp].contains(e.type), !e.flags.intersection([.maskCommand, .maskShift, .maskAlternate, .maskControl]).subtracting(holding).isEmpty, let k = CGEvent(keyboardEventSource: src, virtualKey: 55, keyDown: false) else { return }; k.flags = holding; k.post(tap: .cghidEventTap) }
  // The modifiers the program holds with keyDown() go with every key and pointer event until keyUp().
  var holding: CGEventFlags { down.values.reduce(into: []) { $0.formUnion($1) } }
  // The open and save panels of macOS are drawn by a process of their own. Keys sent to the app are lost there; they go to the panel window of that process that has the size of the app's top window.
  func panelHost(_ top: CGRect) -> (pid_t, CGWindowID)? { guard panel("save-panel") != nil || panel("open-panel") != nil || panel("GoToWindow") != nil else { return nil }; var best: (pid_t, CGWindowID)?
    for w in (CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]]) ?? [] { guard let p = w[kCGWindowOwnerPID as String] as? pid_t, p != pid, let n = w[kCGWindowNumber as String] as? CGWindowID, n > (best?.1 ?? 0), let b = w[kCGWindowBounds as String] as? NSDictionary, let f = CGRect(dictionaryRepresentation: b), f.size == top.size else { continue }
      var path = [CChar](repeating: 0, count: 4096); if proc_pidpath(p, &path, 4096) > 0, String(cString: path).contains("openAndSavePanelService") { best = (p, n) } }
    return best }
  // An app behind others has no main window in its own eyes, so Save, Paste and most of its menus are off. This tells that app alone that it is active with its top window; the front app, the pointer and the user's keys stay where they are. The records are the ones yabai (MIT) sends to focus a window without raising it.
  var told: (pid: pid_t, id: CGWindowID) = (0, 0)
  func tell(_ p: pid_t, _ w: CGWindowID, _ on: Bool) { var n: [UInt32] = [0, 0]; guard let record, serial?(p, &n) == 0 else { return }
    func post(_ kind: UInt8, _ f: (inout [UInt8]) -> Void) { var b = [UInt8](repeating: 0, count: 0xf8); b[4] = 0xf8; b[8] = kind; withUnsafeBytes(of: w) { for i in 0..<4 { b[0x3c + i] = $0[i] } }; f(&b); _ = record(&n, &b) }
    post(0x0d) { $0[0x8a] = on ? 1 : 2 }; if on { for k in [UInt8(1), 2] { post(k) { $0[0x3a] = 0x10; for i in 0x20..<0x30 { $0[i] = 0xff } } } } }
  func lead() { guard back, !up, fixed == 0, pid != 0, front() != pid, let w = windows(pid).first(where: { $0.layer == 0 })?.id, told != (pid, w) else { return }; if told.pid != pid { rest() }; tell(pid, w, true); told = (pid, w); usleep(40000) }
  func rest() { if told.pid != 0, front() != told.pid { tell(told.pid, told.id, false) }; told = (0, 0) }
  // Input behind other windows needs a window of the app that takes it; where there is none the app comes to the front.
  func reach(_ p: CGPoint? = nil) throws { guard back, !up else { return }; let l = windows(pid); if l.isEmpty || p.map({ q in !l.contains { $0.f.contains(q) } }) == true { try rise(); return }; lead() }
  // Back mode: when our action made an app come to the front, the front goes back to the user's app. When the user takes the target app, the program waits until they leave it and is then dropped: they may have changed things.
  var user: pid_t = 0, taken: pid_t = 0, opening: String? // taken: the app the user took, also after the program has gone on to another
  var used = false // the user has had the app since the model last got the window
  // Set where the program is cut for good. Every check after it fails again, also where the first error was swallowed.
  var halted: Fail?
  func halt(_ m: String, _ kind: String) -> Fail { let f = Fail(m: m, halt: kind); halted = f; return f }
  func dropped() -> Fail { used = false; return halt("stopped: the user used \(NSRunningApplication(processIdentifier: pid)?.localizedName ?? "the app") while you were working in it, so the rest was not done", "user") }
  // wait: false only looks, for the moments when no program is running.
  func keepBehind(wait: Bool = true) throws { if up { return }; let f = front(); if f == 0 { return }; if user == 0 { user = f }
    if wait, used, f != pid, f != taken { throw dropped() }
    if taken != 0 { if f == taken { if wait, f == pid { try away() }; return }; let was = taken; taken = 0; if f != pid { user = f; return }; user = was }
    if f == user { return }
    let app = NSRunningApplication(processIdentifier: f), ours = f == pid || (opening != nil && app?.bundleIdentifier == opening)
    if !ours, app?.activationPolicy != .regular { return } // a password or permission window: it is the user's, and the user's app comes back after it
    // The target app can come up long after the last step (an export ends, a timer fires). Without a click, shortcut or Return of the user it did that by itself.
    let near = 2500.0
    if ours || ms() - opens < near, ms() - choseAt > near, !real(ours ? [.leftMouseDown, .rightMouseDown] : [.leftMouseDown, .rightMouseDown, .keyDown], near) {
      told = (0, 0); AXUIElementSetAttributeValue(AXUIElementCreateApplication(user), kAXFrontmostAttribute as CFString, kCFBooleanTrue); var end = ms() + 600; while front() != user, ms() < end { usleep(10000) }; if front() == user { return }
      NSRunningApplication(processIdentifier: user)?.activate(options: []); end = ms() + 600; while front() != user, ms() < end { usleep(10000) }; if front() == user { return } }
    if !ours { user = f; return }
    taken = f; used = true; release(); if wait { try away() } }
  func away() throws { try patiently("the user is using \(NSRunningApplication(processIdentifier: pid)?.localizedName ?? "the app")") { front() != pid }; taken = 0; user = front(); throw dropped() }
  // Waits for the user without using up the time of the program. The desktop is told that the helper is alive.
  // A minute at most: the call then comes back and says why, and the model decides whether to go on waiting.
  func patiently(_ why: String, _ ready: () -> Bool) throws { let t = ms(), end = t + max(0, min(spare, 60000)); var told = t - 5000; defer { let d = ms() - t; spare -= d; deadline += d }
    while !ready() { if aborted { throw Fail(m: "stopped") }; if ms() > end { throw ui.halt(why + ", so nothing more was done for now; call again to go on", "user") }; if ms() - told > 5000 { told = ms(); emit(["ev": "waiting"]) }; usleep(100000) } }
  // The app in front with the real pointer and keys, for what it does not take behind other windows. It lasts until the program ends.
  var up = false, from: (pid: pid_t, at: CGPoint)?
  func activate(_ p: pid_t) { let a = AXUIElementCreateApplication(p); AXUIElementSetAttributeValue(a, kAXFrontmostAttribute as CFString, kCFBooleanTrue); var end = ms() + 600; while front() != p, ms() < end { usleep(10000) }; if front() == p { return }; NSRunningApplication(processIdentifier: p)?.activate(options: []); end = ms() + 600; while front() != p, ms() < end { usleep(10000) } }
  func bring() { AXUIElementSetAttributeValue(ax, kAXHiddenAttribute as CFString, kCFBooleanFalse); if let w = window() { AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanFalse); AXUIElementPerformAction(w, kAXRaiseAction as CFString) }; activate(pid) }
  // Becoming the active app closes a popover opened behind (the tag list of a Finder window): a point taken from it would then land on what is under it.
  // The window list shows the closing sooner than accessibility does, and accessibility tells a popover from a dialog that was closing anyway.
  // The user's keys, buttons, pointer and wheel in the last 1.5 s. What this helper posted to the session is on the same clock, so only input after its last post counts.
  var posted = -1e9
  func hands() -> Bool { real([.keyDown, .keyUp, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown, .mouseMoved, .leftMouseDragged, .scrollWheel], min(1500, ms() - posted - 30)) }
  // The user is back while the app is in front: what they type must not go on into it. The front is theirs again and the program ends there.
  func giveBack() throws { guard up, carry == 0, down.isEmpty, pressed == nil, hands(), front() == pid else { return }
    sink(); throw halt("the user is typing or using the mouse again, so the front was given back to them and the rest was not done", "user") }
  // Real keys and the real pointer are shared with the user: the app comes to the front only while their hands are off. True when it had to wait for that.
  @discardableResult func rise() throws -> Bool { if up || !back || pid == 0 { return false }
    // Taken before any wait or first try: a popover that closed on the way is still noticed.
    let shown = scan(raw: true).contains { $0.role == "Popover" } ? Set(windows(pid).map { $0.id }) : []; var waited = false
    while true {
      // Meanwhile an app that comes forward by itself does not keep the front, where the user's typing would go into it.
      if hands() { waited = true; try patiently("the user is typing or using the mouse, and the front stays theirs (set(), press(), select() and menu() work behind)") { try? keepBehind(wait: false); return !hands() }; try mine() }
      rest(); from = (front(), CGEvent(source: nil)?.location ?? .zero); up = true; taken = 0; bring(); usleep(150000)
      // The user was back before the app had settled in front: it is theirs again, and the wait starts over.
      if !hands() { break }; waited = true; sink() }
    if front() != pid { let other = NSRunningApplication(processIdentifier: front())?.localizedName; sink(); throw Fail(m: "the app could not be brought to the front\(other.map { " (\($0) stayed in front)" } ?? ""), so the real pointer was not used") }
    let stays = { shown.isSubset(of: windows(self.pid).map { $0.id }) }, end = ms() + (shown.isEmpty ? 0 : 400); while stays(), ms() < end { try pause(20) }
    if !stays() { throw Fail(m: "coming to the front closed the popover that was open over the window, so nothing more was done. Open it again and use it without front(), or call front() before opening it") }
    return waited }
  // An item that says nothing is told by being the same element.
  func kept(_ a: (e: AXUIElement, text: String), _ b: (e: AXUIElement, text: String)) -> Bool { a.text == b.text && (!a.text.allSatisfy(\.isWhitespace) || CFEqual(a.e, b.e)) }
  // A drag is aimed before the front is taken. Where that took a wait, in which the user can scroll a window behind, what lies at its points has to be what lay there.
  func rise(aimed: [(pid_t, CGPoint)]) throws { if up || !back { return }
    // A web page answers with what it last found, so each reading is asked for twice.
    let look = { aimed.map { self.under($0.1, AXUIElementCreateApplication($0.0)) } }, see = { () -> [(e: AXUIElement, text: String)?] in _ = look(); usleep(40000); return look() }, was = see()
    guard try rise() else { return }
    if zip(was, see()).contains(where: { a, b in if let a, let b { return !kept(a, b) }; return a != nil || b != nil }) { throw halt("what the drag was aimed at changed while it waited for the user, so nothing was dragged; look at the window and drag again", "target") } }
  func sink() { guard up else { return }; release(); up = false; guard let u = from else { return }; from = nil
    if front() == pid { if u.pid != 0, u.pid != pid { activate(u.pid) }
      // A pointer the user has since moved stays with them.
      let at = CGEvent(source: nil)?.location ?? u.at; if !hands() || spot.map({ abs($0.x - at.x) < 2 && abs($0.y - at.y) < 2 }) == true { CGWarpMouseCursorPosition(u.at) } }
    user = front() }
  // Another app came in front of ours while it works there. When our own last step brought it, ours comes back; when the user did, the program is dropped once they are quiet.
  func stayUp() throws { if front() == pid { return }; let held = !down.isEmpty || pressed != nil; if held { release() }
    // What this helper posted is on the session's clock too, so only input after its last one is the user's.
    if !held, ms() - opens < 1500, !real([.keyDown, .leftMouseDown, .rightMouseDown], min(1500, ms() - lastInput - 30)) { bring(); return }
    try patiently("the user is using another app") { front() == pid || !real([.keyDown, .leftMouseDown, .rightMouseDown, .mouseMoved, .scrollWheel], 2000) }
    throw ui.halt("another app came in front of the one you work in, so the rest was not done", "user") }
  var asked: AXUIElement?, picked: [El] = [] // what select() took last
  func focus() -> AXUIElement? { let v = attr(back ? ax : AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute).flatMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil }; if back, let a = asked, v == nil || ["AXWindow", "AXApplication"].contains(attr(v!, kAXRoleAttribute) as? String ?? "") { return a }; return v }
  func ask(_ e: AXUIElement) -> Bool { asked = e; return AXUIElementSetAttributeValue(e, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success }
  func can(_ e: AXUIElement, _ action: String) -> Bool { var l: CFArray?; return AXUIElementCopyActionNames(e, &l) == .success && (l as? [String])?.contains(action) == true }
  func act(_ e: AXUIElement, _ action: String) -> Bool { opens = ms(); defer { lastInput = ms() }; return can(e, action) && done(e, action) }
  // No answer in time is not a refusal: the app has the request (a dialog that opens can hold the answer back), so it is never sent a second time.
  // cannotComplete: the app did not answer in time. One that opened a menu or a window, or whose control is gone (the button of a dialog that closed), took the action;
  // otherwise it is not known whether it will, and the program is cut. A first save panel on a busy Mac takes seconds to show, so the
  // evidence is waited for that long; a press that shows some ends the wait at once.
  func done(_ e: AXUIElement, _ action: String) -> Bool { let before = Set(windows(pid).map { $0.id }), r = AXUIElementPerformAction(e, action as CFString); if r == .success || r == .cannotComplete { seen[pid]?.acted = true }; if r == .cannotComplete { let end = ms() + 8000; func quiet() -> Bool { var v: CFTypeRef?; return Set(windows(pid).map { $0.id }).isSubset(of: before) && AXUIElementCopyAttributeValue(e, kAXRoleAttribute as CFString, &v) != .invalidUIElement }; while !aborted, quiet(), ms() < end { usleep(20000) }; if !aborted, quiet() { _ = halt("an action was sent but the app did not confirm it, so nothing more was done; look before doing it again", "uncertain") } }; return r == .success || r == .cannotComplete }
  func put(_ e: AXUIElement, _ n: String, _ v: CFTypeRef) throws -> Bool { let r = AXUIElementSetAttributeValue(e, n as CFString, v); if r == .cannotComplete { throw ui.halt("the app did not answer while text was entered, so nothing more was done; look before entering it again", "uncertain") }; if r == .success { seen[pid]?.acted = true }; return r == .success }
  func at(_ p: CGPoint, _ app: AXUIElement? = nil) -> AXUIElement? { var h: AXUIElement?; return AXUIElementCopyElementAtPosition(app ?? ax, Float(p.x), Float(p.y), &h) == .success ? h : nil }
  // The row or item under a point and what it says, to tell whether something else lies there later. Nil when it cannot be read.
  func under(_ p: CGPoint, _ app: AXUIElement? = nil) -> (e: AXUIElement, text: String)? { guard let h = at(p, app) else { return nil }; let l = chain(h, 4); func of(_ r: String) -> AXUIElement? { l.first { (attr($0, kAXRoleAttribute) as? String) == r } }; let item = of("AXRow") ?? of("AXCell") ?? h
    func said(_ e: AXUIElement, _ d: Int) -> String { let r = read(e); return r.0.name + "\t" + r.0.value + "\n" + (d < 2 ? r.1.prefix(8).map { said($0, d + 1) }.joined() : "") }; return (item, said(item, 0)) }
  // A page can lay a box over an element that accessibility would still press, focus or fill. Out of reach: the middle of an element of a web page
  // is outside the view of that page, or under something else of it. The page answers with what it last found, so it is asked until a later call.
  // With `q`, a click at that point: only what lies there is asked, and nothing is scrolled.
  func covered(_ e: AXUIElement, _ q: CGPoint? = nil) -> Bool { let around = chain(e, 80); guard let page = around.last(where: { (attr($0, kAXRoleAttribute) as? String) == "AXWebArea" }) else { return false }
    // An editor keeps a field of a few pixels under its own drawing to take the keys. Of a large one the part in view is asked about.
    var p = q ?? .zero; if q == nil { let f = read(e).0.f; if f.width < 8 || f.height < 8 { return false }; var view = read(page).0.f; if let w = home(page) { view = view.intersection(read(w).0.f) }; let seen = f.intersection(view); if seen.isEmpty { return true }; p = CGPoint(x: seen.midX, y: seen.midY) }
    let label = attr(e, "AXTitleUIElement"); guard at(p) != nil else { return false }
    for _ in 0..<2 { usleep(40000); guard let h = at(p) else { return false }; let l = chain(h, 80); if !l.contains(where: { CFEqual($0, page) }) || around.contains(where: { CFEqual($0, h) }) || l.contains(where: { x in CFEqual(x, e) || label.map { CFEqual(x, $0) } == true }) { return false } }
    return true }
  // Nothing is sent to what a person could not reach; what is only scrolled out of sight is brought into view first.
  // Chromium cuts the frame of what is scrolled out of sight down to nothing.
  func reachable(_ e: AXUIElement) throws { let f = read(e).0.f; defer { if read(e).0.f.origin != f.origin { seen[pid]?.scrolled = true } }; if f.width < 8 || f.height < 8 { AXUIElementPerformAction(e, "AXScrollToVisible" as CFString); try pause(120) }; if !covered(e) { return }; AXUIElementPerformAction(e, "AXScrollToVisible" as CFString); try pause(120); if covered(e) { throw Fail(m: "something else on the page lies over that element, or it cannot be scrolled into view, so nothing was sent; look at the window") } }
  // A click given in numbers where all that was read there and still stands there lies under something else: the cover may have come since that read,
  // so it is refused until the window was read again. After that the cover is meant, for as long as it lies there.
  func newCover(_ p: CGPoint) -> Bool {
    var there = false, open = false
    for e in pressables.reversed() where e.f.contains(p) { let f = read(e.ax).0.f; if !f.contains(p) || f.width < 8 || f.height < 8 { continue }; if !covered(e.ax, p) { open = true; break }; there = true }
    let key = "\(pid),\(p.x),\(p.y)"; if open || !there { doubted[key] = nil; return false }
    let since = doubted[key] ?? reads; doubted[key] = since; return reads <= since }
  // Behind other windows a click is an action of the thing under the point when it has one; a posted click is only for the rest (canvases, games).
  func quietClick(_ p: CGPoint, _ n: Int, _ b: CGMouseButton) -> Bool { guard let e = at(p) else { return false }; let r = attr(e, kAXRoleAttribute) as? String ?? ""
    let presses = ["AXButton", "AXCheckBox", "AXRadioButton", "AXLink", "AXMenuItem", "AXPopUpButton", "AXMenuButton", "AXDisclosureTriangle", "AXTab"].contains(r)
    // That first answer is from where things are, which a box over them does not change: a real click then lands on the box.
    if b == .right || n == 2 || presses || ["AXTextField", "AXTextArea", "AXComboBox"].contains(r), covered(e, p) { return false }
    if n == 1, b == .left, ["AXTextField", "AXTextArea", "AXComboBox"].contains(r), attr(e, "AXDOMIdentifier") == nil { asked = e }; if b == .right { return act(e, kAXShowMenuAction) }; if n == 2 { return act(e, "AXOpen") }; if n > 2 { return false }
    return presses && act(e, kAXPressAction) }
  // A shortcut is the menu item that carries it. An app that is not in front still accepts the item, while it may drop the keys.
  var menuKeys: (pid_t, [(String, Int, Int, AXUIElement)]) = (0, [])
  func shortcut(_ c: CGKeyCode, _ f: CGEventFlags, _ name: String) -> Bool { lead()
    if menuKeys.0 != pid { var l: [(String, Int, Int, AXUIElement)] = []; let end = ms() + 1500; func go(_ e: AXUIElement, _ d: Int) { if d > 5 || ms() > end { return }; for k in kids(e) { let ch = attr(k, kAXMenuItemCmdCharAttribute) as? String ?? "", v = (attr(k, kAXMenuItemCmdVirtualKeyAttribute) as? NSNumber)?.intValue ?? -1; if !ch.isEmpty || v >= 0 { l.append((ch.lowercased(), v, (attr(k, kAXMenuItemCmdModifiersAttribute) as? NSNumber)?.intValue ?? 0, k)) }; go(k, d + 1) } }
      if let m = attr(ax, kAXMenuBarAttribute) { for k in kids(m as! AXUIElement).dropFirst() { go(k, 0) } }; menuKeys = (ms() > end || l.isEmpty ? 0 : pid, l) }
    let want = (f.contains(.maskShift) ? 1 : 0) | (f.contains(.maskAlternate) ? 2 : 0) | (f.contains(.maskControl) ? 4 : 0) | (f.contains(.maskCommand) ? 0 : 8)
    guard let m = menuKeys.1.first(where: { ($0.0 == name || $0.1 == Int(c)) && $0.2 == want }), (attr(m.3, kAXEnabledAttribute) as? Bool) != false else { return false }; return act(m.3, kAXPressAction) }
  func quietKey(_ c: CGKeyCode, _ f: CGEventFlags, _ name: String) -> Bool { if f == .maskCommand, name == "a", let e = focus(), let n = (attr(e, kAXNumberOfCharactersAttribute) as? NSNumber)?.intValue { var r = CFRange(location: 0, length: n); if AXUIElementSetAttributeValue(e, kAXSelectedTextRangeAttribute as CFString, AXValueCreate(.cfRange, &r)!) == .success { return true } }; if f.contains(.maskCommand) { return (panel("save-panel") == nil && panel("open-panel") == nil && panel("GoToWindow") == nil || f == .maskCommand && ["n", "w", "q", "p", ","].contains(name)) && shortcut(c, f, name) /* a file panel has its own Command keys, except the ones every app has for itself */ }; guard f.isEmpty, c == 36 || c == 53, panel("GoToWindow") == nil, focus().map(id) != "PathTextField", let w = window() else { return false }
    let box = kids(w).last { (attr($0, kAXRoleAttribute) as? String) == "AXSheet" } ?? w; guard c == 53 || (focus().flatMap { attr($0, kAXRoleAttribute) as? String }) != "AXTextArea", let b = attr(box, c == 36 ? kAXDefaultButtonAttribute : kAXCancelButtonAttribute) else { return false }; return act(b as! AXUIElement, kAXPressAction) }
  // Puts text at the cursor of the focused field through accessibility; false when the field does not take it that way.
  // When the app says it took the text, the field is compared with what it must hold now, so the same text is never entered twice.
  func insert(_ s: String) throws -> Bool { guard let e = focus() else { return false }; var ok: DarwinBoolean = false
    // Chromium answers that it took the text and puts nothing in; there the keys enter it.
    if attr(e, "ChromeAXNodeId") != nil { return false }; guard AXUIElementIsAttributeSettable(e, kAXSelectedTextAttribute as CFString, &ok) == .success, ok.boolValue else { return false }
    let b = attr(e, kAXValueAttribute) as? String; var r = CFRange(); let has = attr(e, kAXSelectedTextRangeAttribute).map { CFGetTypeID($0) == AXValueGetTypeID() && AXValueGetValue($0 as! AXValue, .cfRange, &r) } ?? false
    guard try put(e, kAXSelectedTextAttribute, s as CFString) else { return false }; guard let b else { return true }; let n = b as NSString
    if has, r.location >= 0, r.location + r.length <= n.length { if n.replacingCharacters(in: NSRange(location: r.location, length: r.length), with: s) == b { return true } } else if b.contains(s) { return true }
    try shows(e, b); return true }
  // A field can show what it took late, above all on a web page. Text it never shows is not entered again.
  func shows(_ e: AXUIElement, _ b: String) throws { let end = ms() + 1000; while (attr(e, kAXValueAttribute) as? String) == b { if ms() > end { throw halt("the field did not show the text it took, so nothing more was done; look before entering it again", "uncertain") }; usleep(8000) } }
  func fill(_ s: String) throws -> Bool { guard let e = focus(), attr(e, "AXDOMIdentifier") == nil, ["AXTextField", "AXComboBox"].contains(attr(e, kAXRoleAttribute) as? String ?? "") else { return false }; let b = attr(e, kAXValueAttribute) as? String ?? ""; let sel = attr(e, kAXSelectedTextAttribute) as? String ?? ""; let n = b.isEmpty || sel == b ? s : b + s; guard try put(e, kAXValueAttribute, n as CFString) else { return false }; if (attr(e, kAXValueAttribute) as? String) != n { try shows(e, b) }; return true }
  // Electron and Gecko (Firefox) build the element list of a page only when asked. Asked once per app, and put back at the end.
  var woken: [pid_t: String] = [:]
  func wake() { guard pid != 0, woken[pid] == nil, let u = NSRunningApplication(processIdentifier: pid)?.bundleURL else { return }; let has = { FileManager.default.fileExists(atPath: u.path + "/Contents/" + $0) }
    guard let k = has("Frameworks/Electron Framework.framework") ? "AXManualAccessibility" : has("MacOS/XUL") ? "AXEnhancedUserInterface" : nil, (attr(ax, k) as? Bool) != true else { return }
    if AXUIElementSetAttributeValue(ax, k as CFString, kCFBooleanTrue) == .success { woken[pid] = k; usleep(250000) } }
  func sleepAgain() { for (p, k) in woken { AXUIElementSetAttributeValue(AXUIElementCreateApplication(p), k as CFString, kCFBooleanFalse) }; woken = [:] }
  var pid: pid_t = 0; var held: [Int: El] = [:]; var next = 1; var aborted = false; var deadline = 0.0; var sigBefore: [UInt8] = []; var lastInput = 0.0 { willSet { if newValue - lastInput > 60 { sigBefore = sig() }; seen[pid]?.acted = true } }
  // Sparse samples of what the front window shows.
  func sig() -> [UInt8] { guard let (b, _, at) = screen.latest else { return [] }; let f = shown.offsetBy(dx: -at.x, dy: -at.y).intersection(whole(b)).integral; guard f.width > 8, f.height > 8 else { return [] }
    CVPixelBufferLockBaseAddress(b, .readOnly); defer { CVPixelBufferUnlockBaseAddress(b, .readOnly) }; let p = CVPixelBufferGetBaseAddress(b)!.assumingMemoryBound(to: UInt8.self), n = CVPixelBufferGetBytesPerRow(b); var h: [UInt8] = []; h.reserveCapacity(Int(f.width * f.height) / 14)
    for y in stride(from: Int(f.minY), to: Int(f.maxY), by: 3) { for x in stride(from: Int(f.minX) + y % 5, to: Int(f.maxX), by: 5) { h.append(p[y * n + x * 4 + 1]) } }; return h }
  func differ(_ a: [UInt8], _ b: [UInt8]) -> Double { if a.count != b.count { return 1 }; if a.isEmpty { return 0 }; var n = 0; a.withUnsafeBufferPointer { p in b.withUnsafeBufferPointer { q in for i in 0..<p.count where abs(Int(p[i]) - Int(q[i])) > 12 { n += 1 } } }; return Double(n) / Double(a.count) }
  var shown = CGRect.zero
  func check() throws { if aborted { throw Fail(m: "stopped") }
    if let c = halted { throw c }
    try giveBack()
    // The user has had the program's app and is out of it again.
    if used, front() != pid, front() != taken, carry == 0 || front() != carry { throw dropped() }
    let idle = waiting.map { min(spare, ms() - $0) } ?? 0; if ms() > deadline + idle { throw ui.halt("time limit reached: 60 s of work, or 10 minutes of waiting. Go on from here: what say() returned until now is above, and the variables of the program are still there. For something slow use wait(q, ms) or gone(q, ms), and look at something long in several programs of less than a minute", "limit") }
    if waiting != nil, ms() - beat > 5000 { beat = ms(); emit(["ev": "waiting"]) }
    if back, pid != 0 || opening != nil, ms() - seenFront > 80 { seenFront = ms()
      // A program that waits sends nothing, so what it holds down is let go here when the user takes the front.
      if up, !down.isEmpty || pressed != nil, front() != pid, front() != 0, front() != carry { release(); throw ui.halt("another app came in front while a key or button was held down, so it was let go and the rest was not done", "user") }
      try keepBehind(wait: pressed != nil || !down.isEmpty) } }
  // Input goes to the app the program works in. When another app comes to the front and the last action did not ask for that
  // (a click, Return or a shortcut can), the user or another program has taken the screen: stop at once.
  var seenFront = 0.0, opens = 0.0, down: [CGKeyCode: CGEventFlags] = [:]
  // While things are chased the program clicks all the time, so an app that comes to the front then was not asked for.
  var stays = false
  // What was last read of each program: numbers and keys meant for it do not carry over to another window.
  var seen: [pid_t: (window: AXUIElement, size: CGSize, acted: Bool, scrolled: Bool, named: Bool)] = [:]; var launched: pid_t = 0
  // The window an element lies in. A menu or popover counts with the window it hangs on; nil for what lies in no window, such as the menu bar.
  func home(_ e: AXUIElement) -> AXUIElement? { chain(e, 80).first { ["AXWindow", "AXSheet"].contains(attr($0, kAXRoleAttribute) as? String ?? "") } }
  func top() -> AXUIElement? { window().map { home($0) ?? $0 } }
  var reads = 0, doubted: [String: Int] = [:]
  func remember() { reads += 1; if pid != 0, let w = top() { if born[pid] == nil { meet(pid) }; seen[pid] = (w, read(w).0.f.size, false, false, false) } }
  func stray(_ w: AXUIElement) -> String { "the window \"\(attr(w, kAXTitleAttribute) as? String ?? "")\" is not the one you last read, so nothing was sent; look at it first (text(), find)" }
  // Keys and the wheel do not go to a window that came up by itself since the last read; one that came after our own input takes them.
  @discardableResult func keyed() throws -> AXUIElement? { let w = top(); if let s = seen[pid], !s.acted, !s.named, let w, !CFEqual(s.window, w) { throw halt(stray(w), "target") }; return w }
  // A place given in numbers still has to mean what it meant where it was read.
  func meant() throws -> AXUIElement? { let now = top(); guard let s = seen[pid], let w = now else { return now }
    if !CFEqual(s.window, w) { throw Fail(m: stray(w)) }
    if s.scrolled { throw Fail(m: "the window was scrolled since you last read it, so that place may hold something else; look first (text(), find) or name what to use") }
    if !s.acted, read(w).0.f.size != s.size { throw Fail(m: "the window changed its size since you last read it, so nothing was sent; look at it first") }
    return w }
  // Real keys go to whatever has the keyboard: right before they are posted the app's focused window is still the one meant.
  func keys(_ w: AXUIElement?) throws { if back && !up || pid == 0 { return }; let f = front(), k = attr(ax, kAXFocusedWindowAttribute).map { $0 as! AXUIElement }.map { home($0) ?? $0 }
    var other = f != 0 && f != pid; if let w, let k, !CFEqual(w, k) { other = true }; if other { throw Fail(m: "another window would receive it, so nothing was sent") } }
  // A real press or wheel goes to what lies under the point: that has to be in the window meant, or a menu or popover of it.
  // strict: only that very window will do, whichever app it belongs to.
  func own(_ p: CGPoint, _ to: AXUIElement? = nil, strict: Bool = false) throws { if pid == 0 { return }
    // Behind other windows the app itself says which of its windows lies at the point.
    if back && !up { if let h = at(p), let w = home(h), let m = (to ?? window()).flatMap({ home($0) }), !CFEqual(w, m) { throw Fail(m: "another window would receive it, so nothing was sent") }; return }
    let s = AXUIElementCreateSystemWide(); AXUIElementSetMessagingTimeout(s, 0.2); var h: AXUIElement?, o: pid_t = 0
    if AXUIElementCopyElementAtPosition(s, Float(p.x), Float(p.y), &h) == .success, let h, AXUIElementGetPid(h, &o) == .success {
      if let w = home(h) { if let m = (to ?? window()).flatMap({ home($0) }), CFEqual(w, m) { return } } else if o == pid, !strict { return }
      // The open and save panels are drawn by a process of their own.
      var path = [CChar](repeating: 0, count: 4096); if !strict, o != pid, proc_pidpath(o, &path, 4096) > 0, String(cString: path).contains("openAndSavePanelService"), panel("save-panel") != nil || panel("open-panel") != nil || panel("GoToWindow") != nil { return } }
    throw Fail(m: "another window would receive it, so nothing was sent") }
  func mine() throws { try check(); let t = ms(); if up { try stayUp() } else if back, pid != 0 { try keepBehind() }; if back || t - seenFront < 80 || pid == 0 { return }; let from = pid
    while true { let f = front(); if f == pid || f == 0 { seenFront = ms(); return }; if t - opens < 1500, !stays { pid = f; meet(f); seen[f]?.acted = true; seenFront = ms(); return }; if ms() - t > 250 { break }; usleep(15000) }
    let n = { (p: pid_t) in NSRunningApplication(processIdentifier: p)?.localizedName ?? "?" }; release(); throw ui.halt("stopped: another app (\(n(front()))) came to the front of \(n(from)), so someone else may be using the screen", "user") }
  // The first button after typing hands the text over, and what it does may take a moment (a coupon is looked up, a record is saved). The next button waits for that:
  // until the window has changed somewhere else than at that button and the fields just filled in, and is still again, or for 420 ms when nothing shows.
  var typed = false, handed = -1e9, base: [UInt8] = [], filled: [CGRect] = [], skip: [CGRect] = [], moved = false
  func filling(_ r: CGRect) { filled.append(r.insetBy(dx: -24, dy: -24)) }
  func elsewhere(_ a: [UInt8], _ b: [UInt8]) -> Int { guard a.count == b.count, !a.isEmpty, let (buf, _, at) = screen.latest else { return 0 }; let f = shown.offsetBy(dx: -at.x, dy: -at.y).intersection(whole(buf)).integral, no = skip.map { $0.offsetBy(dx: -at.x, dy: -at.y) }; var n = 0, i = 0
    for y in stride(from: Int(f.minY), to: Int(f.maxY), by: 3) { for x in stride(from: Int(f.minX) + y % 5, to: Int(f.maxX), by: 5) { if i < a.count, abs(Int(a[i]) - Int(b[i])) > 12, !no.contains(where: { $0.contains(CGPoint(x: x, y: y)) }) { n += 1 }; i += 1 } }; return n }
  func reacted() throws { var s = base, t = ms(), seen = false; while ms() - handed < 420 { try check(); let n = sig(); if differ(n, s) > 0 { s = n; t = ms(); seen = elsewhere(base, n) >= 8 }; if seen, !moved, ms() - t > 80 { return }; usleep(8000) } }
  // A key or text sent before a dialog has applied what was entered acts on what was there before.
  func after() throws { if ms() - handed < 420 { try reacted() } }
  func turnTo(_ e: El) throws { guard ["Button", "Link", "MenuButton"].contains(e.role) else { return }; if ms() - handed < 420 { try reacted() }; if typed { typed = false; handed = ms(); base = sig(); moved = base.isEmpty || filled.isEmpty; skip = filled + [e.f.insetBy(dx: -6, dy: -6)]; filled = [] } }
  // A click on a place: what is there is not known, so after typing it counts as such a button, with the whole wait.
  func turnToPlace() throws { if ms() - handed < 420 { try reacted() }; if typed { typed = false; handed = ms(); base = []; moved = true; filled = [] } }
  var pressed: CGMouseButton?, pressedFlags: CGEventFlags = [], spot: CGPoint? // a button that is still down, its modifiers, and where the pointer was sent last
  var carry: pid_t = 0 // the app a held drag is taking something into: its coming to the front is ours
  func release() { if carry != 0, pressed != nil { key(53, [], true); key(53, [], false); usleep(50000) } // the drag is cancelled first, so that nothing is dropped where the pointer happens to be
    if let b = pressed, let at = spot { let p = up || !back ? CGEvent(source: nil)?.location ?? at : at; mouse(b == .left ? .leftMouseUp : .rightMouseUp, p, 1, b, pressedFlags) }; pressed = nil; let keys = down; down = [:]; for (c, f) in keys { key(c, UI.modifiers.contains { $0.1 == c } ? [] : f, false) }; held0 = nil }
  // Works in this app from now on.
  func turn(_ p: pid_t) { if back, p == 0 { return }; meet(p); scoped = -1e9; if p != pid { if back { sink(); release() }; asked = nil; held0 = nil; spot = nil; veiled = [] }; pid = p; screen.fresh(); if back { screen.show(p); wake() } }
  // Time a program spends waiting is not work: up to 10 minutes of it are left out of the 60 seconds.
  var waiting: Double?, spare = 0.0, beat = 0.0 // beat: the last sign of life; short waits in a loop add up to one
  func patient<T>(_ f: () throws -> T) rethrows -> T { if waiting != nil { return try f() }; let t = ms(); waiting = t; defer { let d = min(spare, ms() - t); spare -= d; deadline += d; waiting = nil }; return try f() }
  func pause(_ t: Double) throws { let end = ms() + t; while ms() < end { try check(); usleep(useconds_t(min(20, max(0.2, end - ms())) * 1000)) } }
  let fixed = pid_t(ProcessInfo.processInfo.environment["CUH_PID"] ?? "") ?? 0
  func front() -> pid_t { if fixed != 0 { return fixed }
    // An open menu or panel of an app behind others makes it the focused app for accessibility although the user's app is still in front, so back mode asks the window server.
    if back, let frontPsn, let psnPid { var n: [UInt32] = [0, 0], p: pid_t = 0; if frontPsn(&n) == 0, psnPid(&n, &p) == 0, p != 0 { return p } }
    var v: CFTypeRef?; if AXUIElementCopyAttributeValue(AXUIElementCreateSystemWide(), kAXFocusedApplicationAttribute as CFString, &v) == .success { var p: pid_t = 0; AXUIElementGetPid(v as! AXUIElement, &p); if p != 0 { return p } }
    let l = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []; return l.first { ($0[kCGWindowLayer as String] as? Int) == 0 }?[kCGWindowOwnerPID as String] as? pid_t ?? 0 }
  var ax: AXUIElement { let a = AXUIElementCreateApplication(pid); AXUIElementSetMessagingTimeout(a, 2); return a }
  func window() -> AXUIElement? { let a = ax; for n in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] { if let w = attr(a, n) { return (w as! AXUIElement) } }
    // macOS adds its capture indicator to the window list of the app being captured, and an app that never had the focus names neither of the two above.
    return (attr(a, kAXWindowsAttribute) as? [AXUIElement])?.first { !((attr($0, kAXChildrenAttribute) as? [AXUIElement]) ?? []).contains { (attr($0, kAXTitleAttribute) as? String) == "WindowSharingSessionButton" } } }
  func frame() -> CGRect { let w = frame0(); let v = screen.aim(w).intersection(w); let f = v.isNull || v.width < 8 || v.height < 8 ? w : v; shown = f; return f }
  func frame0() -> CGRect { guard var w = window() else { return CGDisplayBounds(CGMainDisplayID()) }; if (attr(w, kAXRoleAttribute) as? String) == "AXSheet", let p = attr(w, kAXParentAttribute) { w = p as! AXUIElement }; return read(w).0.f }
  // MARK: what the picture shows
  // The app's other document windows (and their sheets) are left out of its picture. Dialogs, menus, popovers and lists stay.
  // A window whose number cannot be told for certain stays in.
  var aside: [(w: AXUIElement, id: CGWindowID)] = [], scoped = -1e9
  func others() -> [(w: AXUIElement, id: CGWindowID)] {
    guard var t = window() else { return [] }; for _ in 0..<4 { guard (attr(t, kAXRoleAttribute) as? String) == "AXSheet", let p = attr(t, kAXParentAttribute) else { break }; t = p as! AXUIElement }
    let all = (attr(ax, kAXWindowsAttribute) as? [AXUIElement]) ?? []; var rest = all.filter { !CFEqual($0, t) && (attr($0, kAXSubroleAttribute) as? String) == "AXStandardWindow" }; if rest.isEmpty { return [] }
    rest += rest.flatMap { kids($0).filter { (attr($0, kAXRoleAttribute) as? String) == "AXSheet" } }
    let on = windows(pid)
    return rest.compactMap { (w: AXUIElement) -> (w: AXUIElement, id: CGWindowID)? in var n: CGWindowID = 0; if let f = axNumber, f(w, &n) == .success, n != 0 { return (w, n) }
      let r = read(w).0.f, same = on.filter { $0.f == r }; return same.count == 1 && all.filter({ read($0).0.f == r }).count <= 1 ? (w, same[0].id) : nil } }
  // now: false looks again only now and then, for the loops that read pixels many times a second.
  func scope(_ now: Bool = true) { guard back, pid != 0, now || ms() - scoped > 150 else { return }; scoped = ms(); aside = others(); screen.show(pid, hiding: Set(aside.map { $0.id })) }
  var veiled: [AXUIElement] = [] // the password fields a scan has come across: black in every picture
  var cut = false // the last scan did not reach everything
  func scan(limit: Int = 1500, budget: Double = 700, menus: Bool = true, raw: Bool = false, wide: Int = 200) -> [El] {
    var out: [El] = []; let end = ms() + budget; cut = false; guard let w = window() else { return [] }
    var roots = [w]; if menus { for c in kids(ax) where !CFEqual(c, w) { let r = attr(c, kAXRoleAttribute) as? String ?? ""; if r == "AXMenu" || r == "AXPopover" { roots.insert(c, at: 0) } } }
    func go(_ e: AXUIElement, _ d: Int, _ web: Bool) { if out.count >= limit || ms() > end { cut = true; return }; if d > 40 { return }; var (el, ch) = read(e); el.depth = d; if el.role == "SecureTextField", !veiled.contains(where: { CFEqual($0, e) }) { veiled.append(e) }; let keep = !["Group", "Unknown", "SplitGroup", "ScrollArea", "LayoutArea", "Splitter", "ScrollBar", "ValueIndicator", ""].contains(el.role) || !el.name.isEmpty
      if el.role == "ScrollBar" || el.role == "Splitter" { return }
      if keep { out.append(el) }
      // What a control is made of is left out, but not a popover: an app hangs it under the button that opened it.
      if ["Button", "StaticText", "Image", "CheckBox", "RadioButton"].contains(el.role) { if web { return }; ch = ch.filter { ms() < end && (attr($0, kAXRoleAttribute) as? String) == "AXPopover" } }
      if ch.count > wide { cut = true; ch = Array(ch.prefix(wide)) }; for c in ch { go(c, keep ? d + 1 : d, web || el.role == "WebArea") } }
    for r in roots { go(r, 0, false) }; if raw { return out }; probe(&out); label(&out); pressables = out.filter { UI.pressed.contains($0.role) }; return out }
  // What a person presses or types into, as last read.
  static let pressed: Set<String> = ["Button", "CheckBox", "RadioButton", "Link", "MenuItem", "PopUpButton", "MenuButton", "Tab", "TextField", "TextArea", "SearchField", "SecureTextField", "ComboBox"]
  // find() also polls while the program waits, so what it read counts only once find, near or all hand it over.
  var pressables: [El] = [], lately: [El] = []
  // Web views can keep an outdated element list after the page changes. Where the screen shows something the list does not cover, ask what is at that point.
  func probe(_ l: inout [El]) {
    guard let i = l.firstIndex(where: { $0.role == "WebArea" }) else { return }; scope(false); guard case let win = frame(), let (b, _, at) = screen.latest else { return }; let area = l[i].f.intersection(win).intersection(whole(b).offsetBy(dx: at.x, dy: at.y)).insetBy(dx: 5, dy: 5).integral; guard area.width > 40, area.height > 40 else { return }
    let cw = 12, ch = 8, nx = Int(area.width) / cw, ny = Int(area.height) / ch; var ink = [Bool](repeating: false, count: nx * ny)
    CVPixelBufferLockBaseAddress(b, .readOnly); let p = CVPixelBufferGetBaseAddress(b)!.assumingMemoryBound(to: UInt8.self), bpr = CVPixelBufferGetBytesPerRow(b)
    for y in 0..<ny { for x in 0..<nx { var lo = 255, hi = 0; for dy in stride(from: 0, to: ch, by: 2) { let q = p + (Int(area.minY - at.y) + y * ch + dy) * bpr + (Int(area.minX - at.x) + x * cw) * 4; for dx in stride(from: 0, to: cw, by: 2) { let v = Int(q[dx * 4 + 1]); lo = min(lo, v); hi = max(hi, v) } }; ink[y * nx + x] = hi - lo > 20 } }
    CVPixelBufferUnlockBaseAddress(b, .readOnly)
    func cover(_ f: CGRect) { let g = f.insetBy(dx: -4, dy: -3); let x0 = max(0, Int(g.minX - area.minX) / cw), x1 = min(nx - 1, Int(g.maxX - area.minX) / cw), y0 = max(0, Int(g.minY - area.minY) / ch), y1 = min(ny - 1, Int(g.maxY - area.minY) / ch); if x0 <= x1 && y0 <= y1 { for y in y0...y1 { for x in x0...x1 { ink[y * nx + x] = false } } } }
    let box: Set = ["WebArea", "Window", "Group", "Dialog", "ScrollArea", "List", "Table", "Heading", "Unknown", ""]; for e in l where !box.contains(e.role) { cover(e.f) }
    var add: [El] = []; let t0 = ms(), end = t0 + 180; var hits = 0; let a = ax; defer { if hits > 0 { mark("probe \(hits) hits \(Int(ms() - t0)) ms +\(add.count)") } }
    for y in 0..<ny { for x in 0..<nx where ink[y * nx + x] { if ms() > end { break }; let q = CGPoint(x: area.minX + CGFloat(x * cw + cw / 2), y: area.minY + CGFloat(y * ch + ch / 2)); var h: AXUIElement?; hits += 1
      guard AXUIElementCopyElementAtPosition(a, Float(q.x), Float(q.y), &h) == .success, let h else { ink[y * nx + x] = false; continue }; ink[y * nx + x] = false
      func take(_ h: AXUIElement, _ d: Int) { var (e, ch) = read(h); if e.f.width * e.f.height > area.width * area.height / 3 { return }; if box.contains(e.role) { let f = e.f; for r in [CGRect(x: f.minX, y: f.minY, width: f.width, height: 1), CGRect(x: f.minX, y: f.maxY - 1, width: f.width, height: 1), CGRect(x: f.minX, y: f.minY, width: 1, height: f.height), CGRect(x: f.maxX - 1, y: f.minY, width: 1, height: f.height)] { cover(r) }; if d < 4 { for c in ch.prefix(40) { take(c, d + 1) } }; return }; cover(e.f); e.depth = l[i].depth + 1; if !l.contains(where: { CFEqual($0.ax, h) }) && !add.contains(where: { CFEqual($0.ax, h) }) { add.append(e) } }
      take(h, 0) } }
    l.insert(contentsOf: add, at: min(l.count, (l[(i + 1)...].firstIndex { $0.depth <= l[i].depth } ?? l.count))) }

  // An input without its own label takes the text a person would read as its label: right of a check box, otherwise left of it or just above it.
  func label(_ l: inout [El]) {
    let inputs: Set = ["TextField", "TextArea", "SearchField", "SecureTextField", "ComboBox", "PopUpButton", "CheckBox", "RadioButton", "Slider", "DateField", "TimeField", "DateTimeArea", "Switch", "Incrementor"]
    guard l.contains(where: { $0.name.isEmpty && inputs.contains($0.role) }) else { return }; let texts = l.filter { $0.role == "StaticText" && !$0.name.isEmpty && $0.name.count < 60 }
    for i in l.indices where l[i].name.isEmpty && inputs.contains(l[i].role) { let f = l[i].f; let mark = ["CheckBox", "RadioButton", "Switch"].contains(l[i].role); var best = 1e9
      for t in texts { let g = t.f; var d = 1e9; let row = abs(g.midY - f.midY) < max(8, min(f.height, 40) / 2)
        if mark { if row && g.minX >= f.maxX - 2 { d = g.minX - f.maxX; if d > 40 { continue } } } else if row && g.maxX <= f.minX + 4 { d = f.minX - g.maxX; if d > 200 { continue } } else if g.maxY <= f.minY + 4 && f.minY - g.maxY < 24 && abs(g.minX - f.minX) < 24 { d = 20 + f.minY - g.maxY }
        if d < best { best = d; l[i].name = t.name } } } }

  // Dialogs and sheets in front of the work, each as a line that says what it asks. A page keeps the focus in its dialog, so the way up from the focus finds one that an outdated element list still misses.
  func boxes() -> [AXUIElement] { guard let w = window() else { return [] }; var l: [AXUIElement] = []; let own = attr(w, kAXSubroleAttribute) as? String ?? ""
    if ["AXDialog", "AXSystemDialog"].contains(own) { l.append(w) }; l += scan(menus: false, raw: true).filter { $0.role == "Dialog" || $0.role == "Sheet" }.map { $0.ax }
    var up = focus(); for _ in 0..<30 { guard let u = up else { break }; if read(u).0.role == "Dialog", !l.contains(where: { CFEqual($0, u) }) { l.append(u) }; up = attr(u, kAXParentAttribute).flatMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil } }
    return l }
  func hold(_ e: El) -> El { var e = e; e.n = next; e.app = pid; held[next] = e; next += 1; return e }
  func norm(_ s: String) -> String { s.replacingOccurrences(of: "…", with: "").replacingOccurrences(of: "...", with: "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
  static let roles: Set = ["role", "radio", "tab", "checkbox", "switch", "select", "dropdown", "combobox", "popup", "popupbutton", "input", "textbox", "field", "textfield", "textarea", "searchfield", "securetextfield", "text", "statictext", "button", "radiobutton", "menuitem", "menubutton", "link", "slider", "image", "cell", "row", "column", "window", "sheet", "dialog", "webarea", "heading", "group", "list", "table", "outline", "toolbar", "menu", "menubar", "incrementor", "datefield", "progressindicator", "tabgroup", "disclosuretriangle", "colorwell", "browser", "scrollarea", "popover"]
  // What the page has at the middle of this element right now is the element itself or a part of it.
  func hit(_ e: El) -> Bool { var h: AXUIElement?; guard e.f.width > 0, AXUIElementCopyElementAtPosition(ax, Float(e.f.midX), Float(e.f.midY), &h) == .success, var c = h else { return false }
    for _ in 0..<5 { if CFEqual(c, e.ax) { return true }; guard let p = attr(c, kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() else { return false }; c = p as! AXUIElement }; return false }
  // first: only the best match matters, so an exact match that is really on the page is enough and the slow look behind the list is left out.
  // A field that was just filled in shows the very words that are looked for next (a name typed into a search box, then the row with that name).
  // Such a field, matched by nothing but its content, comes last, and is no match at all for a click.
  var entered: [AXUIElement] = [], wrote: [String] = []
  func find(_ q: String, first: Bool = false, press: Bool = false, full: Bool = false) -> [El] {
    var role = "", t = q; if let i = q.firstIndex(of: ":"), case let k = q[..<i].lowercased(), UI.roles.contains(k.hasPrefix("ax") ? String(k.dropFirst(2)) : k) { role = q[..<i].lowercased(); t = String(q[q.index(after: i)...]) }
    if role == "role" { role = t.trimmingCharacters(in: .whitespaces).lowercased(); t = "" }; if role.hasPrefix("ax") { role.removeFirst(2) }
    let n = norm(t); let text: Set = ["TextField", "TextArea", "SearchField", "SecureTextField", "ComboBox"], pick: Set = ["PopUpButton", "ComboBox", "MenuButton"]
    let also: [String: Set<String>] = ["radio": ["RadioButton"], "tab": ["RadioButton", "Tab"], "checkbox": ["CheckBox", "Switch"], "switch": ["Switch", "CheckBox"], "select": pick, "dropdown": pick, "combobox": pick, "popup": pick, "popupbutton": pick, "input": text, "textbox": text, "field": text, "textfield": text, "textarea": text, "searchfield": text, "text": text.union(["StaticText"])]
    let act: Set = ["Button", "TextField", "TextArea", "CheckBox", "RadioButton", "PopUpButton", "MenuItem", "ComboBox", "SearchField", "MenuButton", "Link", "Slider", "Image", "Cell", "Row", "Tab"]
    func exact(_ l: [El]) -> [El] { l.filter { norm($0.name) == n || norm($0.value) == n || norm($0.id) == n }.sorted { a, b in act.contains(a.role) && !act.contains(b.role) } }
    func echo(_ e: El) -> Bool { role.isEmpty && text.contains(e.role) && !norm(e.name).contains(n) && norm(e.id) != n && (e.focused || entered.contains { CFEqual($0, e.ax) }) }
    func sift(_ l: [El]) -> [El] { let own = l.filter(echo); return own.isEmpty ? l : l.filter { !echo($0) } + (press ? [] : own.map { var e = $0; e.echo = true; return e }) }
    func kind(_ l: [El]) -> [El] { l.filter { role.isEmpty || $0.role.lowercased() == role || also[role]?.contains($0.role) == true } }
    // A list of everything is counted and added up, so it gets the whole window rather than what fits the usual short read.
    var l0 = full ? scan(limit: 6000, budget: 6000, raw: true, wide: 6000) : scan(raw: true); defer { lately = l0.filter { UI.pressed.contains($0.role) } }; if first, !n.isEmpty, l0.contains(where: { $0.role == "WebArea" }) { var k = l0; label(&k); let ex = sift(exact(kind(k))); if let e = ex.first, !echo(e), e.on, hit(e) { return ex } }
    probe(&l0); label(&l0); let l = kind(l0); if n.isEmpty { return l }
    let ex = sift(exact(l))
    if !ex.isEmpty { return ex }; let part = sift(l.filter { norm($0.name).contains(n) || norm($0.value).contains(n) }.sorted { a, b in act.contains(a.role) && !act.contains(b.role) }); if !part.isEmpty || !role.isEmpty { return part }
    let bare = n.hasPrefix("ax") ? String(n.dropFirst(2)) : n; return l0.filter { $0.role.lowercased() == bare } }
  // MARK: which one is meant
  static let acts: Set = ["Button", "TextField", "TextArea", "SecureTextField", "CheckBox", "RadioButton", "PopUpButton", "MenuItem", "ComboBox", "SearchField", "MenuButton", "Link", "Slider", "Image", "Cell", "Row", "Tab", "Switch"], fills: Set = ["TextField", "TextArea", "SecureTextField", "SearchField", "ComboBox", "PopUpButton", "CheckBox", "RadioButton", "Switch", "Slider", "DateField", "TimeField", "DateTimeArea", "Incrementor"]
  // The element and what it lies in, inside out.
  func chain(_ e: AXUIElement, _ n: Int) -> [AXUIElement] { var l = [e]; while l.count < n, let p = attr(l.last!, kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() { l.append(p as! AXUIElement) }; return l }
  // Two entries for one thing: they cover each other, or they are a picture and its caption in one cell.
  func same(_ a: El, _ b: El) -> Bool { if CFEqual(a.ax, b.ax) { return true }; let i = a.f.intersection(b.f); if !i.isNull, i.width * i.height > 0.6 * min(a.f.width * a.f.height, b.f.width * b.f.height) { return true }
    if a.role == b.role { return false }; let p = chain(a.ax, 3).dropFirst(), q = chain(b.ax, 3).dropFirst(); return p.contains { x in q.contains { CFEqual(x, $0) } && !["AXWindow", "AXWebArea", "AXList", "AXTable", "AXOutline", "AXToolbar", "AXSplitGroup", "AXScrollArea"].contains(attr(x, kAXRoleAttribute) as? String ?? "") } }
  // Everything a name can mean in the window, one entry for each thing. Closer matches leave out the others: the exact name, something that can be used, an open menu, the dialog in front.
  func rivals(_ q: String, _ l: [El], fill: Bool = false, off: Bool = false) -> [El] { var n = q; if let i = q.firstIndex(of: ":"), case let k = q[..<i].lowercased(), UI.roles.contains(k.hasPrefix("ax") ? String(k.dropFirst(2)) : k) { n = k == "role" ? "" : String(q[q.index(after: i)...]) }; n = norm(n)
    var c = l.filter { ($0.on || off) && !$0.echo && $0.f.width > 0 && $0.f.height > 0 }; func narrow(_ f: (El) -> Bool) { let k = c.filter(f); if !k.isEmpty { c = k } }
    if !n.isEmpty { narrow { norm($0.name) == n || norm($0.value) == n || norm($0.id) == n } }; if fill { narrow { UI.fills.contains($0.role) } }; narrow { UI.acts.contains($0.role) }; narrow { $0.role == "MenuItem" }
    // A table cell that only holds a button or link of its own name: that is what is meant, and pressing the cell is another thing.
    let holds: (El) -> Bool = { h in h.role == "Cell" && c.contains { ["Button", "Link", "MenuButton", "Tab"].contains($0.role) && $0.name == h.name && self.same(h, $0) } }
    var o: [El] = []; for e in c where !holds(e) && !o.contains(where: { same($0, e) }) { o.append(e); if o.count > 40 { break } }
    if o.count > 1, let d = boxes().last { let k = o.filter { chain($0.ax, 25).contains { CFEqual($0, d) } }; if !k.isEmpty { o = k } }
    return o }
  // The name without its role.
  func word(_ q: String) -> String { guard let i = q.firstIndex(of: ":"), case let k = q[..<i].lowercased(), UI.roles.contains(k.hasPrefix("ax") ? String(k.dropFirst(2)) : k) else { return q }; return k == "role" ? "" : String(q[q.index(after: i)...]) }
  // Of several the one with the shortest name is the closest to what was asked for.
  func best(_ l: [El]) -> El? { l.min { ($0.on ? 0 : 1, ($0.name.isEmpty ? $0.value : $0.name).count) < ($1.on ? 0 : 1, ($1.name.isEmpty ? $1.value : $1.name).count) } }
  // Says which one was taken when the name alone did not settle it, so that a wrong one is seen and put right.
  func taken(_ q: String, _ e: El, _ n: Int, always: Bool = false) -> String? { let w = norm(word(q)); if !always, n < 2, w.isEmpty || norm(e.name) == w || norm(e.value) == w || norm(e.id) == w { return nil }; let by = beside(e); return "\"\(q)\" took \(e.role) \"\(short(e.name.isEmpty ? e.value : e.name, 60))\"" + (by.isEmpty ? "" : " beside \"\(by)\"") + (n > 1 ? " (\(n) things fit)" : "") }
  // The words nearest to an element that are not its own; what stands in the same line comes first, because rows often share one container.
  func beside(_ e: El) -> String {
    for p in chain(e.ax, 6).dropFirst() { var t: [(w: String, row: Bool, d: Double)] = [], n = 0
      func go(_ x: AXUIElement, _ d: Int) { if d > 6 || n > 80 || t.count > 40 { return }
        for c in kids(x) { n += 1; let y = read(c).0, row = abs(y.f.midY - e.f.midY) < max(6, min(y.f.height, e.f.height) / 2)
          for w in [y.name, y.value] where !w.isEmpty && w.count < 80 && norm(w) != norm(e.name) && !["0", "1"].contains(w) && !t.contains(where: { $0.w == w && $0.row == row }) { t.append((w, row, abs(y.f.midX - e.f.midX))) }
          go(c, d + 1) } }
      go(p, 0); let line = t.filter { $0.row }.sorted { $0.d < $1.d }.map { $0.w }, l = line.isEmpty ? t.map { $0.w } : line
      if !l.isEmpty { return short(l.prefix(6).joined(separator: " "), 70) } }
    return "" }
  // The one of several that shares the closest surroundings with a text, or stands in the same line as it. Disabled ones count: the row that is meant may be the one that cannot be used now.
  func near(_ q: String, _ l: [El], _ by: String) throws -> (El, Int) {
    let c = rivals(q, l, off: true), t = find(by).filter { x in x.f.width > 0 && !norm(x.name + x.value).isEmpty }.prefix(12).map { ($0, chain($0.ax, 25)) }
    func level(_ e: El) -> Bool { t.contains { abs($0.0.f.midY - e.f.midY) < max(6, min($0.0.f.height, e.f.height) / 2) } }
    func far(_ own: [AXUIElement]) -> Int { t.compactMap { b in own.firstIndex { x in b.1.contains { CFEqual($0, x) } } }.min() ?? 99 }
    guard let first = c.first else { throw Fail(m: "not found: \(q)") }; if c.count == 1 { return (first, 1) }
    let d = c.map { far(chain($0.ax, 25)) }, least = d.min()!; var k = zip(c, d).filter { $0.1 == least }.map { $0.0 }; if k.count > 1 { let r = k.filter(level); if !r.isEmpty { k = r } }
    let p = best(k)!, twins = k.filter { alike($0, p) }.count; if twins > 1 { throw several(q, twins) }
    return (p, k.count) }
  func line(_ e: El) -> String { let o = frame().origin; return line(e, o) }
  func line(_ e: El, _ o: CGPoint) -> String { String(repeating: " ", count: min(e.depth, 8)) + e.role + (e.name.isEmpty ? "" : " \"\(short(e.name))\"") + (e.value.isEmpty ? "" : " =\(short(e.value, 300))") + " @\(Int(e.f.midX - o.x)),\(Int(e.f.midY - o.y)) \(Int(e.f.width))x\(Int(e.f.height))" + (e.on ? "" : " disabled") + (e.focused ? " focused" : "") + (e.selected ? " selected" : "") }
  func outline(_ max: Int = 160) -> String { let o = frame().origin; let l = scan(limit: max + 1); return l.prefix(max).map { line($0, o) }.joined(separator: "\n") + (l.count > max ? "\n… more" : "") }
  // MARK: input
  let src = CGEventSource(stateID: .hidSystemState)
  func mouse(_ t: CGEventType, _ p: CGPoint, _ n: Int = 1, _ b: CGMouseButton = .left, _ fl: CGEventFlags = []) { moved = true; let e = CGEvent(mouseEventSource: src, mouseType: t, mouseCursorPosition: p, mouseButton: b)!; e.setIntegerValueField(.mouseEventClickState, value: Int64(n)); e.flags = fl.union(holding); lastInput = ms(); spot = p; if t == .leftMouseDown || t == .rightMouseDown { pressed = b; pressedFlags = fl } else if t == .leftMouseUp || t == .rightMouseUp { pressed = nil; released = lastInput }; send(e) }
  func click(_ p: CGPoint, _ n: Int = 1, _ b: CGMouseButton = .left, _ fl: CGEventFlags = [], to: AXUIElement? = nil) throws { try mine(); defer { opens = ms() }; lead(); if back, !up, fl.union(holding).isEmpty { try own(p, to); if quietClick(p, n, b) { return } }; try reach(p); try own(p, to); mouse(.mouseMoved, p); for i in 1...n { mouse(b == .left ? .leftMouseDown : .rightMouseDown, p, i, b, fl); usleep(8000); mouse(b == .left ? .leftMouseUp : .rightMouseUp, p, i, b, fl); if n > 1 { usleep(12000) } } }
  static let codes: [String: CGKeyCode] = ["a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "delete": 51, "backspace": 51, "escape": 53, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126, "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "forwarddelete": 117, "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96]
  static let modifiers: [(CGEventFlags, CGKeyCode)] = [(.maskCommand, 55), (.maskShift, 56), (.maskAlternate, 58), (.maskControl, 59)]
  // alone: keyDown() and keyUp() also take a modifier by itself.
  func chord(_ s: String, alone: Bool = false) throws -> (CGKeyCode, CGEventFlags) { var f: CGEventFlags = []; var k = ""; for p in s.lowercased().split(separator: "+", omittingEmptySubsequences: false).map(String.init) { switch p { case "cmd", "command", "meta": f.insert(.maskCommand); case "shift": f.insert(.maskShift); case "alt", "option", "opt": f.insert(.maskAlternate); case "ctrl", "control": f.insert(.maskControl); default: k = p.hasPrefix("arrow") ? String(p.dropFirst(5)) : p } }
    if alone, k == "", let m = UI.modifiers.first(where: { f.contains($0.0) }) { return (m.1, f) }
    guard let c = UI.codes[k] else { throw Fail(m: "unknown key \(s)") }; return (c, f) }
  func key(_ c: CGKeyCode, _ f: CGEventFlags, _ down: Bool) { let e = CGEvent(keyboardEventSource: src, virtualKey: c, keyDown: down)!; e.flags = f.union(holding); lastInput = ms(); send(e) }
  // An app can still have the keyboard where it was for a moment after a click: keys sent at once go to the field before.
  var released = -1e9
  func clicked() throws { let left = released + 100 - ms(); if left > 0 { try pause(left) } }
  func tap(_ s: String) throws { try clicked(); try mine(); let to = try keyed(); let (c, f) = try chord(s); defer { if c == 36 || f.contains(.maskCommand) { opens = ms() } }; if back, !up, quietKey(c, f, s.lowercased().split(separator: "+").last.map(String.init) ?? "") { usleep(25000); return }; try reach(); try keys(to); key(c, f, true); usleep(6000); key(c, f, false); usleep(f.isEmpty ? 4000 : 25000) }
  // Text typed into a plain window or page goes nowhere: say so instead of letting the program carry on.
  func editable() -> Bool { guard let f = focus() else { return !back }; return !["AXWindow", "AXWebArea", "AXApplication", "AXList", "AXOutline", "AXBrowser"].contains(attr(f, kAXRoleAttribute) as? String ?? "") }
  // soft: the line breaks of a paste must not send what a chat box holds.
  func type(_ s: String, soft: Bool = false) throws { try clicked(); try mine(); typed = true; wrote.append(s); if let f = focus() { filling(read(f).0.f) }; var run: [UniChar] = []
    // A field can take the focus a moment after the key that asks for it.
    let end = ms() + 1200; while !editable() { if ms() > end { if s.count > 2 { throw Fail(m: "no field has the focus; click a field or use set() first") }; break }; try pause(10) }
    var to = try keyed(); lastInput = ms()
    if back, !up, !s.contains("\t"), !s.contains("\n") || focus().flatMap({ attr($0, kAXRoleAttribute) as? String }) == "AXTextArea" { if try insert(s) { return }; if try fill(s) { return } }; try reach()
    var sent = false
    func flush() throws { for i in stride(from: 0, to: run.count, by: 18) { try mine(); if to == nil { to = top() }; try keys(to); let c = Array(run[i..<min(i + 18, run.count)]); for d in [true, false] { let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: d)!; e.flags = []; e.keyboardSetUnicodeString(stringLength: c.count, unicodeString: c); lastInput = ms(); send(e) }; sent = true; usleep(3000) }; run = [] }
    // Behind other windows a web view can drop a bundle of several letters, so there they go one by one.
    do {
      for ch in s { if back, !up { try flush() }; if ch == "\n" { try flush(); try tap(soft ? "shift+return" : "return"); sent = true; to = nil /* what our Return or Tab brought up takes the rest */ } else if ch == "\t" { try flush(); try tap("tab"); sent = true; to = nil } else { run += Array(String(ch).utf16) } }; try flush()
    } catch let f as Fail where sent && f.halt != "user" { throw halt("only a part of the text was entered, so nothing more was done; look before typing again", "uncertain") } }
  // Never touches the shared clipboard: other apps and conversations use it at the same time.
  func paste(_ s: String) throws { try clicked(); try mine(); try keyed(); wrote.append(s)
    if !up, !s.contains("\t"), try insert(s) { return }
    // In a table Return goes to the next row, where Shift+Return would go up.
    try type(s, soft: !s.contains("\t") && focus().flatMap({ attr($0, "ChromeAXNodeId") }) != nil)
  }
  // MARK: a drag into another window
  // The window of any program a title names: the whole title first, then a part of it; never the one the drag starts in.
  // Other programs' window titles are not told: an error names only those programs.
  func into(_ name: String, _ from: AXUIElement?) throws -> (pid: pid_t, w: AXUIElement, title: String, note: String?) {
    var open: [(pid: pid_t, w: AXUIElement, title: String, app: String)] = []; let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy != .prohibited }
    for r in apps.filter({ $0.processIdentifier == pid }) + apps.filter({ $0.processIdentifier != pid }) { try check(); let a = AXUIElementCreateApplication(r.processIdentifier); AXUIElementSetMessagingTimeout(a, 0.3)
      for w in (attr(a, kAXWindowsAttribute) as? [AXUIElement]) ?? [] { AXUIElementSetMessagingTimeout(w, 1); if (attr(w, kAXRoleAttribute) as? String) == "AXWindow" { open.append((r.processIdentifier, w, attr(w, kAXTitleAttribute) as? String ?? "", r.localizedName ?? "?")) } } }
    let source = (from ?? window()).map { chain($0, 80) } ?? [], rest = open.filter { o in !source.contains { CFEqual($0, o.w) } }
    let want = name.lowercased(); var found = rest.filter { $0.title.lowercased() == want }; if found.isEmpty { found = rest.filter { $0.title.lowercased().contains(want) } }
    guard !want.isEmpty, let f = found.first else { let mine = rest.filter { $0.pid == pid }.map { "\"\($0.title)\"" }; var others: [String] = []; for o in rest where o.pid != pid && !others.contains(o.app) { others.append(o.app) }
      throw Fail(m: "no other window \"\(name)\"; other windows of this app: \(mine.isEmpty ? "none" : mine.joined(separator: ", ")); other apps: \(others.isEmpty ? "none" : others.joined(separator: ", "))") }
    let title = f.pid == pid ? f.title : name
    if (attr(f.w, kAXMinimizedAttribute) as? Bool) == true { throw Fail(m: "\"\(title)\" is minimized, so nothing can be dropped into it") }
    let what: String = f.pid == pid ? "\"\(f.title)\"" : "a window of \(f.app)", note: String? = found.count > 1 ? "to: \"\(name)\" took \(what)" : nil
    return (f.pid, f.w, title, note) }
  // With the real pointer: the button goes down in the source window, the other window comes to the front while it is held,
  // and it is let go only where that very window lies under the pointer. rel: places from the corner of that window.
  func cross(_ from: AXUIElement?, _ start: CGPoint, _ dest: (pid: pid_t, w: AXUIElement, title: String, note: String?), _ rel: [CGPoint], _ total: Double, _ button: CGMouseButton, _ fl: CGEventFlags) throws {
    guard down.isEmpty else { throw Fail(m: "keyUp() first: a drag into another window takes keys as mods") }
    func places() throws -> [CGPoint] { let f = read(dest.w).0.f; return try rel.map { (p: CGPoint) -> CGPoint in let q = CGPoint(x: f.minX + p.x, y: f.minY + p.y); if !f.contains(q) { throw Fail(m: "that point is outside \"\(dest.title)\" (\(Int(f.width))x\(Int(f.height)))") }; return q } }
    let aim = try places()
    let home0 = from.flatMap { home($0) } ?? top(), right = button == .right, press: CGEventType = right ? .rightMouseDown : .leftMouseDown, dragging: CGEventType = right ? .rightMouseDragged : .leftMouseDragged, lift: CGEventType = right ? .rightMouseUp : .leftMouseUp
    try rise(aimed: [(pid, start)] + aim.map { (dest.pid, $0) }); defer { leave(dest.pid) }
    try own(start, from); mouse(.mouseMoved, start); usleep(8000); try own(start, from)
    var landed = false
    // Left before the drop: the drag is cancelled over where it started. After a stop or a takeover nothing is raised.
    defer { if !landed, pressed != nil { let f = front()
        if aborted || halted?.halt == "user" || f != pid && f != dest.pid { release() } else {
          if let w = home0 { AXUIElementPerformAction(w, kAXRaiseAction as CFString) }; activate(pid); usleep(150000); mouse(dragging, start, 1, button, fl); usleep(50000)
          if carry != 0 { key(53, [], true); key(53, [], false); usleep(50000) }; mouse(lift, start, 1, button, fl) } }
      carry = 0 }
    mouse(press, start, 1, button, fl); usleep(8000)
    // A drag starts once the pointer has moved a little; only then is the other window brought forward.
    for i in 1...4 { mouse(dragging, CGPoint(x: start.x + CGFloat(i * 4), y: start.y), 1, button, fl); try pause(8) }
    carry = dest.pid; opens = ms()
    AXUIElementSetAttributeValue(AXUIElementCreateApplication(dest.pid), kAXHiddenAttribute as CFString, kCFBooleanFalse); AXUIElementPerformAction(dest.w, kAXRaiseAction as CFString); activate(dest.pid); try pause(150)
    let q = try places(), last = q[q.count - 1], unreachable = Fail(m: "the drop point is not reachable in that window, so the drag was cancelled")
    func over() -> Bool { (try? own(last, dest.w, strict: true)) != nil }
    let end = ms() + 600; while !over() { if ms() > end { throw unreachable }; try pause(20) }
    let path = [CGPoint(x: start.x + 16, y: start.y)] + q, legs = Array(zip(path, path.dropFirst())), steps = legs.map { max(1, Int(hypot($0.1.x - $0.0.x, $0.1.y - $0.0.y) / 12)) }, gap = max(1.2, total / Double(steps.reduce(0, +)))
    for (leg, k) in zip(legs, steps) { let (a, b) = leg; for j in 1...k { let t = CGFloat(j) / CGFloat(k); mouse(dragging, CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t), 1, button, fl); try pause(gap); if pressed == nil { throw halt("the drag was cut off, so nothing more was done; look before doing it again", "uncertain") } }
      usleep(18000); mouse(dragging, b, 1, button, fl); usleep(18000) }
    try check(); if !over() { throw unreachable }
    mouse(lift, last, 1, button, fl); landed = true; opens = ms()
    // The other window takes the drop a moment later.
    try pause(150) }
  // The other window may lie over ours now: the front goes back, so that the next real input raises ours again. After a stop it is not ours to move.
  func leave(_ p: pid_t) { carry = 0; let cut = aborted || halted?.halt == "user"
    if !back { if !cut, front() == p { activate(pid) }; return }
    guard up else { return }; let u = from; up = false; from = nil
    if !cut, let u, front() == p || front() == pid { if u.pid != 0, u.pid != front() { activate(u.pid) }; CGWarpMouseCursorPosition(u.at) }
    user = front() }
  // MARK: standard document windows (every AppKit app shares these panels and their identifiers)
  func id(_ e: AXUIElement) -> String { attr(e, kAXIdentifierAttribute) as? String ?? "" }
  func until(_ t: Double, _ what: String, _ f: () -> Bool) throws { let end = ms() + t; while !f() { try check(); if ms() > end { throw Fail(m: what) }; usleep(12000) } }
  func panel(_ n: String) -> AXUIElement? { for w in ((attr(ax, kAXWindowsAttribute) as? [AXUIElement]) ?? []) + (back ? [window()].compactMap { $0 } : []) { // Firefox names its file sheet only as the focused window
    if id(w) == n { return w }; for c in kids(w) where (attr(c, kAXRoleAttribute) as? String) == "AXSheet" { if id(c) == n { return c }; for d in kids(c) where (attr(d, kAXRoleAttribute) as? String) == "AXSheet" && id(d) == n { return d } } }; return nil }
  // Leaves out the list of files, which takes most of the time and holds none of the fields.
  func inside(_ e: AXUIElement, _ n: String, _ d: Int = 0) -> AXUIElement? { if id(e) == n { return e }; if d > 8 || ["AXBrowser", "AXOutline", "AXList", "AXTable"].contains(attr(e, kAXRoleAttribute) as? String ?? "") { return nil }; for c in kids(e) { if let f = inside(c, n, d + 1) { return f } }; return nil }
  // The field a person would use next has the focus; the rest of the panel is searched now and then.
  func part(_ s: AXUIElement, _ n: String, _ t: Double) throws -> AXUIElement? { let end = ms() + t; var walk = ms() + 60
    while true { try check(); if let f = focus(), id(f) == n { return f }
      if ms() > walk { if let f = inside(s, n) ?? panel("GoToWindow").flatMap({ inside($0, n) }) { return f }; walk = ms() + 60 }; if ms() > end { return nil }; usleep(8000) } }
  func docs() -> [AXUIElement] { ((attr(ax, kAXWindowsAttribute) as? [AXUIElement]) ?? []).filter { id($0) != "open-panel" && (attr($0, kAXSubroleAttribute) as? String) == "AXStandardWindow" } }
  var blank: AXUIElement? // the window newDocument() made and nothing has saved yet
  func newDocument() throws { blank = nil; mark("new"); let old = docs(); mark("docs"); try tap("cmd+n"); var told: [AXUIElement] = [] // a chooser is confirmed once
    try until(8000, "no new document window") { guard let w = window(), id(w) != "open-panel" else { return false }
      let new = !old.contains { CFEqual($0, w) }; guard new else { return false }
      if attr(w, "AXDocument") == nil, attr(w, kAXDefaultButtonAttribute) != nil { if !told.contains(where: { CFEqual($0, w) }) { told.append(w); try? tap("return") }; if halted != nil { return true }; return false } // template chooser: take the default (blank)
      return attr(w, kAXTitleAttribute) as? String != "" }
    try check(); blank = window(); try pause(60); mark("ready") }
  func mark(_ s: String) { if ProcessInfo.processInfo.environment["CUH_MARK"] != nil { FileHandle.standardError.write("  \(Int(ms()) % 1000000) \(s)\n".data(using: .utf8)!) } }
  var coming = 0.0
  func save(_ path: String) throws { mark("save"); let p = NSString(string: path).expandingTildeInPath as NSString; let dir = p.deletingLastPathComponent, name = p.lastPathComponent
    if coming > ms() { let end = coming; while panel("save-panel") == nil, ms() < end { try check(); usleep(12000) } } // the button or menu item just pressed ends in "…": its panel is on the way
    if panel("save-panel") == nil { // Save As leaves the file a document has as it is. A plain save writes it, so only a document without a file takes one: a new one, or the copy the shortcut just made.
      let before = window(), new = before.map { w in attr(w, "AXDocument") == nil && blank.map({ CFEqual($0, w) }) ?? false } ?? false
      try tap(new ? "cmd+s" : "cmd+shift+s")
      if !new { let end = ms() + 3000; while panel("save-panel") == nil, ms() < end { try check(); usleep(12000) }
        if panel("save-panel") == nil, let w = window(), attr(w, "AXDocument") == nil, !(before.map { CFEqual($0, w) } ?? true) { try tap("cmd+s") } } }
    try until(8000, "no save panel and nothing was saved; choose Save As in the menu, then save(path)") { panel("save-panel") != nil }
    guard let s = panel("save-panel") else { throw Fail(m: "no save panel") }
    mark("panel"); guard let f = try part(s, "saveAsNameTextField", 2500) else { throw Fail(m: "no name field") }
    guard let ok = try part(s, "OKButton", 1500) else { throw Fail(m: "no save button") }
    // The files that could be taken for the saved one, as they are before anything is confirmed; nil when the folder cannot be read.
    func files() -> [String: Date]? { guard let l = try? FileManager.default.contentsOfDirectory(atPath: dir) else { return nil }; return Dictionary(uniqueKeysWithValues: l.filter { $0 == name || $0.hasPrefix(name + ".") }.map { ($0, (try? FileManager.default.attributesOfItem(atPath: dir + "/" + $0)[.modificationDate]) as? Date ?? .distantPast) }) }
    let had = dir == "" ? [:] : files(); mark("field"); AXUIElementSetAttributeValue(f, kAXFocusedAttribute as CFString, kCFBooleanTrue); try tap("cmd+a"); try type(name)
    try until(1500, "name not entered") { ((attr(f, kAXValueAttribute) as? String) ?? "").hasPrefix(name) }
    mark("named"); if dir != "" { try tap("cmd+shift+g"); guard let g = try part(s, "PathTextField", 2500) else { throw Fail(m: "no folder field") }
      mark("goto"); AXUIElementSetAttributeValue(g, kAXValueAttribute as CFString, dir as CFString); if (attr(g, kAXValueAttribute) as? String) != dir { try tap("cmd+a"); try type(dir) }; try until(1500, "folder not entered") { (attr(g, kAXValueAttribute) as? String) == dir }
      mark("typed"); try pause(80); try tap("return"); try until(2500, "folder panel stayed open") { attr(g, kAXRoleAttribute) == nil || focus().map(id) != "PathTextField" && inside(s, "PathTextField") == nil && panel("GoToWindow") == nil } }
    blank = nil; mark("folder"); try until(1500, "save button disabled") { (attr(ok, kAXEnabledAttribute) as? Bool) ?? false }
    mark("ok"); AXUIElementPerformAction(ok, kAXPressAction as CFString); try until(3000, "save panel stayed open (maybe asking to replace a file)") { panel("save-panel") == nil }; mark("closed")
    // The panel may close a moment before the file is there; a file anywhere else is not what was asked for.
    if dir != "" { guard let had else { throw Fail(m: "the panel closed, but \(dir) cannot be read, so the file is not confirmed: do not save again, say so") }
      try until(3000, "the panel closed but there is no new \(name) in \(dir)") { files()?.contains { had[$0.key] != $0.value } == true } }; mark("there") }
  // MARK: pixels
  func crop() throws -> (CVPixelBuffer, Double, CGRect, CGPoint) { let w = frame().integral; scope(false); screen.ensure(back ? pid : nil); guard let (b, t, at) = screen.latest else { throw Fail(m: "no picture of this app yet; wait for its window") }; let f = w.offsetBy(dx: -at.x, dy: -at.y).intersection(whole(b)); if f.isNull || f.width < 1 || f.height < 1 { throw Fail(m: "the window is not on any display, so its picture cannot be read") }; return (b, t, f, at) }
  // Every picture that leaves or is read for words comes from here, with password fields blacked out.
  func image() throws -> (CGImage, CGRect, Double) { scope(); func places() -> [CGRect] { veiled.map { read($0).0.f }.filter { !$0.isEmpty } }
    // Their places are read before and after the frame is taken, as a field can move meanwhile.
    let before = places(); let (b, t, f, at) = try crop(); let covered = before + places(); CVPixelBufferLockBaseAddress(b, .readOnly); defer { CVPixelBufferUnlockBaseAddress(b, .readOnly) }; let c = CGContext(data: CVPixelBufferGetBaseAddress(b), width: CVPixelBufferGetWidth(b), height: CVPixelBufferGetHeight(b), bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(b), space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!; let shot = c.makeImage()!.cropping(to: f)!, all = CGRect(x: 0, y: 0, width: shot.width, height: shot.height)
    let black = covered.map { $0.offsetBy(dx: -at.x - f.minX, dy: -at.y - f.minY).integral.intersection(all) }.filter { !$0.isNull && !$0.isEmpty }; if black.isEmpty { return (shot, f, t) }
    // A copy is painted on: the frame itself belongs to the stream.
    let k = CGContext(data: nil, width: shot.width, height: shot.height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!; k.draw(shot, in: all); k.setFillColor(CGColor(gray: 0, alpha: 1))
    for r in black { k.fill(CGRect(x: r.minX, y: all.height - r.maxY, width: r.width, height: r.height)) }; return (k.makeImage()!, f, t) }
  func jpeg() throws -> [String: Any] { var (i, f, _) = try image(); let k = min(1, 1200 / f.width, 1000 / f.height); if k < 1 { let c = CGContext(data: nil, width: Int(f.width * k), height: Int(f.height * k), bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!; c.interpolationQuality = .high; c.draw(i, in: CGRect(x: 0, y: 0, width: c.width, height: c.height)); i = c.makeImage()! }
    return ["data": NSBitmapImageRep(cgImage: i).representation(using: .jpeg, properties: [.compressionFactor: 0.7])!.base64EncodedString(), "type": "image/jpeg", "scale": k, "w": i.width, "h": i.height] }
  // A colour to look for: a value with a tolerance (video and shadows shift colours a little), or a name that stands for every shade people call that.
  struct Tint { var rgb = (0, 0, 0), tol = 0, name = ""
    static let names = ["red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink", "black", "white", "gray"]
    static func family(_ r: Int, _ g: Int, _ b: Int) -> String { let hi = max(r, g, b), lo = min(r, g, b), d = hi - lo; if hi < 45 { return "black" }; if d * 100 < hi * 14 { return hi > 225 ? "white" : "gray" }
      var h = hi == r ? 60 * (g - b) / d : hi == g ? 120 + 60 * (b - r) / d : 240 + 60 * (r - g) / d; if h < 0 { h += 360 }; let strong = d * 100 > hi * 55
      if h < 14 || h >= 346 { return strong ? "red" : "pink" }; if h < 42 { return "orange" }; if h < 68 { return "yellow" }; if h < 165 { return "green" }; if h < 195 { return "cyan" }; if h < 258 { return "blue" }; if h < 292 { return "purple" }; return h < 320 && hi < 170 ? "purple" : "pink" }
    @inline(__always) func has(_ q: UnsafePointer<UInt8>) -> Bool { let r = Int(q[2]), g = Int(q[1]), b = Int(q[0]); return name.isEmpty ? abs(r - rgb.0) <= tol && abs(g - rgb.1) <= tol && abs(b - rgb.2) <= tol : table[(r >> 3) << 10 | (g >> 3) << 5 | b >> 3] }
    var table: [Bool] = []
    init(_ c: (Int, Int, Int), _ t: Int) { rgb = c; tol = t }
    init(_ n: String) { name = n; table = (0..<32768).map { Tint.family(($0 >> 10) << 3 | 4, ($0 >> 5 & 31) << 3 | 4, ($0 & 31) << 3 | 4) == n } } }
  struct Blob { var x = 0.0, y = 0.0, w = 0.0, h = 0.0, n = 0, vx = 0.0, vy = 0.0 }
  func blobs(_ tint: Tint, _ min: Int, _ reg: CGRect?) throws -> ([Blob], Double) {
    let (b, t, f, _) = try crop(); CVPixelBufferLockBaseAddress(b, .readOnly); defer { CVPixelBufferUnlockBaseAddress(b, .readOnly) }
    let base = CVPixelBufferGetBaseAddress(b)!.assumingMemoryBound(to: UInt8.self), bpr = CVPixelBufferGetBytesPerRow(b)
    let r = reg.map { $0.offsetBy(dx: f.minX, dy: f.minY).intersection(f) } ?? f; if r.isEmpty { return ([], t) }; let W = Int(r.width) / 2, H = Int(r.height) / 2, x0 = Int(r.minX), y0 = Int(r.minY); var m = [UInt8](repeating: 0, count: W * H)
    for y in 0..<H { let row = base + (y0 + y * 2) * bpr; for x in 0..<W { if tint.has(row + (x0 + x * 2) * 4) { m[y * W + x] = 1 } } }
    var out: [Blob] = [], st: [Int] = []
    for s in 0..<(W * H) where m[s] == 1 { m[s] = 0; st = [s]; var n = 0, sx = 0, sy = 0, a = W, c = 0, d = H, e = 0
      while let i = st.popLast() { let x = i % W, y = i / W; n += 1; sx += x; sy += y; a = Swift.min(a, x); c = max(c, x); d = Swift.min(d, y); e = max(e, y); if x > 0 && m[i - 1] == 1 { m[i - 1] = 0; st.append(i - 1) }; if x < W - 1 && m[i + 1] == 1 { m[i + 1] = 0; st.append(i + 1) }; if y > 0 && m[i - W] == 1 { m[i - W] = 0; st.append(i - W) }; if y < H - 1 && m[i + W] == 1 { m[i + W] = 0; st.append(i + W) } }
      if n * 4 >= min { out.append(Blob(x: Double(sx) / Double(n) * 2 + 1 + r.minX - f.minX, y: Double(sy) / Double(n) * 2 + 1 + r.minY - f.minY, w: Double(c - a + 1) * 2, h: Double(e - d + 1) * 2, n: n * 4)) } }
    return (out.sorted { $0.n > $1.n }, t) }
  // What moves, whatever it looks like: areas that differ from a frame before and a frame after, with their own colour.
  func grab() throws -> ([UInt32], Int, Int, Double) { let (b, t, f, _) = try crop(); CVPixelBufferLockBaseAddress(b, .readOnly); defer { CVPixelBufferUnlockBaseAddress(b, .readOnly) }
    let base = CVPixelBufferGetBaseAddress(b)!, bpr = CVPixelBufferGetBytesPerRow(b), W = Int(f.width) / 2, H = Int(f.height) / 2, x0 = Int(f.minX), y0 = Int(f.minY); var o = [UInt32](repeating: 0, count: W * H)
    for y in 0..<H { let row = (base + (y0 + y * 2) * bpr).assumingMemoryBound(to: UInt32.self); for x in 0..<W { o[y * W + x] = row[x0 + x * 2] } }; return (o, W, H, t) }
  func moving(_ gap: Double) throws -> [[String: Any]] {
    func later(_ t: Double) throws -> ([UInt32], Int, Int, Double) { var n = t; let end = ms() + gap * 3; while n - t < gap && ms() < end { try check(); if screen.next(after: n, wait: gap) { n = screen.latest!.1 } }; return try grab() }
    let a = try grab(), b = try later(a.3), c = try later(b.3); guard a.1 == b.1, a.2 == b.2, b.1 == c.1, b.2 == c.2 else { return [] }; let W = a.1, H = a.2
    func far(_ p: UInt32, _ q: UInt32) -> Bool { p != q && (abs(Int(p >> 16 & 255) - Int(q >> 16 & 255)) > 24 || abs(Int(p >> 8 & 255) - Int(q >> 8 & 255)) > 24 || abs(Int(p & 255) - Int(q & 255)) > 24) }
    func parts(_ o: [UInt32], _ p: [UInt32], _ q: [UInt32]) -> [(Blob, UInt32)] { var m = [UInt8](repeating: 0, count: W * H); for i in 0..<(W * H) where far(o[i], p[i]) && far(o[i], q[i]) { m[i] = 1 }
      var out: [(Blob, UInt32)] = [], st: [Int] = []
      for s in 0..<(W * H) where m[s] == 1 { m[s] = 0; st = [s]; var n = 0, sx = 0, sy = 0, x0 = W, x1 = 0, y0 = H, y1 = 0; var hist: [UInt32: Int] = [:]
        while let i = st.popLast() { let x = i % W, y = i / W; n += 1; sx += x; sy += y; x0 = min(x0, x); x1 = max(x1, x); y0 = min(y0, y); y1 = max(y1, y); hist[o[i] & 0xffffff, default: 0] += 1
          if x > 0 && m[i - 1] == 1 { m[i - 1] = 0; st.append(i - 1) }; if x < W - 1 && m[i + 1] == 1 { m[i + 1] = 0; st.append(i + 1) }; if y > 0 && m[i - W] == 1 { m[i - W] = 0; st.append(i - W) }; if y < H - 1 && m[i + W] == 1 { m[i + W] = 0; st.append(i + W) } }
        if n >= 12 { out.append((Blob(x: Double(sx) / Double(n) * 2 + 1, y: Double(sy) / Double(n) * 2 + 1, w: Double(x1 - x0 + 1) * 2, h: Double(y1 - y0 + 1) * 2, n: n * 4), hist.max { $0.value < $1.value }!.key)) } }
      return out }
    let was = parts(b.0, a.0, c.0), now = parts(c.0, b.0, a.0), dt = max(1, c.3 - b.3), age = ms() - c.3
    return now.sorted { $0.0.n > $1.0.n }.prefix(40).map { v, k in let near = was.filter { !far($0.1, k) }.min { hypot($0.0.x - v.x, $0.0.y - v.y) < hypot($1.0.x - v.x, $1.0.y - v.y) }?.0; let vx = near.map { (v.x - $0.x) / dt * 1000 } ?? 0, vy = near.map { (v.y - $0.y) / dt * 1000 } ?? 0
      return ["color": String(format: "#%06x", k), "x": v.x + vx * age / 1000, "y": v.y + vy * age / 1000, "w": v.w, "h": v.h, "n": v.n, "vx": vx, "vy": vy] } }
  func near(_ b: CVPixelBuffer, _ p: CGPoint, _ tint: Tint) -> Bool { guard p.x >= 0, p.y >= 0, Int(p.x) < CVPixelBufferGetWidth(b), Int(p.y) < CVPixelBufferGetHeight(b) else { return false }; return tint.has(CVPixelBufferGetBaseAddress(b)!.assumingMemoryBound(to: UInt8.self) + Int(p.y) * CVPixelBufferGetBytesPerRow(b) + Int(p.x) * 4) }
  func track(_ tint: Tint, _ mn: Int, _ reg: CGRect?) throws -> ([Blob], Double) { let (l, t0) = try blobs(tint, mn, reg); var t = t0; while t - t0 < 28 { if !screen.next(after: t, wait: 60) { break }; t = screen.latest!.1 }; var (r, t1) = try blobs(tint, mn, reg); if t1 > t0 { for i in r.indices { if let p = l.min(by: { hypot($0.x - r[i].x, $0.y - r[i].y) < hypot($1.x - r[i].x, $1.y - r[i].y) }), hypot(p.x - r[i].x, p.y - r[i].y) < 80 { r[i].vx = (r[i].x - p.x) / (t1 - t0) * 1000; r[i].vy = (r[i].y - p.y) / (t1 - t0) * 1000 } } }; return (r, t1) }
  // The close, minimise and zoom buttons of the window belong to its frame, not to what is chased in it (the close button is red). Places are from the corner of the window.
  func rim() -> [CGRect] { guard let w = window() else { return [] }; let o = frame().origin; return ["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"].compactMap { attr(w, $0).map { read($0 as! AXUIElement).0.f.offsetBy(dx: -o.x, dy: -o.y).insetBy(dx: -3, dy: -3) } } }
  // Without a window the frame is the whole display, so a chase ends when its window goes away.
  func stay(_ had: Bool) throws { if had, window() == nil { usleep(50000); if window() == nil { throw Fail(m: "the window being worked in is gone, so nothing more was clicked") } } }
  // Clicks every moving thing of one colour until none is left. Something half covered is left alone until its middle is free.
  func chase(_ tint: Tint, _ mn: Int, _ reg: CGRect?, _ goal: Int, _ limit: Double, _ quiet: Double, _ strict: Bool) throws -> [String: Any] { stays = true; defer { stays = false }; let start = ms(), had = window() != nil, rim = rim(); var n = 0, most = 0, last = start, left = 0; var hits: [(Blob, Double)] = []
    while ms() - start < limit, n < goal { try mine(); try stay(had); let (all, t) = try track(tint, mn, reg), l = all.filter { v in !rim.contains { $0.contains(CGPoint(x: v.x, y: v.y)) } }; left = l.count; most = max(most, left); if l.isEmpty { if ms() - last > (most == 0 ? max(quiet, 3000) : quiet) { break }; _ = screen.next(after: t, wait: 40); continue }; last = ms(); if goal == .max, n >= max(20, most * 4) { break }
      let o = frame(); guard let (b, _, at) = screen.latest else { continue }; var ready: [Blob] = []; CVPixelBufferLockBaseAddress(b, .readOnly)
      let ox: Double = o.minX - at.x, oy: Double = o.minY - at.y; for v in l { let k: Double = min(v.w, v.h) * 0.2, cx: Double = ox + v.x, cy: Double = oy + v.y; let ps: [CGPoint] = [CGPoint(x: cx, y: cy), CGPoint(x: cx + k, y: cy), CGPoint(x: cx - k, y: cy), CGPoint(x: cx, y: cy + k), CGPoint(x: cx, y: cy - k)]; if ps.allSatisfy({ near(b, $0, tint) }) { ready.append(v) } }; CVPixelBufferUnlockBaseAddress(b, .readOnly)
      hits = hits.filter { ms() - $0.1 < 150 }; ready = ready.filter { v in !hits.contains { h, at in hypot(h.x + h.vx * (t - at) / 1000 - v.x, h.y + h.vy * (t - at) / 1000 - v.y) < max(16, min(v.w, v.h) * 0.6) } }
      if ready.isEmpty { _ = screen.next(after: t, wait: 40); continue }
      for v in ready.prefix(min(3, goal - n)) { let age = ms() - t + 6; var p = v; p.x += v.vx * age / 1000; p.y += v.vy * age / 1000; if p.x < 2 || p.y < 2 || p.x > o.width - 2 || p.y > o.height - 2 || rim.contains(where: { $0.contains(CGPoint(x: p.x, y: p.y)) }) { continue }; hits.append((p, ms())); try click(CGPoint(x: o.minX + p.x, y: o.minY + p.y)); n += 1 } }
    if strict, most == 0 { throw Fail(m: "nothing of that colour appeared") }; if strict, goal == .max, left > 0 { throw Fail(m: "\(left) of them still there after \(n) clicks") }
    return ["clicks": n, "left": left] }
  // The same for things that carry a word: find the word, read it again up close just before the click, then see whether it went away.
  func chase(_ words: [String], _ reg: CGRect?, _ limit: Double, _ quiet: Double, _ once: Bool, _ strict: Bool) throws -> [String: Any] { stays = true; defer { stays = false }; let start = ms(), had = window() != nil; var todo = words, done: [String] = [], last = start
    func spot(_ w: String, _ l: [(VNRecognizedText, CGRect, CGRect)]) -> CGRect? { for (t, _, g) in l { let s = t.string; guard let r = s.range(of: w, options: [.caseInsensitive]) else { continue }; if r.lowerBound > s.startIndex, s[s.index(before: r.lowerBound)].isLetter { continue }; if r.upperBound < s.endIndex, s[r.upperBound].isLetter { continue }; guard let b = try? t.boundingBox(for: r)?.boundingBox else { continue }; return CGRect(x: g.minX + b.minX * g.width, y: g.minY + (1 - b.maxY) * g.height, width: b.width * g.width, height: b.height * g.height) }; return nil }
    while !todo.isEmpty, ms() - start < limit { try mine(); try stay(had); let (l, t0) = try letters(reg); var any = false
      for w in todo { guard let a = spot(w, l) else { continue }; any = true; var from = a, at = t0, v = CGVector.zero
        for _ in 0..<(once ? 1 : 3) { try mine(); let ahead = (ms() - at) / 1000; let g = from.offsetBy(dx: v.dx * ahead, dy: v.dy * ahead).insetBy(dx: -90, dy: -70); let (m, t1) = try letters(g); guard let c = spot(w, m) else { break }; if t1 - at > 20 { v = CGVector(dx: (c.midX - from.midX) / (t1 - at) * 1000, dy: (c.midY - from.midY) / (t1 - at) * 1000) }; from = c; at = t1
          let o = frame(), age = (ms() - t1 + 6) / 1000; try click(CGPoint(x: o.minX + c.midX + v.dx * age, y: o.minY + c.midY + v.dy * age)); if once { done.append(w); todo.removeAll { $0 == w }; break }
          try pause(50); let (z, t2) = try letters(c.offsetBy(dx: v.dx * (ms() - t1) / 1000, dy: v.dy * (ms() - t1) / 1000).insetBy(dx: -90, dy: -70)); if let q = spot(w, z) { from = q; at = t2 } else { done.append(w); todo.removeAll { $0 == w }; break } } }
      if any { last = ms() } else if ms() - last > quiet { break } }
    if strict, !todo.isEmpty { throw Fail(m: "not found or still there: " + todo.joined(separator: ", ")) }; return ["clicked": done, "left": todo] }
  func letters(_ g: CGRect?) throws -> ([(VNRecognizedText, CGRect, CGRect)], Double) { let (z, _, t) = try image(); let all = CGRect(x: 0, y: 0, width: z.width, height: z.height), g = g?.integral.intersection(all) ?? all; guard g.width > 8, g.height > 8, let i = z.cropping(to: g) else { return ([], t) }; let q = VNRecognizeTextRequest(); q.recognitionLevel = .accurate; q.recognitionLanguages = ["ko-KR", "en-US"]; q.usesLanguageCorrection = false; try VNImageRequestHandler(cgImage: i).perform([q]); return ((q.results ?? []).compactMap { r in r.topCandidates(1).first.map { ($0, r.boundingBox, g) } }, t) }
  // The places where these words stand in the picture, for windows that draw everything themselves. A line that says just this comes before one that says more.
  func written(_ q: String) -> [(t: String, f: CGRect)] { var w = q.trimmingCharacters(in: .whitespacesAndNewlines); if let i = w.firstIndex(of: ":"), UI.roles.contains(w[..<i].lowercased()) { w = String(w[w.index(after: i)...]).trimmingCharacters(in: .whitespaces) }
    let plain = w.allSatisfy { $0.isLetter || $0.isNumber || $0.isWhitespace }, bare = { (s: String) in self.norm(s).filter { plain ? $0.isLetter || $0.isNumber : !$0.isWhitespace } }, n = bare(w); if n.isEmpty { return [] }; var same: [(t: String, f: CGRect)] = [], part = same
    func latin(_ c: Character) -> Bool { c.isASCII && c.isLetter }
    for (t, b, g) in (try? letters(nil))?.0 ?? [] { let s = t.string; func at(_ b: CGRect) -> CGRect { CGRect(x: g.minX + b.minX * g.width, y: g.minY + (1 - b.maxY) * g.height, width: b.width * g.width, height: b.height * g.height) }
      if bare(s) == n { same.append((s, at(b))); continue }
      var from = s.startIndex, seen = false
      while let r = s.range(of: w, options: .caseInsensitive, range: from..<s.endIndex) { seen = true
        let head = r.lowerBound > s.startIndex && latin(s[r.lowerBound]) && latin(s[s.index(before: r.lowerBound)]), tail = r.upperBound < s.endIndex && latin(s[r.upperBound]) && latin(s[s.index(before: r.upperBound)])
        if head || tail { from = s.index(after: r.lowerBound); continue }
        part.append((s, at((try? t.boundingBox(for: r))?.boundingBox ?? b))); break }
      if !seen, w.contains(" "), bare(s).contains(n) { part.append((s, at(b))) } }
    return same.isEmpty ? part : same }
  // The picture of the window on a coarse grid: 24 x 14 tiles with 6 x 6 samples each, one tile after the other.
  func tiles() -> [UInt8] { guard let (b, _, at) = screen.latest else { return [] }; let f = shown.offsetBy(dx: -at.x, dy: -at.y).intersection(whole(b)).integral; guard f.width > 160, f.height > 96 else { return [] }
    CVPixelBufferLockBaseAddress(b, .readOnly); defer { CVPixelBufferUnlockBaseAddress(b, .readOnly) }; let p = CVPixelBufferGetBaseAddress(b)!.assumingMemoryBound(to: UInt8.self), n = CVPixelBufferGetBytesPerRow(b); var o = [UInt8](); o.reserveCapacity(24 * 14 * 36)
    for ty in 0..<14 { for tx in 0..<24 { for i in 0..<36 { let x = Int(f.minX + f.width * (Double(tx * 6 + i % 6) + 0.5) / 144), y = Int(f.minY + f.height * (Double(ty * 6 + i / 6) + 0.5) / 84), q = p + y * n + x * 4; o.append(UInt8((Int(q[0]) + 2 * Int(q[1]) + Int(q[2])) / 4)) } } }; return o }
  // Waits until what the last action set off is over. Many windows are never quite still (a cursor, a figure that breathes, sparks), so what counts is whether motion still begins in new places:
  // a tile that keeps moving or comes and goes all the time belongs to the scene. False when the time was over first.
  func settled(_ limit: Double) throws -> Bool { scope(); screen.ensure(back ? pid : nil); _ = frame(); let n = 24 * 14, few = n / 50, t0 = ms(); var ring = [tiles()], last = [Double](repeating: -1e9, count: n), from = last, starts = [Int](repeating: 0, count: n), moved = false, past: [(Double, Int)] = []
    while ms() - t0 < limit { try pause(60); let p = tiles(), now = ms(); ring.append(p); if ring.count > 4 { ring.removeFirst() }; let o = ring[0]; if p.isEmpty || o.count != p.count { continue }; var young = 0, fresh = 0, wide = 0
      for i in 0..<n { var c = 0; for k in i * 36..<(i + 1) * 36 where abs(Int(o[k]) - Int(p[k])) > 7 { c += 1 }
        if c > 5 { if now - last[i] > 600 { from[i] = now; starts[i] += 1; moved = true }; last[i] = now }; if starts[i] > 2 { continue }
        if now - from[i] < 350 { fresh += 1 }; if now - last[i] < 100 { if now - from[i] < 900 { young += 1 }; if now - from[i] < 3000 { wide += 1 } } }
      // A scene that is alive all over never gets that quiet, but its amount of motion stays about the same.
      past.append((now, max(fresh, young))); while past[0].0 < now - 1500 { past.removeFirst() }; let l = past.map { $0.1 }.sorted(), mid = l[l.count / 2]
      if now - t0 > 1700, wide <= n / 4, mid <= n / 6, Double(l.last!) <= Double(mid) * 1.7 + Double(few) { return true }
      if fresh <= few, young <= few, wide <= n / 4, now - max(t0, lastInput) > (moved ? 400 : 700) { return true } }
    return false }
  func ocr(_ g: CGRect?) throws -> [[String: Any]] { let (z, _, _) = try image(); let g = g?.integral.intersection(CGRect(x: 0, y: 0, width: z.width, height: z.height)) ?? CGRect(x: 0, y: 0, width: z.width, height: z.height); guard g.width > 8, g.height > 8, let i = z.cropping(to: g) else { return [] }; let q = VNRecognizeTextRequest(); q.recognitionLevel = .accurate; q.recognitionLanguages = ["ko-KR", "en-US"]; q.usesLanguageCorrection = false; try VNImageRequestHandler(cgImage: i).perform([q]); let w = Double(i.width), h = Double(i.height)
    return (q.results ?? []).compactMap { r in r.topCandidates(1).first.map { let b = r.boundingBox; return ["text": $0.string, "x": g.minX + b.midX * w, "y": g.minY + (1 - b.midY) * h, "w": b.width * w, "h": b.height * h] } } }
}
let ui = UI()

// MARK: script
final class Answers { let c = NSCondition(); var got: [Int: String] = [:]; var n = 0
  func ask(_ p: String, _ w: [String]?) throws -> String { c.lock(); n += 1; let i = n; c.unlock(); var v: [String: Any] = ["ev": "ask", "id": i, "path": p]; if let w { v["words"] = w }; emit(v); let end = ms() + 20000
    while ms() < end { try ui.check(); c.lock(); if got[i] == nil { _ = c.wait(until: Date(timeIntervalSinceNow: 0.05)) }; let g = got[i]; c.unlock(); if let g { return g } }; throw Fail(m: "no answer about \(p)") }
  func put(_ i: Int, _ t: String) { c.lock(); got[i] = t; c.broadcast(); c.unlock() } }
let answers = Answers()
final class Runner {
  var js = JSContext()!; var pend = "", text = "", dead = false, log: [String] = [], see = false, finished: String?, firstAct: Double?; let q = DispatchQueue(label: "js", qos: .userInteractive); var ran = 0, scriptMs = 0.0
  // The program runs while it is being written. Its clock stands still between statements, or a loop limited by a time noted one line earlier would be over before it starts.
  var idle = 0.0, ended = ms()
  func fail(_ m: String) { js.exception = JSValue(newErrorFromMessage: m, in: js) }
  func obj(_ e: El) -> [String: Any] { let o = ui.frame().origin; let h = ui.hold(e); return ["_e": h.n, "role": e.role, "name": e.name, "value": e.value, "x": e.f.midX - o.x, "y": e.f.midY - o.y, "w": e.f.width, "h": e.f.height, "enabled": e.on, "focused": e.focused, "selected": e.selected] }
  func num(_ v: JSValue?, _ d: Double) -> Double { guard let v, v.isNumber, case let n = v.toDouble(), n.isFinite, abs(n) < 1e9 else { return d }; return n }
  // set() replaces what a field holds, so the words have to name the field, not only stand somewhere inside what it holds.
  func wait(_ s: String, _ t: Double, press: Bool = false, fill: Bool = false) throws -> [El] { let t0 = ms(), end = t0 + t, words = [ui.norm(s), ui.norm(ui.word(s))]; while true { try ui.check(); let l = ui.find(s, first: true, press: press).filter { e in e.on && (!fill || words.contains { $0.isEmpty || ui.norm(e.name).contains($0) || ui.norm(e.value) == $0 || ui.norm(e.id) == $0 || e.role.lowercased() == ($0.hasPrefix("ax") ? String($0.dropFirst(2)) : $0) }) }; if !l.isEmpty { return l }; if ms() > end { throw Fail(m: "not found after \(Int(t)) ms: \(s)") }; usleep(ms() - t0 > 5000 ? 250000 : 30000) } }
  func only(_ q: String, _ l: [El], fill: Bool) throws -> El { let r = ui.rivals(q, l, fill: fill), e = ui.best(r) ?? l[0], twins = r.filter { alike($0, e) }.count; if twins > 1 { throw several(q, twins) }; if let s = ui.taken(q, e, r.count) { log.append(s) }; return e }
  // A window that draws everything itself (a game, a canvas) has next to no elements. What a program names there is looked for in the picture; nil when the elements are the ones to ask.
  func painted() -> Bool { ui.scan(limit: 9, raw: true).count < 9 }
  var drawn: pid_t = 0 // the app whose window the model got last, when it was such a one
  func ink(_ q: String, _ t: Double) throws -> [(t: String, f: CGRect)]? { let t0 = ms(); while true { try ui.check(); guard painted(), ui.find(q, first: true).isEmpty else { return nil }
      // A window that is still being built has few elements for a moment as well.
      if drawn == ui.pid || ms() - t0 > 400 { let l = ui.written(q); if !l.isEmpty { return l }; if ms() - t0 > t { throw Fail(m: "not found after \(Int(t)) ms: \(q). The window has no elements; its picture says: " + short((try? ui.letters(nil))?.0.map { $0.0.string }.joined(separator: " | ") ?? "", 400)) } }; try ui.pause(30) } }
  func mark(_ w: (t: String, f: CGRect)) -> [String: Any] { ["text": w.t, "x": w.f.midX, "y": w.f.midY, "w": w.f.width, "h": w.f.height] }
  func inked(_ q: String) throws -> CGPoint? { guard let l = try ink(q, 1500) else { return nil }; let w = l[0]; ui.remember(); if l.count > 1 || ui.norm(w.t) != ui.norm(ui.word(q)) { log.append("\"\(q)\" took \"\(short(w.t, 60))\" @\(Int(w.f.midX)),\(Int(w.f.midY))" + (l.count > 1 ? " (\(l.count) places)" : "")) }; let o = ui.frame().origin; return CGPoint(x: o.x + w.f.midX, y: o.y + w.f.midY) }
  func el(_ v: JSValue, _ t: Double = 1500, press: Bool = false, fill: Bool = false) throws -> El { if v.isString { let q = v.toString()!, l = try wait(q, t, press: press, fill: fill); ui.remember(); return try only(q, l, fill: fill) }; let n = v.forProperty("_e")!; if n.isNumber, let e = ui.held[Int(n.toInt32())] { return try again(e) }; throw Fail(m: "bad target") }
  // A held element is read again before use: where it was is not where it is after the program moved it.
  func again(_ e: El) throws -> El { let r = read(e.ax).0; if r.role.isEmpty { throw Fail(m: "that element is gone, so nothing was clicked; look at the window") }; var e = e; e.f = r.f; e.value = r.value; e.on = r.on; e.focused = r.focused; e.selected = r.selected; return e }
  // A target given as numbers or a plain point, not by name or by a held element.
  func numbered(_ a: JSValue) -> Bool { !a.isString && (a.isNumber || a.forProperty("_e")?.isUndefined ?? true) }
  var aimed: AXUIElement? // the element the last point was taken from
  func pt(_ a: JSValue, _ b: JSValue?) throws -> CGPoint { let p = try spot(a, b); guard p.x.isFinite, p.y.isFinite, abs(p.x) < 1e6, abs(p.y) < 1e6 else { throw Fail(m: "that point is not a number") }; return p }
  func spot(_ a: JSValue, _ b: JSValue?) throws -> CGPoint { aimed = nil; let o = ui.frame().origin; if a.isNumber { return CGPoint(x: o.x + a.toDouble(), y: o.y + num(b, 0)) }; if a.isString, let p = try inked(a.toString()) { return p }; if !numbered(a) { let e = try el(a); aimed = e.ax; return CGPoint(x: e.f.midX, y: e.f.midY) }; let x = a.forProperty("x")!, y = a.forProperty("y")!; if x.isNumber && y.isNumber { return CGPoint(x: o.x + x.toDouble(), y: o.y + y.toDouble()) }; if a.isArray { return CGPoint(x: o.x + a.atIndex(0).toDouble(), y: o.y + a.atIndex(1).toDouble()) }; throw Fail(m: "bad point") }
  // Back mode: every action is followed by a look at the front app, whatever way it was done. Only these need no app to work in; only the second list leaves the app alone.
  static let bare: Set = ["open", "app", "newDocument", "say", "now", "sleep", "see", "done"], still: Set = ["near", "say", "now", "sleep", "see", "done", "wait", "gone", "settled", "find", "all", "text", "look", "ocr", "color", "frame", "moving", "blobs"]
  // Once cut, every call fails again, which also ends a loop that caught the first one.
  var tried = false, failed = false, began = 0.0
  // The mods option of click() and drag(). A name left unread would turn a copy into a move.
  func mods(_ o: JSValue?) throws -> CGEventFlags { guard let m = o?.forProperty("mods"), !m.isUndefined, !m.isNull, !(m.isString && m.toString() == "") else { return [] }; let names = m.isString ? m.toString()!.lowercased().split(separator: "+", omittingEmptySubsequences: false).map(String.init) : []; if names.isEmpty || !names.allSatisfy(["cmd", "command", "meta", "shift", "alt", "option", "opt", "ctrl", "control"].contains) { throw Fail(m: "mods takes modifier names joined by +, such as \"cmd+shift\"") }; return try ui.chord(m.toString() + "+a").1 }
  // An app that quits under a wait or a failing step ends the program: an empty window is not "gone".
  func appQuit(_ was: pid_t) throws { if was != 0, ui.lastInput < ms() - 3000, ui.pid == was, ui.target() == 0 { throw ui.halt("the app you work in has quit, so the rest was not done", "target") } }
  func def(_ n: String, _ f: @escaping ([JSValue]) throws -> Any?) { let b: @convention(block) () -> Any? = { [unowned self] in if let h = ui.halted { self.fail(h.m); return nil }; if !back { ui.meet(ui.pid) }; let live = ui.pid != 0 && ui.target() != 0 ? ui.pid : 0, from = ms(); do { try ui.check(); if back, !Runner.bare.contains(n), ui.target() == 0 { let m = "no app to work in (none opened yet, or it has quit); use app(name) or open(name)"; throw ui.pid != 0 ? ui.halt(m, "target") : Fail(m: m) }
      let acts = back && !Runner.still.contains(n), was = ui.pid
      // Naming the app that is already worked in changes nothing.
      func same() -> Bool { ["open", "app"].contains(n) && was != 0 && ui.pid == was && ((JSContext.currentArguments()?.count ?? 0) < 2) }
      defer { if ["open", "app", "newDocument"].contains(n), !same(), ui.pid != 0, self.words[ui.pid] == nil || n == "newDocument" || (JSContext.currentArguments()?.count ?? 0) > 1 { self.snap() }; if ui.launched != 0, ui.launched == ui.pid { ui.seen[ui.pid]?.named = true; ui.launched = 0 } }; if acts { try ui.keepBehind(wait: !["open", "app"].contains(n)); ui.opens = ms(); if !["open", "app", "newDocument", "front"].contains(n) { tried = true } }; defer { if acts { ui.opens = ms() }; if !Runner.still.contains(n), !same() { self.acted = ms() } }; let r = try self.call(n, f); if acts { try ui.keepBehind(wait: false) }; if Runner.still.contains(n) { try self.appQuit(live) }; if let c = ui.halted { throw c }; return r
    } catch { let m = (error as? Fail)?.m ?? "\(error)"; if ui.halted == nil { try? self.appQuit(live) }; self.fail(ui.halted?.m ?? m) }; return nil }; js.setObject(b, forKeyedSubscript: n as NSString) }
  // Nobody answers say(). A program that only talks brings the task no further; after three in a row the model is told to end it, after six it ends as not finished.
  static let spoken = try! NSRegularExpression(pattern: "^\\s*say\\(\\s*(\"([^\"\\\\]|\\\\.)*\"|'([^'\\\\]|\\\\.)*'|`[^`$]*`)\\s*\\);?\\s*$")
  var talk = 0, streak = 0, busy = false, waits = false, spoke = false, said = "", before = "", shown = "", fresh = true
  func talked() -> String? { if finished != nil || ui.halted != nil || ui.aborted { return nil }; let l = log.joined(separator: "\n"), idle = spoke && !waits && (!busy || l == before && acted <= shownAt); before = l
    if streak >= 8 { talk += 3 } else if idle { if !see || !fresh { talk += 1 } } else if busy { talk = 0 }
    if talk >= 6 { log.append("ended as not finished: " + short(said, 1000)); return said }
    if talk >= 3 { log.append("You are only talking: say() does not end the task, and nobody answers it. If something could not be done or only the user can decide it, end now with done(\"what is done, what is not, and why\"). Otherwise take the next step") }; return nil }
  // The functions read these arguments without counting them, so a call with fewer would end the helper.
  static let needs: [String: Int] = Dictionary(uniqueKeysWithValues: ["open", "newDocument", "save", "app", "key", "keyDown", "keyUp", "type", "paste", "click", "select", "move", "drag", "scroll", "find", "all", "wait", "gone", "selectText", "press", "focus", "look", "color", "seekColor", "chase", "blobs"].map { ($0, 1) } + [("set", 2)])
  func call(_ n: String, _ f: ([JSValue]) throws -> Any?) throws -> Any? { if n != "say", n != "see" { busy = true; streak = 0 }; if ["sleep", "wait", "gone", "settled", "frame"].contains(n) { waits = true }; if self.firstAct == nil && !["say", "now", "find", "all"].contains(n) { self.firstAct = ms() }
    let a = (JSContext.currentArguments() as? [JSValue]) ?? [], need = Runner.needs[n] ?? 0
    // An undefined value would be typed as the word "undefined".
    if a.prefix(need).filter({ !$0.isUndefined && !$0.isNull }).count < need { throw Fail(m: "\(n)() takes at least \(need) argument\(need > 1 ? "s" : ""), none of them undefined or null") }
    // A second word would be dropped, and the first alone names far more: find("button", "Save") is any button.
    if ["find", "all", "wait", "gone"].contains(n), a.count > 1, a[1].isString { throw Fail(m: "\(n)() takes the role and the name as one string, such as \(n)(\"button:Save\")") }
    // With the option dropped, a drop-down given first would only be pressed open.
    if n == "select", a.count > 1 { throw Fail(m: "select() takes one name or a list of names; to choose an option in a drop-down use set(field, option)") }
    return try staged(stageOf[n] ?? "input") { try f(a) } }
  func press(_ e: El) throws { try ui.turnTo(e); ui.lead(); try ui.reachable(e.ax); let dialog = ((attr(e.ax, kAXTitleAttribute) as? String) ?? "").hasSuffix("…"); defer { ui.lastInput = ms(); if dialog { ui.coming = ms() + 2000 } }; if !ui.done(e.ax, kAXPressAction) { let f = try again(e).f; try ui.click(CGPoint(x: f.midX, y: f.midY), to: e.ax) } }
  func setup() { talk = 0; before = ""; shown = ""; acted = -1; shownAt = -2; words = [:]; ui.wrote = []
    js = JSContext()!; js.exceptionHandler = { c, e in c?.exception = e }
    let open: ([JSValue]) throws -> Any? = { a in
      let app = a[0].toString()!; let path = a.count > 1 && a[1].isString ? NSString(string: a[1].toString()).expandingTildeInPath : nil
      // Asked for a file that is not there, macOS puts up an alert that nobody answers and that covers what comes next.
      if let path, !FileManager.default.fileExists(atPath: path) { throw Fail(m: "there is no \(a[1].toString()!)") }
      let cand = ["/Applications/\(app).app", "/System/Applications/\(app).app", "/System/Applications/Utilities/\(app).app", "/System/Library/CoreServices/\(app).app"].first { FileManager.default.fileExists(atPath: $0) }
      let url: URL; if let c = cand { url = URL(fileURLWithPath: c) } else if let r = named({ $0?.lowercased() == app.lowercased() }), path == nil { if !back { r.activate(options: []) }; ui.turn(r.processIdentifier); try ui.pause(80); return nil } else if let f = NSWorkspace.shared.fullPath(forApplication: app) { url = URL(fileURLWithPath: f) } else { throw Fail(m: "no app \(app)") }
      let cfg = NSWorkspace.OpenConfiguration(); cfg.activates = !back; if back { ui.opening = Bundle(url: url)?.bundleIdentifier }; defer { ui.opening = nil }; let s = DispatchSemaphore(value: 0); var pid: pid_t = 0; var er: Error?
      // Only a program that had no window before is taken to show new ones of its own accord from here on.
      let had = NSWorkspace.shared.runningApplications.contains { $0.bundleURL?.path == url.path && !windows($0.processIdentifier).isEmpty }
      let done: (NSRunningApplication?, Error?) -> Void = { r, e in pid = r?.processIdentifier ?? 0; er = e; s.signal() }
      if let p = path { NSWorkspace.shared.open([URL(fileURLWithPath: p)], withApplicationAt: url, configuration: cfg, completionHandler: done) } else { NSWorkspace.shared.openApplication(at: url, configuration: cfg, completionHandler: done) }
      let late = ms() + 15000; while s.wait(timeout: .now() + 0.05) == .timedOut { if ms() > late { throw Fail(m: "open timed out") }; if back { ui.opens = ms(); try ui.check() } }; if let er { throw Fail(m: er.localizedDescription) }; ui.turn(pid)
      let end = ms() + 6000; let want = path.map { ($0 as NSString).lastPathComponent }
      while ms() < end { if back { ui.opens = ms() }; try ui.check(); if ui.target() == pid, let w = ui.window() { let t = attr(w, kAXTitleAttribute) as? String ?? ""; if want == nil || t.contains((want! as NSString).deletingPathExtension) { if back { screen.show(pid) }; break } }; usleep(15000) }
      // A file opened in a program that was already there: what it came up in is read here, as nothing else reads it.
      if !had { ui.launched = pid } else if path != nil { ui.remember() }; return nil }
    def("open", open)
    def("front") { _ in try ui.rise(); return nil }
    def("newDocument") { a in _ = try open([a[0]]); try ui.newDocument(); return nil }
    def("save") { a in try ui.save(a[0].toString()); return nil }
    def("app") { a in guard let r = named({ $0 == a[0].toString() }) else { throw Fail(m: "not running") }; if back { ui.turn(r.processIdentifier); return nil }; r.activate(options: []); ui.pid = r.processIdentifier; let e = ms() + 1500; while ui.front() != r.processIdentifier && ms() < e { usleep(10000) }; return nil }
    def("key") { a in let n = max(0, Int(self.num(a.count > 1 ? a[1] : nil, 1))); try ui.after(); var sent = 0
      do { while sent < n { try ui.tap(a[0].toString()); sent += 1 } } catch let f as Fail where sent > 0 && !ui.aborted && (f.halt == nil || f.halt == "target") { throw ui.halt("only \(sent) of \(n) were sent, so nothing more was done; look before sending it again", "uncertain") }; return nil }
    // A held modifier is for clicks and drags, and apps read those only from the real pointer and keys.
    def("keyDown") { a in try ui.clicked(); try ui.mine(); let to = try ui.keyed(); let (c, f) = try ui.chord(a[0].toString(), alone: true)
      if UI.modifiers.contains(where: { $0.1 == c }) { try ui.rise(); try ui.reach(); try ui.keys(to); for (m, code) in UI.modifiers where f.contains(m) { ui.down[code] = m; ui.key(code, m, true) } } else { try ui.reach(); try ui.keys(to); ui.down[c] = f; ui.key(c, f, true) }; return nil }
    def("keyUp") { a in let (c, f) = try ui.chord(a[0].toString(), alone: true)
      if UI.modifiers.contains(where: { $0.1 == c }) { for (m, code) in UI.modifiers where f.contains(m) { ui.down[code] = nil; ui.key(code, [], false) } } else { let had = ui.down.removeValue(forKey: c) ?? []; ui.key(c, had.union(f), false) }; return nil }
    def("type") { a in try ui.after(); try ui.type(a[0].toString()); return nil }
    def("paste") { a in try ui.after(); try ui.paste(a[0].toString()); return nil }
    def("click") { a in let o = a.last!.isObject && !a.last!.isArray && a.count > 1 ? a.last! : nil; let fl = try self.mods(o); if let b = o?.forProperty("button"), !b.isUndefined, !b.isNull, !["left", "right"].contains(b.toString()) { throw Fail(m: "click takes button \"left\" or \"right\"") }; let r = o?.forProperty("button")?.toString() == "right"; let ink = a[0].isString ? try self.inked(a[0].toString()) : nil; if ink == nil, o == nil, ui.holding.isEmpty, a[0].isString || !(a[0].forProperty("_e")?.isUndefined ?? true) { let e = try self.el(a[0], press: true); try ui.turnTo(e); try ui.reachable(e.ax); if ["Button", "CheckBox", "RadioButton"].contains(e.role), ui.done(e.ax, kAXPressAction) { ui.lastInput = ms(); return nil }; let f = try self.again(e).f; try ui.click(CGPoint(x: f.midX, y: f.midY), to: e.ax)
      // A web view behind other windows takes the click but may leave the focus where it was.
      if back, ["TextField", "TextArea", "ComboBox"].contains(e.role) { _ = ui.ask(e.ax) }; return nil }
      try ui.turnToPlace(); let w = try self.numbered(a[0]) ? ui.meant() : nil; self.aimed = nil; let at = try ink ?? self.pt(a[0], a.count > 1 ? a[1] : nil); if self.numbered(a[0]), ui.newCover(at) { throw Fail(m: "something on the page lies over what is at that point and may be new since your last read, so nothing was sent; look at the window, then click again if you mean what is on top") }; try ui.click(at, max(1, Int(self.num(o?.forProperty("count"), 1))), r ? .right : .left, fl, to: self.aimed ?? w); return nil }
    // Selects several items of a list or a Finder window: names, or one pattern with *.
    def("select") { a in try ui.mine(); let v = a[0]; let given = v.isArray ? (0..<Int(v.forProperty("length").toInt32())).map { v.atIndex($0)! } : [v]; let fixed = try given.filter { !$0.isString }.map { try self.el($0) }, want = given.filter { $0.isString }.map { $0.toString()! }
      func like(_ p: String, _ s: String) -> Bool { NSPredicate(format: "SELF LIKE[c] %@", p).evaluate(with: s) }
      let end = ms() + 1500; var got: [(String, El)] = []
      while true { got = fixed.map { ($0.name.isEmpty ? $0.value : $0.name, $0) }; let l = ui.scan(); for p in want { for e in l where ["Image", "Cell", "Row", "TextField", "StaticText", "Link"].contains(e.role) { for t in [e.name, e.value] where !t.isEmpty && like(p, t) && !got.contains(where: { $0.0 == t }) { got.append((t, e)); break } } }
        if want.allSatisfy({ p in got.contains { like(p, $0.0) } }) { break }; if ms() > end { throw Fail(m: "nothing here matches " + want.filter { p in !got.contains { like(p, $0.0) } }.joined(separator: ", ")) }; try ui.pause(30) }
      // A plain name can also stand in a side bar or in another list.
      let l0 = ui.scan(); for p in want where !p.contains("*") && !p.contains("?") { let r = ui.rivals(p, l0.filter { ["Image", "Cell", "Row", "TextField", "StaticText", "Link"].contains($0.role) && (like(p, $0.name) || like(p, $0.value)) }); if let e = ui.best(r), let i = got.firstIndex(where: { like(p, $0.0) }) { let twins = r.filter { alike($0, e) }.count; if twins > 1 { throw several(p, twins) }; got[i].1 = e } }
      // Behind other windows the list that holds the items is told which to select.
      func took(_ l: [AXUIElement]) -> Bool { var up = l.first; for _ in 0..<6 { guard let u = up else { break }; for n in [kAXSelectedRowsAttribute, kAXSelectedChildrenAttribute] { var ok: DarwinBoolean = false; guard AXUIElementIsAttributeSettable(u, n as CFString, &ok) == .success, ok.boolValue else { continue }
          let own = kids(u) + ((attr(u, kAXRowsAttribute) as? [AXUIElement]) ?? []); let pick = l.compactMap { g -> AXUIElement? in var c = g; for _ in 0..<6 { if own.contains(where: { CFEqual($0, c) }) { return c }; guard let p = attr(c, kAXParentAttribute) else { return nil }; c = p as! AXUIElement }; return nil }
          if pick.count == l.count, AXUIElementSetAttributeValue(u, n as CFString, pick as CFArray) == .success { ui.lastInput = ms(); let end = ms() + 300; while ms() < end { let now = (attr(u, n) as? [AXUIElement]) ?? []; if pick.allSatisfy({ p in now.contains { CFEqual($0, p) } }) { return true }; usleep(15000) } } }; up = attr(u, kAXParentAttribute).map { $0 as! AXUIElement } }; return false }
      if back, !ui.up, let first = got.first { try ui.reachable(first.1.ax) }
      if back, !ui.up, took(got.map { $0.1.ax }) { return got.map { $0.0 } }
      for (i, (t, e)) in got.enumerated() { var f = e.f; let w = ui.frame0(); if !w.contains(CGPoint(x: f.midX, y: f.midY)) { AXUIElementPerformAction(e.ax, "AXScrollToVisible" as CFString); try ui.pause(120); f = read(e.ax).0.f; if !w.contains(CGPoint(x: f.midX, y: f.midY)) { throw Fail(m: "\(t) is outside the window; scroll first") } }; try ui.click(CGPoint(x: f.midX, y: f.midY), 1, .left, i == 0 ? [] : .maskCommand, to: e.ax); try ui.pause(15) }
      // The item or its row knows whether it is selected; many apps never tell, so a selection that is there in part is
      // an error, and so is none of it while the list tells that something else is selected.
      func tells() -> Bool { got.contains { g in var c = g.1.ax; for _ in 0..<5 { guard let p = attr(c, kAXParentAttribute) else { return false }; c = p as! AXUIElement; for n in [kAXSelectedRowsAttribute, kAXSelectedChildrenAttribute] { if let l = attr(c, n) as? [AXUIElement], !l.isEmpty { return true } } }; return false } }
      func on(_ e: El) -> Bool { var c = e.ax; for _ in 0..<4 { if attr(c, kAXSelectedAttribute) as? Bool == true { return true }; guard let p = attr(c, kAXParentAttribute) else { break }; c = p as! AXUIElement }; return false }
      let by = ms() + 300; while true { let off = got.filter { !on($0.1) }; if off.isEmpty { break }; if ms() > by { if off.count < got.count || tells() { throw Fail(m: "not selected: " + off.map { $0.0 }.joined(separator: ", ")) }; break }; try ui.pause(15) }
      ui.picked = got.map { $0.1 }; return got.map { $0.0 } }
    def("move") { a in try ui.mine(); if self.numbered(a[0]) { _ = try ui.meant() }; let p = try self.pt(a[0], a.count > 1 ? a[1] : nil); try ui.reach(p); ui.mouse(.mouseMoved, p); return nil }
    def("drag") { a in try ui.mine(); guard a[0].isArray else { throw Fail(m: "drag([[x,y],...], ms?, {button, mods})") }; let n = Int(a[0].forProperty("length").toInt32()); guard n > 1 else { throw Fail(m: "drag needs 2 points") }
      // An option that is not understood may name another target, so the options are read before anything is aimed at.
      let rest = a.dropFirst().filter { !$0.isUndefined && !$0.isNull }, objects = rest.filter { $0.isObject && !$0.isArray }, numbers = rest.filter { $0.isNumber }; if objects.count > 1 || numbers.count > 1 || rest.count != objects.count + numbers.count { throw Fail(m: "drag([[x,y],...], ms?, {button, mods, to}) takes nothing else") }; let o = objects.first; if let b = o?.forProperty("button"), !b.isUndefined, !b.isNull, !["left", "right"].contains(b.toString()) { throw Fail(m: "drag takes button \"left\" or \"right\"") }; let unknown = (o?.toDictionary()?.keys.map { "\($0)" } ?? []).filter { !["button", "mods", "to"].contains($0) }; if !unknown.isEmpty { throw Fail(m: "drag has no option \(unknown.sorted().joined(separator: ", ")); it takes button, mods and to") }; let fl = try self.mods(o); let right = o?.forProperty("button")?.toString() == "right", button: CGMouseButton = right ? .right : .left
      let title: JSValue? = o?.hasProperty("to") == true ? o?.forProperty("to") : nil; if let title, !title.isString { throw Fail(m: "to takes a window title") }
      let total = self.num(numbers.first, 0)
      // Both ends given in numbers are checked before a name among the points reads the window anew. With to, only the first is in this window.
      let w = try self.numbered(a[0].atIndex(0)) || title == nil && self.numbered(a[0].atIndex(n - 1)) ? ui.meant() : nil; var start: AXUIElement?; let ps = try (0..<(title == nil ? n : 1)).map { (i: Int) throws -> CGPoint in let p = try self.pt(a[0].atIndex(i), nil); if i == 0 { start = self.aimed }; return p }; let to = start ?? w
      let source: AXUIElement? = title == nil ? nil : to.flatMap({ ui.home($0) }) ?? ui.top()
      if let title {
        let rel = try (1..<n).map { (i: Int) throws -> CGPoint in let p: JSValue = a[0].atIndex(i); guard p.isArray, p.atIndex(0).isNumber, p.atIndex(1).isNumber else { throw Fail(m: "with to, give the points after the first as [x,y] in that window") }; return CGPoint(x: p.atIndex(0).toDouble(), y: p.atIndex(1).toDouble()) }
        let dest = try ui.into(title.toString(), to); if let note = dest.note { self.log.append(note) }
        try ui.cross(to, ps[0], dest, rel, total, button, fl)
      } else {
      if right || !fl.isEmpty { try ui.rise(aimed: [(ui.pid, ps[0]), (ui.pid, ps.last!)]) }; try ui.reach(ps[0]); let carried = back && !ui.up ? NSPasteboard(name: .drag).changeCount : 0
      var path: [CGPoint] = []; var stops = Set<Int>(); for i in 1..<ps.count { let d = hypot(ps[i].x - ps[i-1].x, ps[i].y - ps[i-1].y); let k = max(1, Int(d / 12)); for j in 1...k { let t = Double(j) / Double(k); path.append(CGPoint(x: ps[i-1].x + (ps[i].x - ps[i-1].x) * t, y: ps[i-1].y + (ps[i].y - ps[i-1].y) * t)) }; if d > 24 || i == ps.count - 1 { stops.insert(path.count - 1) } }
      let gap = max(1.2, total / Double(path.count))
      let held: CGEventType = right ? .rightMouseDragged : .leftMouseDragged
      func go() throws { ui.mouse(.mouseMoved, ps[0], 1, .left, fl); usleep(8000); try ui.own(ps[0], to); ui.mouse(right ? .rightMouseDown : .leftMouseDown, ps[0], 1, button, fl); usleep(8000); for (i, p) in path.enumerated() { ui.mouse(held, p, 1, button, fl); try ui.pause(gap); if ui.pressed == nil { break }; if stops.contains(i) { usleep(18000); ui.mouse(held, p, 1, button, fl); usleep(18000) } }
        if ui.pressed == nil { throw ui.halt("the drag was cut off, so nothing more was done; look before doing it again", "uncertain") }
        usleep(8000); ui.mouse(right ? .rightMouseUp : .leftMouseUp, ps.last!, 1, button, fl) }
      // A drag that carries something does not always land behind other windows. Where it did, a second drag would move or
      // add something again, so what lies at its two ends is read before and after. A web page can answer with what it last found.
      func ends() -> [(e: AXUIElement, text: String)?] { [ps[0], ps.last!].map { ui.under($0) } }
      var was: [(e: AXUIElement, text: String)?] = []; if back, !ui.up { _ = ends(); usleep(40000); was = ends() }
      try go()
      if back, !ui.up { usleep(60000); if NSPasteboard(name: .drag).changeCount != carried {
        // The start has to be readable and as it was; the end counts when it could be read both times. A difference has to show twice.
        func changed(_ end: Double) throws -> Bool { var odd = 0; repeat { try ui.pause(40); let now = ends(); var same = false; if let a = was[0], let b = now[0] { same = ui.kept(a, b) }; if let a = was[1], let b = now[1], !ui.kept(a, b) { same = false }; odd = same ? 0 : odd + 1 } while odd < 2 && (ms() < end || odd == 1); return odd >= 2 }
        var landed = try changed(ms() + 500); if !landed { try ui.rise(); landed = try changed(0) }
        if landed { self.log.append("this drag may have worked behind other windows (what lies at its start or end changed or could not be read), so it was not repeated with the real pointer; look, and if nothing happened, call front() and drag again") }
        else { self.log.append("this drag carries a file, text or object, so the app was brought to the front and dragged with the real pointer"); try go() } } }
      }
      // A drag that starts on one of several selected items is meant for all of them.
      // After a drop into another window of this app that window is in front, where the items are meant to be.
      func there() -> Bool { guard let s = source, let now = ui.top() else { return false }; return CFEqual(s, now) }
      let l = ui.picked; ui.picked = []; if l.count > 1, l.contains(where: { $0.f.contains(ps[0]) }), title == nil || there() { func here() -> [String] { let now = ui.scan(menus: false, raw: true); return l.filter { p in now.contains { $0.name == p.name && $0.value == p.value && $0.role == p.role } }.map { $0.name.isEmpty ? $0.value : $0.name } }
        let end = ms() + 1500; var rest = here(); while rest.count == l.count ? ms() < end - 800 : !rest.isEmpty { if ms() > end { throw Fail(m: "only a part was dragged; still here: " + rest.joined(separator: ", ")) }; try ui.pause(40); rest = here() } }; return nil }
    def("scroll") { a in try ui.mine(); let to = try ui.keyed(); let e = CGEvent(scrollWheelEvent2Source: ui.src, units: .pixel, wheelCount: 1, wheel1: Int32(-self.num(a[0], 0)), wheel2: 0, wheel3: 0)!; e.flags = ui.holding; let w = ui.frame(), p = ui.spot.flatMap { w.contains($0) ? $0 : nil } ?? CGPoint(x: w.midX, y: w.midY); try ui.reach(p); ui.mouse(.mouseMoved, p); e.location = p; try ui.own(p, to); ui.lastInput = ms(); ui.send(e); ui.seen[ui.pid]?.scrolled = true; try ui.pause(60); return nil }
    def("find") { a in let q = a[0].toString()!, l = ui.find(q, first: true); ui.remember(); ui.pressables = ui.lately; return l.isEmpty ? self.painted() ? ui.written(q).first.map(self.mark) : nil : self.obj(ui.best(ui.rivals(q, l)) ?? l[0]) }
    def("near") { a in guard a.count > 1 else { throw Fail(m: "near(target, text beside it)") }; let q = a[0].toString()!, by = a[1].toString()!; var end = ms() + 1500; while ui.find(by, first: true).isEmpty { if ms() > end { throw Fail(m: "not found after 1500 ms: \(by)") }; try ui.pause(30) }; end = ms() + 1500; var l = ui.find(q, first: true); while l.isEmpty { if ms() > end { throw Fail(m: "not found after 1500 ms: \(q)") }; try ui.pause(30); l = ui.find(q, first: true) }
      var (e, n) = try ui.near(q, l, by); while !e.on { if ms() > end { throw Fail(m: "\"\(q)\" beside \"\(by)\" is disabled, so it cannot be used now") }; try ui.pause(40); let l = ui.find(q, first: true); if !l.isEmpty { (e, n) = try ui.near(q, l, by) } }; ui.remember(); ui.pressables = ui.lately; if let s = ui.taken(q, e, n, always: true) { self.log.append(s) }; return self.obj(e) }
    // Selects words in a text, so that type() replaces exactly these.
    def("selectText") { a in let t = a[0].toString()!; let at = ui.focus().map { read($0).0 }.flatMap { ["TextArea", "TextField"].contains($0.role) ? $0 : nil }
      // The text with the cursor comes first. When it does not have the words, another text that has them is meant.
      func has(_ e: El) -> Bool { ((attr(e.ax, kAXValueAttribute) as? String) ?? "").contains(t) }
      var e = at; if at.map(has) != true { let l = ui.scan(menus: false).filter { ["TextArea", "TextField"].contains($0.role) && has($0) }; if l.count > 1 { self.log.append("\(l.count) texts contain \"\(t)\"; took the first") }; e = l.first ?? at }
      guard let e, let v = attr(e.ax, kAXValueAttribute) as? String else { throw Fail(m: "no text to select in; click into the text first") }; let all = v as NSString
      func spots(_ w: String, _ r: NSRange) -> [NSRange] { var o: [NSRange] = [], r = r; while o.count < 50 { let f = all.range(of: w, options: [], range: r); if f.location == NSNotFound || f.length == 0 { break }; o.append(f); let n = f.location + f.length; r = NSRange(location: n, length: r.location + r.length - n) }; return o }
      func around(_ r: NSRange) -> String { let a = max(0, r.location - 25), b = min(all.length, r.location + r.length + 25); return "\"" + short(all.substring(with: all.rangeOfComposedCharacterSequences(for: NSRange(location: a, length: b - a))), 90) + "\"" }
      var l = spots(t, NSRange(location: 0, length: all.length)); if l.isEmpty { throw Fail(m: "the text does not contain \"\(t)\"") }
      if a.count > 1, a[1].isString { let p = spots(a[1].toString(), NSRange(location: 0, length: all.length)); guard !p.isEmpty else { throw Fail(m: "the text does not contain that passage") }; l = spots(t, p[0]) }
      guard let spot = l.first else { throw Fail(m: "that passage does not contain \"\(t)\"") }; if l.count > 1 { self.log.append("\"\(t)\" is there \(l.count) times; took the one in " + around(spot) + "; for another give a longer passage around it") }
      var c = CFRange(location: spot.location, length: spot.length); try ui.reachable(e.ax); _ = ui.ask(e.ax); AXUIElementSetAttributeValue(e.ax, kAXSelectedTextRangeAttribute as CFString, AXValueCreate(.cfRange, &c)!)
      let end = ms() + 400; while (attr(e.ax, kAXSelectedTextAttribute) as? String) != t { if ms() > end { throw Fail(m: "this app does not let its text be selected this way") }; try ui.pause(15) }; return nil }
    def("all") { a in let l = ui.find(a[0].toString(), full: true); ui.remember(); ui.pressables = ui.lately; if ui.cut { self.log.append("all(): the window is too long to read at once, so this is only part of it; scroll down and read again before you count or add up") }; return l.map(self.obj) }
    def("wait") { a in let q = a[0].toString()!; if let l = try ui.patient({ try self.ink(q, self.num(a.count > 1 ? a[1] : nil, 5000)) }) { ui.remember(); return self.mark(l[0]) }; let l = try ui.patient { try self.wait(q, self.num(a.count > 1 ? a[1] : nil, 5000), press: true) }; ui.remember(); return self.obj(ui.best(ui.rivals(q, l)) ?? l[0]) }
    def("gone") { a in let t = ms(), end = t + self.num(a.count > 1 ? a[1] : nil, 5000); var clear = 0
      // One reading of a picture can miss a word, two in a row hardly.
      try ui.patient { while true { if !ui.find(a[0].toString(), first: true, press: true).isEmpty { clear = 0 } else if !self.painted() { break } else if !ui.written(a[0].toString()).isEmpty { clear = 0 } else { clear += 1; if clear > 1 { break } }; if ms() > end { throw Fail(m: "still there: \(a[0])") }; try ui.pause(ms() - t > 5000 ? 250 : 30) } }
      ui.remember(); return true }
    def("press") { a in ui.opens = ms(); try self.press(try self.el(a[0], press: true)); return nil }
    def("focus") { a in let e = try self.el(a[0]); try ui.reachable(e.ax); if !ui.ask(e.ax) { try ui.click(CGPoint(x: e.f.midX, y: e.f.midY), to: e.ax) }; return nil }
    // A date or time field made of segments takes digits one segment at a time, in an order that follows the user's region, so each segment is told by the largest number it holds. False when the field has no such segments.
    // WebKit gives its segments no limit and takes no written value: an empty segment stepped down once shows the largest number it holds, and a filled one is told by the part of the date that changed.
    func date(_ e: El, _ s: String) throws -> Bool {
      guard !s.isEmpty, let m = try? #/(?:(\d{4})-(\d\d?)-(\d\d?))?(?:[T ]?(\d\d?):(\d\d))?/#.wholeMatch(in: s) else { return false }
      var found: [AXUIElement] = []
      func go(_ x: AXUIElement, _ d: Int) { if d > 5 { return }; for c in kids(x) { if (attr(c, kAXRoleAttribute) as? String) == "AXIncrementor" { found.append(c) } else { go(c, d + 1) } } }
      go(e.ax, 0); if found.isEmpty { return false }
      func limit(_ x: AXUIElement) -> Int? { guard let n = attr(x, kAXMaxValueAttribute) as? NSNumber, n.doubleValue < 1e9 else { return nil }; return n.intValue }
      func number(_ x: AXUIElement) -> Int? { (attr(x, kAXValueAttribute) as? NSNumber)?.intValue }
      // AM and PM show words, not a number.
      func digits(_ x: AXUIElement) -> Bool { Int(attr(x, "AXValueDescription") as? String ?? "") != nil }
      let asked = (m.1 == nil ? 0 : 3) + (m.4 == nil ? 0 : 2), open = found.filter { limit($0) == nil && digits($0) }.count
      if open > 0, open != asked, open != asked + 1 || m.4 == nil { throw Fail(m: "this date field does not have the parts of \(s); give all of them or use its picker") }
      func step(_ x: AXUIElement, _ action: String) throws { let was = number(x), end = ms() + 300; _ = ui.done(x, action); while number(x) == was, ms() < end { try ui.pause(8) } }
      func parts() -> DateComponents? { (attr(e.ax, kAXValueAttribute) as? Date).map { Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: $0) } }
      var segments: [(AXUIElement, Int)] = []
      for x in found {
        if let n = limit(x) { segments.append((x, n)); continue }
        if !digits(x) { segments.append((x, 0)); continue }
        let old = number(x) ?? 0, before = parts(); try step(x, kAXDecrementAction)
        var top = number(x) ?? 0
        if old != 0, let a = before, let b = parts() { top = a.year != b.year ? 9999 : a.month != b.month ? 12 : a.day != b.day ? 31 : a.hour != b.hour ? 23 : 59 }
        segments.append((x, top)) }
      let year = m.1.map(String.init), month = m.2.map(String.init), date = m.3.map(String.init), hour = m.4.flatMap { Int($0) }, minute = m.5.map(String.init)
      var monthSet = year == nil, minuteSet = false, entries: [(AXUIElement, String)] = [], half: AXUIElement?, seconds: AXUIElement?, hours: AXUIElement?
      func two(_ t: String) -> String { t.count < 2 ? "0" + t : t }
      for (x, top) in segments {
        if top >= 1000 { if let year { entries.append((x, year)) } }
        else if top >= 28, top <= 31 { if let date { entries.append((x, two(date))) } }
        // A second segment with this maximum holds the seconds.
        else if top == 59 { if minuteSet { seconds = x } else if let minute { entries.append((x, minute)) }; minuteSet = true }
        else if !monthSet, top == 12, let month { entries.append((x, two(month))); monthSet = true }
        else if top >= 11, top <= 24 { if let hour { hours = x; entries.append((x, two(String(top <= 12 ? (hour + 11) % 12 + 1 : hour)))) } }
        else { half = x } }
      if entries.count != [year, month, date, m.4.map(String.init), minute].compactMap({ $0 }).count { throw Fail(m: "this date field does not have the parts of \(s); click it and use its picker") }
      // A segment is focused rather than clicked: a click can open the field's picker, which then covers what comes after.
      func put<S: Sequence>(_ x: AXUIElement, _ keys: S) throws where S.Element == Character { if !ui.ask(x) || !read(x).0.focused { let f = read(x).0.f; try ui.click(CGPoint(x: f.midX, y: f.midY), to: x) }; for k in keys { try ui.tap(String(k)) } }
      // The words of AM and PM follow the language, so it is stepped instead of typed: the lower of its two values is AM.
      var halved: (AXUIElement, Int)?
      if let half, let hour { let low = limit(half) == nil ? 0 : (attr(half, kAXMinValueAttribute) as? NSNumber)?.intValue ?? 0, want = low + (hour < 12 ? 0 : 1); halved = (half, want)
        // Chromium takes no step action on an unfocused segment; the arrow keys move it in every engine.
        for _ in 0..<3 where number(half) != want { try put(half, ""); let was = number(half), end = ms() + 300; try ui.tap((was ?? low) < want ? "up" : "down"); while number(half) == was, ms() < end { try ui.pause(8) } } }
      for (x, t) in entries { try put(x, t) }
      if let seconds, minute != nil, limit(seconds) == nil { try put(seconds, "00") }
      // Digits typed into a WebKit hour do not always land (12 before noon gives 1), so it is then stepped to the hour asked for.
      if let hour, let hours, limit(hours) == nil { for _ in 0..<24 { guard let p = parts(), p.hour != hour else { break }; try step(hours, kAXIncrementAction) } }
      func shown() -> [String] { entries.map { read($0.0).0.value } }
      let end = ms() + 600
      // A stepped hour can read 0 for 12, so the value of the whole field decides where there is one.
      func wrong() -> Bool { guard let p = parts() else { return zip(shown(), entries).contains { Int($0.0) != Int($0.1.1) } || halved.map { number($0.0) != $0.1 } == true }
        return year != nil && (p.year != Int(year!) || p.month != Int(month!) || p.day != Int(date!)) || hour != nil && (p.hour != hour! || p.minute != Int(minute!)) }
      while wrong() { if ms() > end { throw Fail(m: "the date was not taken; it shows " + ((attr(e.ax, kAXValueAttribute) as? Date).map { day.string(from: $0) } ?? shown().joined(separator: " "))) }; try ui.pause(15) }
      return true }
    def("set") { a in var e = try self.el(a[0], fill: true); let v = a[1]; ui.filling(e.f)
      if a[0].isString, ["Button", "Link", "Image", "StaticText", "Heading"].contains(e.role), let q = a[0].toString(), let f = ["input:", "select:", "checkbox:", "slider:"].lazy.compactMap({ ui.find($0 + q, first: true).first { $0.on } }).first { e = f }
      // A group of radio buttons goes by the words over it: the option is the button beside them.
      if a[0].isString, v.isString, ["Group", "StaticText", "Heading", "List", "Unknown"].contains(e.role), case let q = "radio:" + v.toString()!, case let l = ui.find(q), !l.isEmpty { e = try ui.near(q, l, a[0].toString()).0 }
      // Pressing a menu item to type into it would choose it, and what is then typed has nowhere to go.
      if e.role == "MenuItem" { throw Fail(m: "a menu item takes no value; click it, or set() the control it belongs to") }
      try ui.reachable(e.ax)
      if ["DateTimeArea", "DateField", "TimeField"].contains(e.role), v.isString, try date(e, v.toString()) { return nil }
      if ["CheckBox", "RadioButton", "Switch"].contains(e.role) { let want = v.isBoolean ? v.toBool() : v.toString() != "0"; var box = e.ax
        // A page can draw itself again after a change: then the one in the pressed element's place is read.
        func on() -> Bool { if attr(box, kAXRoleAttribute) == nil { let same = ui.scan().filter { $0.role == e.role && $0.name == e.name }
            guard let n = !e.name.isEmpty && same.count == 1 ? same.first : same.first(where: { e.f.contains(CGPoint(x: $0.f.midX, y: $0.f.midY)) }) else { return !want }; box = n.ax }
          return read(box).0.value == "1" }
        if on() != want { try self.press(e); if back { let end = ms() + 800; while on() != want { if ms() > end { throw Fail(m: "it did not change") }; try ui.pause(15) } } }; return nil }
      if ["PopUpButton", "MenuButton"].contains(e.role) { let was = attr(e.ax, kAXValueAttribute) as? String; try self.press(e); let n = ui.norm(v.toString()); let end = ms() + 2000; var has: [String] = []
        while ms() < end { var items: [AXUIElement] = []; func go(_ x: AXUIElement, _ d: Int) { if d > 4 { return }; for c in kids(x) { if (attr(c, kAXRoleAttribute) as? String) == "AXMenuItem" { items.append(c) } else { go(c, d + 1) } } }; go(e.ax, 0); if items.isEmpty { items = ui.scan().filter { $0.role == "MenuItem" }.map { $0.ax } }
          // Some menus carry the words of an item as its value, not its title.
          func words(_ x: AXUIElement) -> String { let t = attr(x, kAXTitleAttribute) as? String ?? ""; return t.isEmpty ? attr(x, kAXValueAttribute) as? String ?? "" : t }
          has = items.map(words).filter { !$0.isEmpty }
          if let m = items.first(where: { ui.norm(words($0)) == n }) { if !ui.done(m, kAXPressAction), back { throw Fail(m: "the option \(v) cannot be chosen") }; let gone = ms() + 900; while ms() < gone, kids(e.ax).contains(where: { (attr($0, kAXRoleAttribute) as? String) == "AXMenu" }) || CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID).map({ ($0 as! [[String: Any]]).contains { ($0[kCGWindowLayer as String] as? Int) == 101 && ($0[kCGWindowOwnerPID as String] as? pid_t) == ui.pid } }) ?? false { try ui.pause(8) }; ui.lastInput = ms()
            // The button must show the option, or at least something new; an option that ends in dots opens a window instead.
            if back, e.role == "PopUpButton", let was, !was.isEmpty, case let t = words(m), !t.isEmpty, !t.hasSuffix("…"), !t.hasSuffix("...") { let end = ms() + 800, others = has.map { ui.norm($0) }.filter { $0 != n }; while let now = attr(e.ax, kAXValueAttribute) as? String, ui.norm(now) != n, now == was || others.contains(ui.norm(now)) { if ms() > end { throw Fail(m: "it did not change; it still shows \(now)") }; try ui.pause(15) } }
            return nil }; try ui.pause(20) }; try ui.tap("esc"); throw Fail(m: "no option \(v); has: " + has.prefix(40).joined(separator: ", ")) }
      if ["Slider", "ScrollBar", "ValueIndicator", "Incrementor"].contains(e.role) { let want = v.toDouble(); func now() -> Double? { (attr(e.ax, kAXValueAttribute) as? NSNumber)?.doubleValue }
        if AXUIElementSetAttributeValue(e.ax, kAXValueAttribute as CFString, NSNumber(value: want)) != .success { throw Fail(m: "cannot set \(e.role)") }
        // A page can take the value and leave the control where it was; then it is stepped there.
        let end = ms() + 250; while let a = now(), a != want, ms() < end { try ui.pause(8) }
        var steps = 0; while let a = now(), a != want, steps < 1000 { try ui.check(); if !ui.done(e.ax, a < want ? kAXIncrementAction : kAXDecrementAction) { break }; let until = ms() + 100; while now() == a, ms() < until { usleep(2000) }
          guard let b = now(), b != a else { break }; steps += 1; if (a - want) * (b - want) < 0 { break } }
        if let a = now(), a != want, steps == 0 { throw Fail(m: "it did not change; it still shows \(a)") }; return nil }
      // A list a page built itself cannot be typed in: it is opened and the option that appears with those words is pressed.
      if e.role == "ComboBox", attr(e.ax, "AXDOMIdentifier") != nil, attr(e.ax, "AXEditableAncestor") == nil { let n = ui.norm(v.toString()); if ui.norm(read(e.ax).0.value) == n { return nil }
        let before = ui.scan().map { $0.ax }; try self.press(e); let end = ms() + 2000; var has: [String] = []
        while ms() < end { let new = ui.scan().filter { o in !before.contains { CFEqual($0, o.ax) } }; has = new.map { $0.name.isEmpty ? $0.value : $0.name }.filter { !$0.isEmpty }
          if let o = new.first(where: { ui.norm($0.name) == n || ui.norm($0.value) == n }) { try self.press(o); let shown = ms() + 900; while ui.norm(read(e.ax).0.value) != n { if ms() > shown { throw Fail(m: "it did not change; it still shows \(read(e.ax).0.value)") }; try ui.pause(15) }; return nil }
          try ui.pause(20) }
        try ui.tap("esc"); throw Fail(m: "no option \(v); has: " + has.prefix(40).joined(separator: ", ")) }
      let s = v.toString()!; ui.wrote.append(s); let held = ui.focus(); _ = ui.ask(e.ax); if !ui.entered.contains(where: { CFEqual($0, e.ax) }) { ui.entered.append(e.ax) }
      let had = attr(e.ax, kAXValueAttribute) as? String
      let web = (attr(e.ax, "AXDOMIdentifier") != nil)
      ui.typed = true; if !web, try ui.put(e.ax, kAXValueAttribute, s as CFString) { let end = ms() + 500; while ms() < end { if (attr(e.ax, kAXValueAttribute) as? String) == s { return nil }; usleep(10000) }; if (attr(e.ax, kAXValueAttribute) as? String) != had { return nil } }
      if !((attr(e.ax, kAXFocusedAttribute) as? Bool) ?? false) { let f = try self.again(e).f; try ui.click(CGPoint(x: f.midX, y: f.midY), to: e.ax); try ui.pause(30) }
      // Selecting all and typing into whatever else kept the focus would change or delete that. Focus that moved did
      // so for the field: a label hands it on to what it labels.
      if let at = ui.focus(), !CFEqual(at, e.ax), let held, CFEqual(at, held) { let x = read(at).0, f = try self.again(e).f; if !["Window", "Application"].contains(x.role), !f.contains(CGPoint(x: x.f.midX, y: x.f.midY)) { throw Fail(m: "the field did not take the focus, so nothing was typed; click it or look at the window") } }
      try ui.tap("cmd+a"); try ui.type(s); let end = ms() + 600; while ms() < end { if (attr(e.ax, kAXValueAttribute) as? String) == s { return nil }; usleep(10000) }; if !s.isEmpty, (attr(e.ax, kAXValueAttribute) as? String) == "" { throw Fail(m: "the field stayed empty") }; if e.role != "SecureTextField", let had, had != s, (attr(e.ax, kAXValueAttribute) as? String) == had { throw Fail(m: "it did not change; it still shows \(had)") }; return nil }
    def("menu") { a in ui.lead(); var cur: AXUIElement = attr(ui.ax, kAXMenuBarAttribute).map { $0 as! AXUIElement } ?? ui.ax; for (i, p) in a.enumerated() { let n = ui.norm(p.toString()); var c = kids(cur); if i > 0 { c = c.flatMap { kids($0) } }; guard let m = c.first(where: { ui.norm((attr($0, kAXTitleAttribute) as? String) ?? "") == n }) else { throw Fail(m: "no menu \(p); has: " + c.compactMap { attr($0, kAXTitleAttribute) as? String }.filter { !$0.isEmpty }.joined(separator: ", ")) }; cur = m }; if (back && (attr(cur, kAXEnabledAttribute) as? Bool) == false) || !ui.done(cur, kAXPressAction), back { throw Fail(m: "that menu item cannot be used now") }; if a.last?.toString().hasSuffix("…") == true { ui.coming = ms() + 2000 }; try ui.pause(60); return nil }
    def("sleep") { a in try ui.patient { try ui.pause(self.num(a.first, 0)) }; return nil }
    def("settled") { a in try ui.patient { try ui.settled(min(600000, self.num(a.first, 10000))) } }
    def("now") { _ in ms() - self.idle }
    def("say") { a in let s = a.map { $0.isString ? $0.toString()! : (self.js.objectForKeyedSubscript("JSON").invokeMethod("stringify", withArguments: [$0])?.toString() ?? "") }.joined(separator: " "); self.said = s; self.spoke = true; self.log.append(short(s, 3000)); return nil }
    def("text") { _ in self.settle(); let t = ui.outline(300); ui.remember(); return t }
    def("look") { a in try answers.ask(a[0].toString(), a.count > 1 && a[1].isArray ? (0..<Int(a[1].forProperty("length").toInt32())).map { a[1].atIndex($0).toString() } : nil) }
    def("ocr") { a in var g: CGRect?; if let r = a.first, r.isArray { g = CGRect(x: r.atIndex(0).toDouble(), y: r.atIndex(1).toDouble(), width: r.atIndex(2).toDouble(), height: r.atIndex(3).toDouble()) }; let l = try ui.ocr(g); ui.remember(); return l }
    def("color") { a in let p = try self.pt(a[0], a.count > 1 ? a[1] : nil); ui.scope(false); guard let (b, _, at) = screen.latest, whole(b).contains(CGPoint(x: p.x - at.x, y: p.y - at.y)) else { throw Fail(m: "that point is not on the display of the window") }; CVPixelBufferLockBaseAddress(b, .readOnly); defer { CVPixelBufferUnlockBaseAddress(b, .readOnly) }; let q = CVPixelBufferGetBaseAddress(b)!.assumingMemoryBound(to: UInt8.self) + Int(p.y - at.y) * CVPixelBufferGetBytesPerRow(b) + Int(p.x - at.x) * 4; ui.remember(); return String(format: "#%02x%02x%02x", q[2], q[1], q[0]) }
    // Puts the player in front at a share (0 to 1) of its length through its own time slider.
    func bar() throws -> El { try ui.mine(); func look() -> El? { ui.scan(menus: false).filter { $0.role == "Slider" && $0.f.width > $0.f.height * 3 }.max { $0.f.width < $1.f.width } }
      var b = look(); if b == nil { let w = ui.frame(); ui.mouse(.mouseMoved, CGPoint(x: w.midX, y: w.midY)); try ui.pause(30); ui.mouse(.mouseMoved, CGPoint(x: w.midX + 6, y: w.maxY - 60)); let end = ms() + 1200; while b == nil, ms() < end { try ui.pause(30); b = look() } }
      guard let b else { throw Fail(m: "no time slider in front") }; return b }
    func put(_ b: El, _ f: Double) throws -> Double { let lo = (attr(b.ax, kAXMinValueAttribute) as? NSNumber)?.doubleValue ?? 0, hi = (attr(b.ax, kAXMaxValueAttribute) as? NSNumber)?.doubleValue ?? 1; let v = lo + (hi - lo) * f
      func at() -> Double { (attr(b.ax, kAXValueAttribute) as? NSNumber)?.doubleValue ?? -1e9 }; AXUIElementSetAttributeValue(b.ax, kAXValueAttribute as CFString, NSNumber(value: v)); let end = ms() + 250; while abs(at() - v) > (hi - lo) * 0.03, ms() < end { usleep(8000) }
      if abs(at() - v) > (hi - lo) * 0.03 { try ui.click(CGPoint(x: b.f.minX + b.f.width * f, y: b.f.midY), to: b.ax) }; let t = screen.latest?.1 ?? 0; _ = screen.next(after: t, wait: 250); ui.lastInput = ms(); return at() }
    def("seek") { a in try put(try bar(), min(1, max(0, self.num(a.first, 0)))) }
    func tint(_ v: JSValue, _ o: JSValue?, _ tol: Double) throws -> UI.Tint { var h = v.toString()!.lowercased(); if h == "grey" { h = "gray" }; if UI.Tint.names.contains(h) { return UI.Tint(h) }; if h.hasPrefix("#") { h.removeFirst() }; guard h.count == 6, let c = Int(h, radix: 16) else { throw Fail(m: "color must be #rrggbb or one of " + UI.Tint.names.joined(separator: ", ")) }; return UI.Tint((c >> 16, c >> 8 & 255, c & 255), Int(self.num(o?.forProperty("tol"), tol))) }
    func area(_ o: JSValue?) -> CGRect? { guard let r = o?.forProperty("region"), r.isArray else { return nil }; return CGRect(x: r.atIndex(0).toDouble(), y: r.atIndex(1).toDouble(), width: r.atIndex(2).toDouble(), height: r.atIndex(3).toDouble()) }
    // Steps through the front player until one colour fills the given share of the picture, and leaves it there.
    def("seekColor") { a in let o = a.count > 1 ? a[1] : nil; let c = try tint(a[0], o, 60), need = min(0.8, self.num(o?.forProperty("share"), 0.6)), b = try bar()
      func share() -> Double { let w = ui.frame(); guard let (p, _, at) = screen.latest else { return 0 }; let f = w.offsetBy(dx: -at.x, dy: -at.y); CVPixelBufferLockBaseAddress(p, .readOnly); defer { CVPixelBufferUnlockBaseAddress(p, .readOnly) }; var n = 0.0; for y in 0..<24 { for x in 0..<40 where ui.near(p, CGPoint(x: f.minX + f.width * (Double(x) + 0.5) / 40, y: f.minY + f.height * (Double(y) + 0.5) / 24), c) { n += 1 } }; return n / 960 }
      for off in [0.0, 0.01, 0.005, 0.015] { var f = off; while f <= 1 { try ui.mine(); _ = try put(b, f); if share() >= need { for g in [f, f - 0.02, f] where g >= 0 { if g != f || share() < need { _ = try put(b, g) }; try ui.pause(120); if share() >= need { return g } } }; f += 0.02 } }
      throw Fail(m: "that colour never fills \(need) of the picture") }
    def("chase") { a in let o = a.count > 1 ? a[1] : nil; let limit = self.num(o?.forProperty("ms"), 15000), v = a[0], strict = !(o?.forProperty("ms")?.isNumber ?? false)
      if v.isArray { let w = (0..<Int(v.forProperty("length").toInt32())).map { v.atIndex($0).toString()! }; let r = try ui.chase(w, area(o), limit, self.num(o?.forProperty("quiet"), 4000), o?.forProperty("once")?.toBool() ?? false, strict); if let l = r["left"] as? [String], !l.isEmpty { self.open.append("chase did not find or clear " + l.joined(separator: ", ")) }; return r }
      let m = o?.forProperty("max"), n = m?.isNumber == true ? m : o?.forProperty("count"); return try ui.chase(try tint(v, o, 40), Int(self.num(o?.forProperty("min"), 60)), area(o), n?.isNumber == true ? Int(n!.toInt32()) : .max, limit, self.num(o?.forProperty("quiet"), 500), strict) }
    def("frame") { a in let t = screen.latest?.1 ?? 0, got = screen.next(after: t, wait: self.num(a.first, 200)); return got }
    def("moving") { a in try ui.check(); let l = try ui.moving(self.num(a.first, 70)); ui.remember(); return l }
    def("blobs") { a in try ui.check(); let o = a.count > 1 ? a[1] : nil, c = try tint(a[0], o, 40), reg = area(o)
      let mn = Int(self.num(o?.forProperty("min"), 60)); let (l, t) = o?.forProperty("motion")?.toBool() == true ? try ui.track(c, mn, reg) : try ui.blobs(c, mn, reg)
      ui.remember(); let age = ms() - t; return l.prefix(100).map { ["x": $0.x + $0.vx * age / 1000, "y": $0.y + $0.vy * age / 1000, "w": $0.w, "h": $0.h, "n": $0.n, "vx": $0.vx, "vy": $0.vy] as [String: Any] } }
    def("see") { _ in self.see = true; self.dead = true; return nil }
    def("done") { a in var proof = false; if a.count > 1, a[1].isString, let t = a[1].toString(), !t.isEmpty { let n = ui.norm(t), end = ms() + 2000
        while true { try ui.check(); ui.turn(ui.target()); let title = ui.norm(ui.window().flatMap { attr($0, kAXTitleAttribute) as? String } ?? "").contains(n), l = ui.scan().filter { ui.norm($0.name).contains(n) || ui.norm($0.value).contains(n) }
          // Words that were there before the last steps, or that the program wrote itself, show nothing about the result.
          let pic = !title && l.isEmpty && self.painted() && !ui.written(t).isEmpty // seen, but nobody knows since when
          if title || !l.isEmpty || pic { let now = ui.window(); proof = !pic && self.words[ui.pid].map { was in was.whole && !was.text.contains(n) && now != nil && was.window.map { CFEqual($0, now!) } == true } ?? false && !ui.wrote.contains { ui.norm($0).contains(n) }; break }
          if ms() > end { self.log.append("not finished: the window does not show \"\(t)\""); self.see = true; self.dead = true; self.failed = true; return nil }; try ui.pause(25) } }
      self.settle(); ui.turn(ui.target()); 
      if !self.open.isEmpty { self.log += self.open.map { "not finished: " + $0 }; self.see = true; self.dead = true; self.failed = true; return nil }
      if self.acted > self.shownAt, !proof { self.log.append("not finished yet: this is the window after your last step. Hold it against the task: the right item, the names and values, how many things changed, and that it was saved or sent if that was asked. If all of it is there, end with done(); if not, put it right, and what cannot be done goes into done() as such"); self.dead = true; self.failed = true; return nil }
      self.finished = a.first.map { $0.toString() } ?? ""; self.dead = true; return nil }
  }
  // When the program last did something, when the model last got the window, and the words each app showed before the program worked in it.
  var acted = -1.0, shownAt = -2.0, words: [pid_t: (text: String, whole: Bool, window: AXUIElement?)] = [:]
  // What a step left undone. done() goes back to the model for it.
  var open: [String] = []
  // After an action the window needs a moment: wait until its picture has changed, then until it stays the same.
  func settle() { let a = ui.lastInput; if ms() - a > 900 { return }; let before = ui.sigBefore; var s = ui.sig(), t = ms()
    while ms() - a < 700 { usleep(8000); let n = ui.sig(); if ui.differ(n, s) > 0.0003 { s = n; t = ms() }; if ui.differ(s, before) < 0.012 { if ms() - a > 420 { return } } else if ms() - max(t, a) > 80 { return } } }
  func run(_ s: String) { guard !dead else { return }; ran += 1; js.exception = nil; limitScript?(JSContextGetGroup(js.jsGlobalContextRef), 0.2, { _, _ in ui.halted != nil || ui.aborted }, nil); let t0 = ms(); idle += t0 - ended; js.evaluateScript(s); if !dead, Runner.spoken.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length)) != nil { streak += 1; if streak >= 8 { dead = true } }; ended = ms(); scriptMs += ended - t0; if let e = js.exception, !dead { log.append("ERROR \(ui.halted.map { "Error: " + $0.m } ?? "\(e)") in statement \(ran)"); dead = true; failed = true; js.exception = nil; emit(["ev": "dead"]) } else { if let h = ui.halted, !dead { log.append("ERROR Error: \(h.m) in statement \(ran)"); dead = true; failed = true }; if dead { emit(["ev": "dead"]) } } }
  func parses(_ s: String) -> Bool { let r = JSStringCreateWithUTF8CString(s); defer { JSStringRelease(r) }; return JSCheckScriptSyntax(js.jsGlobalContextRef, r, nil, 1, nil) }
  // A statement is complete when it parses and either ends with ";" or the next line does not continue it.
  func feed(_ d: String, end: Bool) { text += d
    while let i = text.firstIndex(of: "\n") { let l = String(text[..<i]); text = String(text[text.index(after: i)...]); line(l) }
    if end { if !text.isEmpty { line(text); text = "" }; let p = pend; pend = ""; if !p.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { run(p) } } }
  // A line of plain words before the code ("Now the second field.") can never be a statement. It is left out, so that it does not cost the program behind it.
  static let plain = try! NSRegularExpression(pattern: "^(:|(?!(?:async|await|break|case|class|const|continue|delete|do|else|export|for|function|if|import|let|new|of|return|static|switch|throw|try|typeof|var|void|while|with|yield)\\b)\\p{L}[\\p{L}\\p{N}'’]*(?:[.!]$|,? +(?!(?:in|instanceof)\\b)\\p{L}))")
  func prose(_ t: String) -> Bool { !t.hasSuffix(";") && !t.contains(");") && Runner.plain.firstMatch(in: t, range: NSRange(location: 0, length: (t as NSString).length)) != nil }
  func line(_ l: String) { var l = l; if pend.isEmpty, l.hasPrefix("see();") { l = "see();" }; let t = l.trimmingCharacters(in: .whitespaces); if t.isEmpty || t.hasPrefix("```") || dead || pend.isEmpty && prose(t) { return }
    if !pend.isEmpty, !["else", "catch", "finally", "while", ".", "?", ":", "&&", "||", "+", ")", "]", "}"].contains(where: { t.hasPrefix($0) }), parses(pend) { let p = pend; pend = ""; run(p) }
    pend += l + "\n"; if t.hasSuffix(";"), !(pend.hasPrefix("do")), parses(pend) { let p = pend; pend = ""; run(p) } }
  // All the words in the window, to tell later what is new. When it was too much to read in time, nothing in it counts as new.
  func snap(_ budget: Double = 300) { guard ui.target() != 0 else { return }; let t = ms(), l = ui.scan(budget: budget); note(l, ms() - t < budget && l.count < 1500) }
  func note(_ l: [El], _ whole: Bool) { let w = ui.window(); words[ui.pid] = (ui.norm((w.flatMap { attr($0, kAXTitleAttribute) as? String } ?? "") + "\n" + l.map { $0.name + "\n" + $0.value }.joined(separator: "\n")), whole, w) }
  // With readonly the look moves nothing: the front stays as it is.
  func state(_ image: String, readonly: Bool, app: String?) -> [String: Any] { let t = ms(); ui.halted = nil; if ui.pid == 0, let app, let r = named({ $0 == app }) { ui.turn(r.processIdentifier) }; settle(); if back { if !readonly { try? ui.keepBehind(wait: false) }; if ui.front() != ui.pid { ui.used = false }; if ui.target() == 0 { shownAt = ms(); words = [:]; return ["app": "(none)", "title": "", "size": "0x0", "tree": "No app to work in: none was opened yet, or it has quit. Start with app(name) or open(name).", "count": 0, "ms": ms() - t] } }; ui.turn(ui.target())
    // With no window the picture would be an empty screen and the list would be empty. An app without accessibility still has a window on screen.
    // A window that was just closed is gone for accessibility while it still fades out on screen.
    let fading = ms() + 800; while ui.window() == nil, windows(ui.pid).contains(where: { $0.layer == 0 }), ms() < fading { usleep(50_000) }
    if ui.window() == nil, !windows(ui.pid).contains(where: { $0.layer == 0 }) { let name = NSRunningApplication(processIdentifier: ui.pid)?.bundleURL?.deletingPathExtension().lastPathComponent ?? "?"; shownAt = ms(); words = [:]; shown = ""; return ["app": name, "title": "", "size": "0x0", "tree": "No window: \(name) is running but has no window open, so there is nothing to see. Open one with newDocument(\"\(name)\"), open(path) or key(\"cmd+n\"), or go to another app with app(name).", "count": 0, "ms": ms() - t] }
    ui.wrote = []; let t1 = ms(), l = ui.scan(limit: 161, budget: 400), whole = ms() - t1 < 400 && l.count < 161; ui.remember(); drawn = l.count < 9 ? ui.pid : 0; let o = ui.frame(); let name = NSRunningApplication(processIdentifier: ui.pid)?.bundleURL?.deletingPathExtension().lastPathComponent ?? "?"
    var v: [String: Any] = ["app": name, "title": ui.window().flatMap { attr($0, kAXTitleAttribute) as? String } ?? "", "size": "\(Int(o.width))x\(Int(o.height))", "tree": l.prefix(160).map { ui.line($0, o.origin) }.joined(separator: "\n") + (whole ? "" : "\n… more: the list is cut off here; all(role) reads the whole window"), "count": l.count]
    shownAt = ms(); words = [:]; note(l, whole); fresh = words[ui.pid]?.text != shown; shown = words[ui.pid]?.text ?? ""; if !whole { runner.q.async { self.snap(700) } } // the rest of a long window, read while the model thinks
    if image == "yes" || (image == "auto" && l.count < 9), let j = try? ui.jpeg() { v["image"] = j }; v["ms"] = ms() - t; return v }
  func finish() { let lost = talked(); ui.release(); ui.sink(); if back { try? ui.keepBehind(wait: false) }; var v: [String: Any] = ["ev": "result", "log": log.joined(separator: "\n"), "see": see, "ran": ran]; if let f = finished { v["done"] = f }; if let lost { v["unfinished"] = lost }; if let h = ui.halted?.halt { v["halted"] = h }; v["failed"] = failed; v["acted"] = tried || ui.lastInput >= began; if let f = firstAct { v["firstAct"] = f }; v["at"] = ms(); v["scriptMs"] = scriptMs; v["stages"] = stages.mapValues { [$0.0, Double($0.1)] }; stages = [:]; scriptMs = 0; emit(v); ui.typed = false; log = []; see = false; open = []; finished = nil; dead = false; pend = ""; text = ""; firstAct = nil; ran = 0; streak = 0; busy = false; waits = false; spoke = false; ui.halted = nil; tried = false; failed = false }
}
// Files and folders the user named in the task, read directly so the model does not spend a turn on opening them to look.
func thumb(_ u: URL, _ n: Int) -> CGImage? { CGImageSourceCreateWithURL(u as CFURL, nil).flatMap { CGImageSourceCreateThumbnailAtIndex($0, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: n, kCGImageSourceCreateThumbnailWithTransform: true] as CFDictionary) } }
func sheet(_ l: [(String, CGImage)], _ cell: Int) -> [String: Any]? {
  if l.isEmpty { return nil }; let cols = min(4, l.count), rows = (l.count + cols - 1) / cols, H = cell + 22
  guard let c = CGContext(data: nil, width: cols * cell, height: rows * H, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
  c.setFillColor(CGColor(gray: 1, alpha: 1)); c.fill(CGRect(x: 0, y: 0, width: c.width, height: c.height)); NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = NSGraphicsContext(cgContext: c, flipped: false); defer { NSGraphicsContext.restoreGraphicsState() }
  for (i, (n, g)) in l.enumerated() { let x = i % cols * cell, y = c.height - (i / cols + 1) * H; let k = min(Double(cell - 8) / Double(g.width), Double(cell - 8) / Double(g.height)); c.draw(g, in: CGRect(x: Double(x) + 4, y: Double(y) + 22, width: Double(g.width) * k, height: Double(g.height) * k)); (n as NSString).draw(at: CGPoint(x: x + 4, y: y + 4), withAttributes: [.font: NSFont.systemFont(ofSize: 13), .foregroundColor: NSColor.black]) }
  guard let i = c.makeImage(), let d = NSBitmapImageRep(cgImage: i).representation(using: .jpeg, properties: [.compressionFactor: 0.75]) else { return nil }; return ["data": d.base64EncodedString(), "type": "image/jpeg"] }
// PDF text in reading order: words on one line stay on one line, and wide gaps become tabs so tables stay tables.
func layout(_ d: PDFDocument) -> String { var out: [String] = []
  let word = try! NSRegularExpression(pattern: "\\S+")
  for i in 0..<min(d.pageCount, 20) { guard let g = d.page(at: i) else { continue }; let str = (g.string ?? "") as NSString
    let words: [(String, CGRect)] = word.matches(in: str as String, range: NSRange(location: 0, length: str.length)).compactMap { m in g.selection(for: m.range).map { ($0.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "", $0.bounds(for: g)) } }
    var rows: [[(String, CGRect)]] = []; for w in words.sorted(by: { $0.1.midY > $1.1.midY }) { if let l = rows.last?.first, abs(l.1.midY - w.1.midY) < max(3, l.1.height * 0.5) { rows[rows.count - 1].append(w) } else { rows.append([w]) } }
    for q in rows { var t = "", end: CGRect?; for (c, b) in q.sorted(by: { $0.1.minX < $1.1.minX }) { if let e = end { t += b.minX - e.maxX > min(b.height, e.height) * 0.9 ? "\t" : " " }; t += c; end = b }; out.append(t) } }
  return out.joined(separator: "\n") }
// A video as pictures and main colours at even times.
func clip(_ u: URL) -> (String, [(String, CGImage)]) { let a = AVURLAsset(url: u), g = AVAssetImageGenerator(asset: a); let d = CMTimeGetSeconds(a.duration); guard d > 0, d.isFinite else { return ("video", []) }
  g.maximumSize = CGSize(width: 220, height: 220); g.appliesPreferredTrackTransform = true; let step = max(0.25, d / 48); g.requestedTimeToleranceBefore = CMTime(seconds: step / 3, preferredTimescale: 600); g.requestedTimeToleranceAfter = g.requestedTimeToleranceBefore
  let ts = stride(from: 0.0, to: d, by: step).map { CMTime(seconds: $0, preferredTimescale: 600) }; let c = NSCondition(); var got: [(Double, CGImage)] = [], n = 0
  g.generateCGImagesAsynchronously(forTimes: ts.map { NSValue(time: $0) }) { q, i, _, _, _ in c.lock(); n += 1; if let i { got.append((CMTimeGetSeconds(q), i)) }; c.signal(); c.unlock() }
  c.lock(); let end = Date(timeIntervalSinceNow: 1.5); while n < ts.count { if !c.wait(until: end) { break } }; let all = got.sorted { $0.0 < $1.0 }; c.unlock(); g.cancelAllCGImageGeneration()
  func main(_ i: CGImage) -> String { var p = [UInt8](repeating: 0, count: 24 * 16 * 4); let x = CGContext(data: &p, width: 24, height: 16, bitsPerComponent: 8, bytesPerRow: 96, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!; x.draw(i, in: CGRect(x: 0, y: 0, width: 24, height: 16))
    var h: [Int: (Int, Int, Int, Int)] = [:]; for k in 0..<384 { let r = Int(p[k * 4]), g = Int(p[k * 4 + 1]), b = Int(p[k * 4 + 2]); let q = r / 48 << 8 | g / 48 << 4 | b / 48; let o = h[q] ?? (0, 0, 0, 0); h[q] = (o.0 + 1, o.1 + r, o.2 + g, o.3 + b) }; let m = h.values.max { $0.0 < $1.0 }!; return String(format: "#%02x%02x%02x %d%%", m.1 / m.0, m.2 / m.0, m.3 / m.0, m.0 * 100 / 384) }
  var t = String(format: "video, %.1f s long. Main colour of the picture and its share, by time:\n", d); for (s, i) in all { t += String(format: "%.2f s: ", s) + main(i) + "\n" }
  let k = max(1, (all.count + 11) / 12); return (t, all.enumerated().filter { $0.offset % k == 0 }.map { (String(format: "%.1f s", $0.element.0), $0.element.1) }) }
func peek(_ paths: [String]) -> [String: Any] {
  var out: [String] = [], pics: [(String, CGImage)] = []; let img: Set = ["png", "jpg", "jpeg", "heic", "gif", "tiff", "webp"], fm = FileManager.default
  for p in paths.prefix(6) { let u = URL(fileURLWithPath: NSString(string: p).expandingTildeInPath); var dir: ObjCBool = false; guard fm.fileExists(atPath: u.path, isDirectory: &dir) else { out.append("\(p): does not exist"); continue }
    if dir.boolValue { let n = ((try? fm.contentsOfDirectory(atPath: u.path)) ?? []).filter { !$0.hasPrefix(".") }.sorted(); out.append("\(p) (folder, \(n.count) items): " + n.prefix(60).joined(separator: ", ")); for f in n.prefix(24) where img.contains((f as NSString).pathExtension.lowercased()) { if pics.count < 12, let g = thumb(u.appendingPathComponent(f), 220) { pics.append((f, g)) } }; continue }
    let e = u.pathExtension.lowercased()
    if e == "pdf", let d = PDFDocument(url: u) { out.append("\(p) (PDF, \(d.pageCount) pages) text:\n" + String(layout(d).prefix(6000))); if let g = d.page(at: 0)?.thumbnail(of: CGSize(width: 700, height: 700), for: .mediaBox).cgImage(forProposedRect: nil, context: nil, hints: nil) { pics.append((u.lastPathComponent, g)) } }
    else if img.contains(e) { if let g = thumb(u, 700) { pics.append((u.lastPathComponent, g)) }; out.append("\(p): picture") }
    else if ["mov", "mp4", "m4v"].contains(e) { let (t, f) = clip(u); out.append("\(p): " + t); pics += f }
    else if ["txt", "md", "csv", "tsv", "json", "html"].contains(e), let t = try? String(contentsOf: u, encoding: .utf8) { out.append("\(p) text:\n" + String(t.prefix(6000))) }
    else { let z = ((try? fm.attributesOfItem(atPath: u.path))?[.size] as? Int) ?? 0; out.append("\(p): file, \(z) bytes") } }
  var r: [String: Any] = ["text": out.joined(separator: "\n")]; if let s = sheet(pics, pics.count == 1 ? 700 : 228) { r["image"] = s }; return r }
let runner = Runner()
signal(SIGPIPE, SIG_IGN)
// Leaves nothing behind: keys and buttons go up and the apps get their own settings back.
func quit() { ui.aborted = true; runner.q.async { ui.release(); ui.sink(); ui.sleepAgain(); ui.rest(); exit(0) }; DispatchQueue.global().asyncAfter(deadline: .now() + 2) { exit(1) } }
let ends = [SIGTERM, SIGINT].map { n in signal(n, SIG_IGN); let s = DispatchSource.makeSignalSource(signal: n, queue: .global()); s.setEventHandler { quit() }; s.resume(); return s }
// An app can come forward a moment after the action, also while the model is thinking.
let guardBack = DispatchSource.makeTimerSource(queue: runner.q); if back { watchUser(); guardBack.schedule(deadline: .now(), repeating: .milliseconds(20)); guardBack.setEventHandler { if ui.pid != 0 { try? ui.keepBehind(wait: false) } }; guardBack.resume() }
Task { do { if !CommandLine.arguments.contains("--no-screen") { try await screen.begin() }; runner.setup(); emit(["ev": "ready", "protocol": 2]) } catch { emit(["ev": "fatal", "m": "\(error)"]); exit(1) } }
Thread.detachNewThread {
  while let l = readLine() { guard let v = try? JSONSerialization.jsonObject(with: Data(l.utf8)) as? [String: Any], let op = v["op"] as? String else { continue }
    let t = v["text"] as? String ?? ""
    switch op {
    case "abort": ui.aborted = true
    case "start": ui.aborted = false; ui.deadline = ms() + 60000; ui.spare = 600000; ui.beat = ms(); runner.q.async { ui.held = [:]; ui.halted = nil; runner.began = ms() }
    case "state": runner.q.async { var s = runner.state(v["image"] as? String ?? "auto", readonly: v["readonly"] as? Bool ?? false, app: v["app"] as? String); s["ev"] = "state"; emit(s) }
    case "feed": runner.q.async { runner.feed(t, end: false) }
    case "end": runner.q.async { runner.feed("", end: true); runner.finish() }
    case "peek": let ps = v["paths"] as? [String] ?? []; DispatchQueue.global(qos: .userInteractive).async { let t0 = ms(); var r = peek(ps); r["ev"] = "peek"; r["ms"] = ms() - t0; emit(r) }
    case "answer": answers.put(v["id"] as? Int ?? 0, t)
    case "reset": runner.q.async { ui.release(); ui.sink(); ui.sleepAgain(); ui.rest(); if back { ui.pid = 0; ui.user = 0; ui.taken = 0; ui.asked = nil; ui.menuKeys = (0, []) }; ui.seen = [:]; runner.setup() }
    default: break } }
  quit() }
RunLoop.main.run()
