package main

import (
	"encoding/base64"
	"path/filepath"
	"strings"
	"unicode/utf16"
)

// Windows command lines and scripts. Pure, so they are tested anywhere.

// winBase is the last element of a Windows path, on any system.
func winBase(p string) string {
	return p[strings.LastIndexAny(p, `\/`)+1:]
}

func winDir(p string) string {
	if i := strings.LastIndexAny(p, `\/`); i >= 0 {
		return p[:i]
	}
	return ""
}

// squirrel finds the real program of a Squirrel shortcut,
// Update.exe --processStart Name.exe. Starting Name.exe directly would
// break after the application updates itself.
func squirrel(path string, args []string) (image string, ok bool) {
	if !strings.EqualFold(winBase(path), "Update.exe") {
		return "", false
	}
	for i, a := range args {
		if strings.EqualFold(a, "--processStart") && i+1 < len(args) {
			return args[i+1], true
		}
	}
	return "", false
}

// winImage is the process name and install directory to look for.
func winImage(a App) (name, dir string) {
	if image, ok := squirrel(a.Path, splitArgs(a.Args)); ok {
		return image, winDir(a.Path)
	}
	return winBase(a.Path), winDir(a.Path)
}

// winPlan is the command that starts an app. Raw, when set, is the whole
// command line: cmd.exe does not parse quotes the way other programs do.
type winPlan struct {
	Path string
	Args []string
	Raw  string
	Env  []string
}

func winStart(a App, proxy string) winPlan {
	if a.Kind == "terminal" {
		raw := "cmd.exe /k title " + strings.NewReplacer("&", "", "|", "", "<", "", ">", "", "^", "").Replace(a.Name)
		if a.Command != "" {
			raw += " & " + a.Command
		}
		return winPlan{Path: "cmd.exe", Raw: raw, Env: proxyEnv(proxy)}
	}
	p := winPlan{Path: a.Path, Args: splitArgs(a.Args)}
	if a.Env {
		p.Env = proxyEnv(proxy)
	}
	if !a.Flag {
		return p
	}
	if _, ok := squirrel(a.Path, p.Args); ok {
		for i, v := range p.Args {
			if strings.EqualFold(v, "--process-start-args") && i+1 < len(p.Args) {
				p.Args[i+1] += " " + proxyFlag(proxy)
				return p
			}
		}
		p.Args = append(p.Args, "--process-start-args", proxyFlag(proxy))
		return p
	}
	p.Args = append(p.Args, proxyFlag(proxy))
	return p
}

// winSignals are files Chromium needs next to the executable, or one
// directory down (Chrome's version folder, Squirrel's app-1.2.3).
func winSignals() []string {
	files := []string{"resources/app.asar", "resources/app", "*.pak", "icudtl.dat", "v8_context_snapshot*.bin"}
	out := append([]string{}, files...)
	for _, f := range files {
		out = append(out, "*/"+f)
	}
	return out
}

// winChromium looks for the files Electron and Chromium ship next to the
// executable, or one directory down (Chrome's version folder, Squirrel's
// app-1.2.3).
func winChromium(path string) bool {
	dir := filepath.Dir(path)
	for _, pattern := range winSignals() {
		if m, _ := filepath.Glob(filepath.Join(dir, filepath.FromSlash(pattern))); len(m) > 0 {
			return true
		}
	}
	return false
}

// winFileName makes a name safe for a file on the desktop.
func winFileName(name string) string {
	name = strings.Map(func(r rune) rune {
		if strings.ContainsRune(`\/:*?"<>|`, r) {
			return -1
		}
		return r
	}, name)
	return both("%s（代理）", strings.TrimRight(strings.TrimSpace(name), ". ")).said()
}

// winIcon is the icon of a shortcut: Squirrel keeps app.ico next to
// Update.exe, whose own icon is the installer's.
func winIcon(a App, exists func(string) bool) string {
	file := winIconFile(a, exists)
	if strings.HasSuffix(strings.ToLower(file), ".ico") {
		return file
	}
	return file + ",0"
}

