// 发送真实的按键，供 system.test.mjs 使用：keys text <文字> | keys code <键码> | keys left|right <x> <y>
import CoreGraphics
import Foundation

func press(_ code: CGKeyCode, _ text: String?) {
  for down in [true, false] {
    let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)!
    e.flags = []
    if let text { e.keyboardSetUnicodeString(stringLength: text.utf16.count, unicodeString: Array(text.utf16)) }
    e.post(tap: .cghidEventTap)
    usleep(30000)
  }
}
let args = CommandLine.arguments
if args[1] == "left" || args[1] == "right" {
  let at = CGPoint(x: Double(args[2])!, y: Double(args[3])!)
  let button: CGMouseButton = args[1] == "left" ? .left : .right
  let types: [CGEventType] = button == .left ? [.mouseMoved, .leftMouseDown, .leftMouseUp] : [.mouseMoved, .rightMouseDown, .rightMouseUp]
  for type in types {
    CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: at, mouseButton: button)!.post(tap: .cghidEventTap)
    usleep(60000)
  }
} else if args[1] == "code" { press(CGKeyCode(args[2])!, nil) } else { for c in args[2] { press(0, String(c)) } }
