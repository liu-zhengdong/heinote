//go:build !windows

package main

type AppWindowIconGuardian struct{}

func StartAppWindowIconGuardian(_ string) *AppWindowIconGuardian {
	return &AppWindowIconGuardian{}
}

func (g *AppWindowIconGuardian) Nudge() {}

func (g *AppWindowIconGuardian) Stop() {}
