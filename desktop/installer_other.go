//go:build !windows && !darwin

package main

import "errors"

func LaunchSilentInstaller(_ string) error {
	return errors.New("in-app silent installer is not supported on this platform")
}
