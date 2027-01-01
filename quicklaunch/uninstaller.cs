// system.test.mjs 在 Windows 上用的卸载程序：过一会儿才弹出窗口，关闭后从系统的列表里去掉自己。
using System;
using System.Threading;
using System.Windows.Forms;
static class Uninstaller {
  [STAThread]
  static void Main(string[] args) {
    Thread.Sleep(1500);
    Application.Run(new Form { Text = "probe-uninstaller " + string.Join("|", args) });
    Microsoft.Win32.Registry.CurrentUser.DeleteSubKeyTree(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\AnyPathProbe", false);
  }
}
