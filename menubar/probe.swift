// 系统测试用的应用：在菜单栏放一个洋红色方块，截图里一数就知道在不在。
import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let item = NSStatusBar.system.statusItem(withLength: 30)
item.button?.image = NSImage(size: NSSize(width: 24, height: 16), flipped: false) { r in
    NSColor(srgbRed: 1, green: 0, blue: 1, alpha: 1).setFill()
    r.fill()
    return true
}
app.run()
