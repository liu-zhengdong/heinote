package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/liu-zhengdong/heinote/backend"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

var Version = "dev"

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	port := 3000
	if rawPort := strings.TrimSpace(os.Getenv("PORT")); rawPort != "" {
		if p, err := strconv.Atoi(rawPort); err == nil && p >= 0 && p <= 65535 {
			port = p
		}
	}
	regOpen := !strings.EqualFold(strings.TrimSpace(os.Getenv("REGISTRATION_OPEN")), "false")
	trustProxy := strings.TrimSpace(os.Getenv("TRUST_PROXY")) != "" && os.Getenv("TRUST_PROXY") != "false" && os.Getenv("TRUST_PROXY") != "0"

	var lanAddresses []httpx.LanAddress
	useCustomLan := false
	if rawLan := strings.TrimSpace(os.Getenv("HEINOTE_LAN_ADDRESSES")); rawLan != "" {
		if err := json.Unmarshal([]byte(rawLan), &lanAddresses); err == nil {
			useCustomLan = true
		}
	}

	srv, err := backend.Start(backend.Config{
		DataDir:          envOr("DATA_DIR", "data"),
		Host:             envOr("HOST", "0.0.0.0"),
		Port:             port,
		PublicURL:        strings.TrimSpace(os.Getenv("PUBLIC_URL")),
		AppVersion:       envOr("APP_VERSION", Version),
		AppRepository:    strings.TrimSpace(os.Getenv("APP_REPOSITORY")),
		AppContact:       strings.TrimSpace(os.Getenv("APP_CONTACT")),
		BuildID:          strings.TrimSpace(os.Getenv("BUILD_ID")),
		RegistrationOpen: regOpen,
		TrustProxy:       trustProxy,
		DesktopMode:      strings.TrimSpace(os.Getenv("HEINOTE_DESKTOP_SECRET")) != "",
		LanAddresses:     lanAddresses,
		UseCustomLan:     useCustomLan,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote startup failed: %v\n", err)
		os.Exit(1)
	}

	fmt.Printf("HeiNote: %s\n", srv.URL)
	if srv.ShareOrigin != "" && srv.ShareOrigin != srv.URL {
		fmt.Printf("HeiNote LAN: %s\n", srv.ShareOrigin)
	}

	stopCh := make(chan struct{}, 1)
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sigCh
		select {
		case stopCh <- struct{}{}:
		default:
		}
	}()
	if os.Getenv("HEINOTE_EXIT_ON_STDIN_EOF") == "1" {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)
			select {
			case stopCh <- struct{}{}:
			default:
			}
		}()
	}

	<-stopCh
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := srv.Close(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "HeiNote shutdown error: %v\n", err)
		os.Exit(1)
	}
}
