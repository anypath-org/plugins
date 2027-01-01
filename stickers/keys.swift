// system.test.mjs 在 macOS 上用的工具：
//   keys text <文字> | keys code <键码> | keys paste | keys left|right <x> <y>   真实的按键和点击
//   keys draw <文件> <文字>             画一张写着字的图
//   keys file|picture <文件>           像访达那样复制文件；复制图片
//   keys board                         剪贴板里有哪些格式
//   keys web <图片文件> <网页片段>        像网页那样同时放图片和 HTML
//   keys read <图片>                   用几种配置识别图上的文字，识别失败时查原因用
//   keys receive <文件>                 另一个应用：收到粘贴后把内容写进文件
import AppKit
import Vision

func press(_ code: CGKeyCode, _ text: String?, _ flags: CGEventFlags = []) {
  for down in [true, false] {
    let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)!
    e.flags = flags
    if let text { e.keyboardSetUnicodeString(stringLength: text.utf16.count, unicodeString: Array(text.utf16)) }
    e.post(tap: .cghidEventTap)
    usleep(30000)
  }
}

final class Box: NSTextView {
  var pasted = 0
  override func performKeyEquivalent(with e: NSEvent) -> Bool {
    guard e.modifierFlags.contains(.command), e.charactersIgnoringModifiers == "v" else { return super.performKeyEquivalent(with: e) }
    paste(nil)
    pasted += 1
    return true
  }
  var files: [[String: Any]] {
    var out: [[String: Any]] = []
    guard let s = textStorage else { return out }
    s.enumerateAttribute(.attachment, in: NSRange(location: 0, length: s.length)) { v, _, _ in
      guard let f = (v as? NSTextAttachment)?.fileWrapper else { return }
      out.append(["name": f.preferredFilename ?? "", "bytes": f.regularFileContents?.count ?? 0])
    }
    return out
  }
}
func receive(_ file: String) {
  let app = NSApplication.shared
  app.setActivationPolicy(.regular)
  let window = NSWindow(contentRect: NSRect(x: 60, y: 60, width: 360, height: 240), styleMask: [.titled], backing: .buffered, defer: false)
  let box = Box(frame: window.contentView!.bounds)
  box.isRichText = true
  box.importsGraphics = true
  window.contentView = box
  window.title = "receiver"
  window.makeKeyAndOrderFront(nil)
  window.makeFirstResponder(box)
  app.activate(ignoringOtherApps: true)
  Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
    let text = box.string.filter { $0 != "\u{fffc}" }
    let state: [String: Any] = ["active": app.isActive && window.isKeyWindow, "text": text, "pasted": box.pasted, "files": box.files]
    try? JSONSerialization.data(withJSONObject: state).write(to: URL(fileURLWithPath: file), options: .atomic)
  }
  app.run()
}

let args = CommandLine.arguments
switch args[1] {
case "left", "right":
  let at = CGPoint(x: Double(args[2])!, y: Double(args[3])!)
  let button: CGMouseButton = args[1] == "left" ? .left : .right
  let types: [CGEventType] = button == .left ? [.mouseMoved, .leftMouseDown, .leftMouseUp] : [.mouseMoved, .rightMouseDown, .rightMouseUp]
  for type in types {
    CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: at, mouseButton: button)!.post(tap: .cghidEventTap)
    usleep(60000)
  }
case "code": press(CGKeyCode(args[2])!, nil)
case "paste": press(9, nil, .maskCommand)
case "draw":
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 480, pixelsHigh: 160, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  NSColor.white.setFill()
  NSRect(x: 0, y: 0, width: 480, height: 160).fill()
  (args[3] as NSString).draw(at: NSPoint(x: 30, y: 50), withAttributes: [.font: NSFont.systemFont(ofSize: 44), .foregroundColor: NSColor.black])
  NSGraphicsContext.current?.flushGraphics()
  try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: args[2]))
case "file", "picture":
  let board = NSPasteboard.general
  let url = URL(fileURLWithPath: args[2])
  board.clearContents()
  let ok = args[1] == "file" ? board.setString(url.absoluteString, forType: .fileURL) : board.setData(try! Data(contentsOf: url), forType: .png)
  if !ok { fatalError("剪贴板没有写入") }
  RunLoop.current.run(until: Date().addingTimeInterval(0.5))
case "board":
  let board = NSPasteboard.general
  print("剪贴板", board.changeCount, (board.types ?? []).map { "\($0.rawValue):\(board.data(forType: $0)?.count ?? -1)" })
case "web":
  let board = NSPasteboard.general
  board.clearContents()
  board.setString(args[3], forType: .html)
  board.setData(NSImage(contentsOfFile: args[2])!.tiffRepresentation!, forType: .tiff)
  RunLoop.current.run(until: Date().addingTimeInterval(0.5))
case "read":
  for cpu in [false, true] {
    for (level, languages) in [(VNRequestTextRecognitionLevel.accurate, ["zh-Hans", "zh-Hant", "en-US"]), (.accurate, ["zh-Hans"]), (.accurate, ["en-US"]), (.accurate, []), (.fast, ["en-US"])] {
      let r = VNRecognizeTextRequest()
      r.recognitionLevel = level
      if !languages.isEmpty { r.recognitionLanguages = languages }
      r.usesCPUOnly = cpu
      do {
        try VNImageRequestHandler(url: URL(fileURLWithPath: args[2])).perform([r])
        print(cpu, level == .fast ? "fast" : "accurate", languages, (r.results ?? []).map { $0.topCandidates(1).first?.string ?? "" })
      } catch { print(cpu, level == .fast ? "fast" : "accurate", languages, (error as NSError).domain, (error as NSError).code) }
    }
  }
case "receive": receive(args[2])
default: for c in args[2] { press(0, String(c)) }
}
