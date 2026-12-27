package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// macOS command lines and files. Pure, so they are tested anywhere.

// macOpen is the arguments of open(1) that start an app. Started this way
// the application belongs to launchd, as when opened from Finder.
func macOpen(a App, proxy string) []string {
	args := []string{"-a", a.Path}
	if a.Env {
		for _, kv := range proxyEnv(proxy) {
			args = append(args, "--env", kv)
		}
	}
	rest := splitArgs(a.Args)
	if a.Flag {
		rest = append(rest, proxyFlag(proxy))
	}
	if len(rest) > 0 {
		args = append(append(args, "--args"), rest...)
	}
	return args
}

// shQuote quotes a word for sh.
func shQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// macTerminal is the .command file Terminal runs: the proxy, the command,
// then a shell that keeps the proxy.
func macTerminal(a App, proxy string) string {
	var b strings.Builder
	b.WriteString("#!/bin/sh\n")
	for _, kv := range proxyEnv(proxy) {
		k, v, _ := strings.Cut(kv, "=")
		b.WriteString("export " + k + "=" + shQuote(v) + "\n")
	}
	b.WriteString("cd \"$HOME\"\nclear\n")
	if a.Command != "" {
		// Through the login shell, so the command is found as in a terminal.
		b.WriteString(`"${SHELL:-/bin/zsh}" -l -i -c ` + shQuote(a.Command) + "\n")
	}
	b.WriteString("exec \"${SHELL:-/bin/zsh}\" -l\n")
	return b.String()
}

// macMain picks an application's main processes out of
// `ps -axww -o pid=,args=`: those whose executable is in Contents/MacOS.
// Helpers live under Contents/Frameworks.
func macMain(ps, path string) (pids []int, lines []string) {
	prefix := strings.TrimSuffix(path, "/") + "/Contents/MacOS/"
	for _, line := range strings.Split(ps, "\n") {
		pid, args, ok := strings.Cut(strings.TrimSpace(line), " ")
		n, err := strconv.Atoi(pid)
		if args = strings.TrimSpace(args); !ok || err != nil || !strings.HasPrefix(args, prefix) {
			continue
		}
		pids, lines = append(pids, n), append(lines, args)
	}
	return
}

// macChromium reports whether an application runs on Chromium (Electron,
// CEF or a browser). Applications rename their framework, so it looks for
// what Chromium itself needs: Electron's app.asar and Info.plist keys,
// renderer helpers, ICU data and .pak resources.
func macChromium(path string) bool {
	c := filepath.Join(path, "Contents")
	for _, p := range []string{"Resources/app.asar", "Resources/app"} {
		if _, err := os.Stat(filepath.Join(c, filepath.FromSlash(p))); err == nil {
			return true
		}
	}
	if b, err := os.ReadFile(filepath.Join(c, "Info.plist")); err == nil &&
		(strings.Contains(string(b), "ElectronAsarIntegrity") || strings.Contains(string(b), "ElectronTeamID")) {
		return true
	}
	frameworks := filepath.Join(c, "Frameworks")
	entries, _ := os.ReadDir(frameworks)
	for _, e := range entries {
		name := e.Name()
		if strings.HasSuffix(name, " Helper (Renderer).app") || strings.HasSuffix(name, " Helper (GPU).app") {
			return true
		}
		if !strings.HasSuffix(name, ".framework") {
			continue
		}
		for _, k := range []string{"Electron", "Chromium", "Chrome"} {
			if strings.Contains(name, k) {
				return true
			}
		}
		// Resources sit directly in the framework or under Versions/<v>.
		for _, pattern := range []string{"Resources/*", "Versions/*/Resources/*"} {
			files, _ := filepath.Glob(filepath.Join(frameworks, name, filepath.FromSlash(pattern)))
			for _, f := range files {
				if base := filepath.Base(f); base == "icudtl.dat" || strings.HasSuffix(base, ".pak") || strings.HasPrefix(base, "v8_context_snapshot") {
					return true
				}
			}
		}
	}
	return false
}

// macFound lists the .app bundles in dirs and one level below.
func macFound(dirs []string) []Found {
	var out []Found
	seen := map[string]bool{}
	var walk func(dir string, depth int)
	walk = func(dir string, depth int) {
		entries, _ := os.ReadDir(dir)
		for _, e := range entries {
			p := filepath.Join(dir, e.Name())
			if strings.HasPrefix(e.Name(), ".") {
				continue
			}
			if name, ok := strings.CutSuffix(e.Name(), ".app"); ok {
				if !seen[p] {
					seen[p] = true
					out = append(out, Found{Name: name, Path: p, Flag: macChromium(p)})
				}
			} else if depth > 0 && e.IsDir() {
				walk(p, depth-1)
			}
		}
	}
	for _, d := range dirs {
		walk(d, 1)
	}
	return out
}

// macBundleID marks the shortcuts this plugin makes, so only those are
// ever deleted.
const macBundleID = "org.anypath.launcher.shortcut."

func xmlText(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(s)
}

// macShortcut is the files of the small application put on the desktop.
// Its executable is a script, so nothing needs signing; made on this
// machine it carries no quarantine mark.
func macShortcut(a App, launcher string, icon bool) map[string]string {
	plist := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>run</string>
<key>CFBundleIdentifier</key><string>` + macBundleID + a.ID + `</string>
<key>CFBundleName</key><string>` + xmlText(a.Name) + `</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
`
	if icon {
		plist += "<key>CFBundleIconFile</key><string>icon</string>\n"
	}
	plist += "</dict></plist>\n"
	script := "#!/bin/sh\nif [ -x " + shQuote(launcher) + " ]; then\n  exec " + shQuote(launcher) + " run " + shQuote(a.ID) +
		"\nfi\nexec /usr/bin/osascript -e 'display alert \"" + say("无法启动") + "\" message \"" + say("AnyPath 的「代理启动」插件已卸载，这个快捷方式可以删除。") + "\"'\n"
	return map[string]string{"Contents/Info.plist": plist, "Contents/MacOS/run": script}
}

// macFileName makes a name safe for a file on the desktop.
func macFileName(name string) string {
	return both("%s（代理）", strings.TrimLeft(strings.NewReplacer("/", "", ":", "").Replace(name), ".")).said()
}