// winIconFile is the file that holds an app's icon.
func winIconFile(a App, exists func(string) bool) string {
	if a.Kind == "terminal" {
		return `%SystemRoot%\System32\cmd.exe`
	}
	if ico := winDir(a.Path) + `\app.ico`; exists(ico) {
		return ico
	}
	return a.Path
}

// encodePS encodes a script for powershell -EncodedCommand, which avoids
// quoting it on a command line. Values reach scripts through $env:AP_*.
func encodePS(script string) string {
	u := utf16.Encode([]rune(script))
	b := make([]byte, 2*len(u))
	for i, c := range u {
		b[2*i], b[2*i+1] = byte(c), byte(c>>8)
	}
	return base64.StdEncoding.EncodeToString(b)
}

const psHead = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;"

// The processes of an application: named AP_NAME, installed under AP_DIR.
const psMine = `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq $env:AP_NAME -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:AP_DIR, [StringComparison]::OrdinalIgnoreCase) }`

const (
	psRunning = psHead + psMine + ` | ForEach-Object { $_.CommandLine }`
	psQuit    = psHead + psMine + ` | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
	// Start menu and desktop shortcuts, as JSON.
	psInstalled = psHead + `$sh = New-Object -ComObject WScript.Shell
$out = foreach ($d in 'Programs','CommonPrograms','Desktop','CommonDesktopDirectory') {
  $p = [Environment]::GetFolderPath($d)
  if ($p -and (Test-Path -LiteralPath $p)) {
    Get-ChildItem -LiteralPath $p -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
      $l = $sh.CreateShortcut($_.FullName)
      [pscustomobject]@{ name = $_.BaseName; path = $l.TargetPath; args = $l.Arguments }
    }
  }
}
ConvertTo-Json -Compress -InputObject @($out)`
	psShortcut = psHead + `$file = Join-Path ([Environment]::GetFolderPath('Desktop')) ($env:AP_NAME + '.lnk')
$l = (New-Object -ComObject WScript.Shell).CreateShortcut($file)
$l.TargetPath = $env:AP_TARGET
$l.Arguments = $env:AP_ARGS
$l.IconLocation = $env:AP_ICON
$l.Description = $env:AP_DESC
$l.Save()
Write-Output $file`
	// The icon of AP_ICON as a PNG in base64.
	psIcon = psHead + `Add-Type -AssemblyName System.Drawing
$p = [Environment]::ExpandEnvironmentVariables($env:AP_ICON)
if ($p.ToLower().EndsWith('.ico')) { $i = New-Object System.Drawing.Icon($p, 64, 64) } else { $i = [System.Drawing.Icon]::ExtractAssociatedIcon($p) }
$m = New-Object IO.MemoryStream
$i.ToBitmap().Save($m, [System.Drawing.Imaging.ImageFormat]::Png)
[Convert]::ToBase64String($m.ToArray())`
)

// winFound turns the shortcuts of psInstalled into a list to choose from,
// without uninstallers and the shortcuts this plugin made.
func winFound(items []Found, chromium func(string) bool) []Found {
	var out []Found
	seen := map[string]bool{}
	for _, f := range items {
		low := strings.ToLower(f.Name + " " + winBase(f.Path))
		key := strings.ToLower(f.Path + "\x00" + f.Args)
		if !strings.HasSuffix(strings.ToLower(f.Path), ".exe") || seen[key] ||
			(strings.EqualFold(winBase(f.Path), "launcher.exe") && strings.HasPrefix(f.Args, "run ")) ||
			strings.Contains(low, "uninstall") || strings.Contains(low, "\u5378\u8f7d") || strings.Contains(low, "unins0") {
			continue
		}
		seen[key] = true
		f.Flag = chromium(f.Path)
		out = append(out, f)
	}
	return out
}
