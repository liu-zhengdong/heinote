//go:build !windows && !darwin

package main

func hasExistingAppWindow(_ string) bool {
	return false
}

func focusExistingAppWindow(_ string) bool {
	return false
}

func installNativeOpenHandlers(_ func(string), _ func(string)) {}

func ensureProtocolRegistered() {}
