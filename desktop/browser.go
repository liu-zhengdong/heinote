package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

type BrowserCommand struct {
	Path      string
	Args      []string
	IsAppMode bool
}

func windowsBrowserCandidates() []string {
	var dirs []string
	for _, env := range []string{"PROGRAMFILES(X86)", "PROGRAMFILES", "LOCALAPPDATA"} {
		if val := strings.TrimSpace(os.Getenv(env)); val != "" {
			dirs = append(dirs, val)
		}
	}
	rels := []string{
		filepath.Join("Microsoft", "Edge", "Application", "msedge.exe"),
		filepath.Join("Google", "Chrome", "Application", "chrome.exe"),
		filepath.Join("BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
		filepath.Join("Chromium", "Application", "chrome.exe"),
	}
	var out []string
	for _, rel := range rels {
		for _, dir := range dirs {
			out = append(out, filepath.Join(dir, rel))
		}
	}
	return out
}

func macOSBrowserCandidates() []string {
	home, _ := os.UserHomeDir()
	roots := []string{"/Applications"}
	if home != "" {
		roots = append(roots, filepath.Join(home, "Applications"))
	}
	apps := []string{
		"Google Chrome.app",
		"Microsoft Edge.app",
		"Brave Browser.app",
		"Chromium.app",
	}
	var out []string
	for _, app := range apps {
		for _, root := range roots {
			out = append(out, filepath.Join(root, app))
		}
	}
	return out
}

func linuxBrowserCandidates() []string {
	names := []string{"google-chrome", "microsoft-edge", "chromium", "chromium-browser", "brave-browser"}
	var out []string
	for _, name := range names {
		if path, err := exec.LookPath(name); err == nil {
			out = append(out, path)
		}
	}
	return out
}

func appModeFlags(targetURL, profileDir string) []string {
	args := []string{"--app=" + targetURL}
	if strings.TrimSpace(profileDir) != "" {
		args = append(args, "--user-data-dir="+profileDir)
	}
	args = append(args, "--no-first-run", "--no-default-browser-check")
	return args
}

func ResolveBrowserCommand(goos, targetURL, profileDir string, candidates []string, exists func(string) bool) BrowserCommand {
	for _, candidate := range candidates {
		if candidate == "" || !exists(candidate) {
			continue
		}
		flags := appModeFlags(targetURL, profileDir)
		if goos == "darwin" {
			// Launch via LaunchServices (`open -n -a`) with an isolated profile so
			// Chrome/Edge does not collide with the user's primary profile or crash
			// with SIGTRAP when invoked directly from its inner binary.
			args := append([]string{"-n", "-a", candidate, "--args"}, flags...)
			return BrowserCommand{
				Path:      "open",
				Args:      args,
				IsAppMode: true,
			}
		}
		return BrowserCommand{
			Path:      candidate,
			Args:      flags,
			IsAppMode: true,
		}
	}
	switch goos {
	case "windows":
		return BrowserCommand{
			Path:      "rundll32",
			Args:      []string{"url.dll,FileProtocolHandler", targetURL},
			IsAppMode: false,
		}
	case "darwin":
		return BrowserCommand{
			Path:      "open",
			Args:      []string{targetURL},
			IsAppMode: false,
		}
	default:
		return BrowserCommand{
			Path:      "xdg-open",
			Args:      []string{targetURL},
			IsAppMode: false,
		}
	}
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func dirExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

func OpenAppWindow(targetURL, profileDir string) error {
	if strings.TrimSpace(profileDir) != "" {
		_ = os.MkdirAll(profileDir, 0o755)
	}
	var candidates []string
	existsFn := fileExists
	switch runtime.GOOS {
	case "windows":
		candidates = windowsBrowserCandidates()
	case "darwin":
		candidates = macOSBrowserCandidates()
		existsFn = dirExists
	default:
		candidates = linuxBrowserCandidates()
	}
	bc := ResolveBrowserCommand(runtime.GOOS, targetURL, profileDir, candidates, existsFn)
	cmd := exec.Command(bc.Path, bc.Args...)
	hideConsoleWindow(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("launch browser (%s): %w", bc.Path, err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// OpenExternalURL opens a URL in the OS default browser (used for downloading a
// new full installer when a release requires a newer launcher version).
func OpenExternalURL(targetURL string) error {
	bc := ResolveBrowserCommand(runtime.GOOS, targetURL, "", nil, func(string) bool { return false })
	cmd := exec.Command(bc.Path, bc.Args...)
	hideConsoleWindow(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
