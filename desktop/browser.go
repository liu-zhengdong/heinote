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
	rels := []string{
		filepath.Join("Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
		filepath.Join("Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
		filepath.Join("Brave Browser.app", "Contents", "MacOS", "Brave Browser"),
		filepath.Join("Chromium.app", "Contents", "MacOS", "Chromium"),
	}
	var out []string
	for _, rel := range rels {
		for _, root := range roots {
			out = append(out, filepath.Join(root, rel))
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

func ResolveBrowserCommand(goos, targetURL string, candidates []string, exists func(string) bool) BrowserCommand {
	for _, bin := range candidates {
		if bin != "" && exists(bin) {
			return BrowserCommand{
				Path:      bin,
				Args:      []string{"--app=" + targetURL},
				IsAppMode: true,
			}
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

func OpenAppWindow(targetURL string) error {
	var candidates []string
	switch runtime.GOOS {
	case "windows":
		candidates = windowsBrowserCandidates()
	case "darwin":
		candidates = macOSBrowserCandidates()
	default:
		candidates = linuxBrowserCandidates()
	}
	bc := ResolveBrowserCommand(runtime.GOOS, targetURL, candidates, fileExists)
	cmd := exec.Command(bc.Path, bc.Args...)
	hideConsoleWindow(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("launch browser (%s): %w", bc.Path, err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
