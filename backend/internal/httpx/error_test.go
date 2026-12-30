package httpx

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDecodeStrictJSON(t *testing.T) {
	t.Parallel()
	type payload struct {
		Name string `json:"name"`
	}

	cases := []struct {
		name     string
		body     string
		maxBytes int64
		wantName string
		wantCode int
	}{
		{name: "valid", body: `{"name":"ok"}`, maxBytes: 64, wantName: "ok"},
		{name: "empty defaults to empty object", body: "  ", maxBytes: 64, wantName: ""},
		{name: "unknown field rejected", body: `{"name":"ok","extra":1}`, maxBytes: 64, wantCode: http.StatusBadRequest},
		{name: "trailing valid json rejected", body: `{"name":"ok"}{"name":"two"}`, maxBytes: 64, wantCode: http.StatusBadRequest},
		{name: "oversized rejected", body: `{"name":"1234567890"}`, maxBytes: 8, wantCode: http.StatusRequestEntityTooLarge},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(tc.body))
			var got payload
			err := DecodeStrictJSON(req, tc.maxBytes, &got)
			if tc.wantCode == 0 {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				if got.Name != tc.wantName {
					t.Fatalf("name = %q, want %q", got.Name, tc.wantName)
				}
				return
			}
			var apiErr *APIError
			if !errors.As(err, &apiErr) || apiErr.Status != tc.wantCode {
				t.Fatalf("err = %v, want status %d", err, tc.wantCode)
			}
		})
	}
}

func TestDecodeOptionalStrictJSON(t *testing.T) {
	t.Parallel()
	type payload struct {
		Name string `json:"name"`
	}

	reqEmpty := httptest.NewRequest(http.MethodPost, "/", strings.NewReader("{}"))
	var got payload
	has, err := DecodeOptionalStrictJSON(reqEmpty, 64, &got)
	if err != nil || has {
		t.Fatalf("empty object: has=%v err=%v, want false/nil", has, err)
	}

	reqTrail := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"name":"a"}{"name":"b"}`))
	if _, err := DecodeOptionalStrictJSON(reqTrail, 64, &got); err == nil {
		t.Fatalf("expected trailing JSON error")
	}

	reqOK := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"name":"hi"}`))
	has, err = DecodeOptionalStrictJSON(reqOK, 64, &got)
	if err != nil || !has || got.Name != "hi" {
		t.Fatalf("valid payload: has=%v name=%q err=%v", has, got.Name, err)
	}
}
