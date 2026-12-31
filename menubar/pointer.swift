// 系统测试用：说出指针的位置和菜单层的窗口，再把指针移到给定的位置。
import AppKit
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
let menus = windows.filter { $0[kCGWindowLayer as String] as? Int == 101 }.map { $0[kCGWindowOwnerName as String] ?? "?" }
print("指针", CGEvent(source: nil)?.location ?? .zero, "菜单层的窗口", menus)
let to = CGPoint(x: Double(CommandLine.arguments[1])!, y: Double(CommandLine.arguments[2])!)
CGWarpMouseCursorPosition(to)
CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: to, mouseButton: .left)?.post(tap: .cghidEventTap)
