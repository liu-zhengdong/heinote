package httpx

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
)

// APIError represents a structured HTTP error matching server/store.ts HttpError.
type APIError struct {
	Status       int
	Message      string
	Code         string
	Quota        any
	MissingParts any
}

func (e *APIError) Error() string { return e.Message }

// Fail constructs an APIError with default code "request_failed".
func Fail(status int, message string, code ...string) *APIError {
	c := "request_failed"
	if len(code) > 0 && code[0] != "" {
		c = code[0]
	}
	return &APIError{Status: status, Message: message, Code: c}
}

// BadRequest constructs a 400 APIError with code "bad_request".
func BadRequest(message string) *APIError {
	return Fail(http.StatusBadRequest, message, "bad_request")
}

// WriteJSON writes a JSON response with status code and UTF-8 content type.
func WriteJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(payload)
}

// WriteRawJSON writes pre-serialized JSON bytes without re-encoding.
func WriteRawJSON(w http.ResponseWriter, status int, raw string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, raw)
}

// WriteError writes an APIError or unexpected error in HeiNote's standard JSON envelope.
func WriteError(w http.ResponseWriter, err error) {
	if err == nil {
		return
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		body := map[string]any{
			"error": apiErr.Message,
			"code":  apiErr.Code,
		}
		if apiErr.Quota != nil {
			body["quota"] = apiErr.Quota
		}
		if apiErr.MissingParts != nil {
			body["missingParts"] = apiErr.MissingParts
		}
		WriteJSON(w, apiErr.Status, body)
		return
	}
	WriteJSON(w, http.StatusInternalServerError, map[string]any{
		"error": "服务暂时无法完成请求。",
		"code":  "internal_error",
	})
}

// ReadJSON decodes a JSON request body bounded by maxBytes into dst.
func ReadJSON(r *http.Request, maxBytes int64, dst any) error {
	if r.Body == nil {
		return Fail(400, "JSON 格式无效。", "bad_request")
	}
	limited := io.LimitReader(r.Body, maxBytes+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		return Fail(400, "读取请求失败。", "bad_request")
	}
	if int64(len(raw)) > maxBytes {
		return Fail(413, "请求过大。", "too_large")
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return Fail(400, "JSON 格式无效。", "bad_request")
	}
	if err := json.Unmarshal([]byte(trimmed), dst); err != nil {
		return Fail(400, "JSON 格式无效。", "bad_request")
	}
	return nil
}

// ReadJSONOptional decodes a JSON request body if non-empty, leaving dst untouched if empty.
func ReadJSONOptional(r *http.Request, maxBytes int64, dst any) error {
	if r.Body == nil {
		return nil
	}
	limited := io.LimitReader(r.Body, maxBytes+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		return Fail(400, "读取请求失败。", "bad_request")
	}
	if int64(len(raw)) > maxBytes {
		return Fail(413, "请求过大。", "too_large")
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil
	}
	if err := json.Unmarshal([]byte(trimmed), dst); err != nil {
		return Fail(400, "JSON 格式无效。", "bad_request")
	}
	return nil
}

// DecodeStrictJSON decodes a bounded JSON object body rejecting unknown fields and trailing data.
// An empty body is decoded as "{}".
func DecodeStrictJSON(r *http.Request, maxBytes int64, dst any) error {
	if r.Body == nil {
		return BadRequest("请求体无效。")
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return BadRequest("请求体读取失败。")
	}
	if int64(len(raw)) > maxBytes {
		return Fail(http.StatusRequestEntityTooLarge, "请求体过大。", "too_large")
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		trimmed = []byte("{}")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return BadRequest("请求参数无效：" + err.Error())
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return BadRequest("请求体包含多余数据。")
	}
	return nil
}

// DecodeOptionalStrictJSON decodes a bounded strict JSON body when non-empty and not "{}".
// Returns (true, nil) when a payload was decoded, or (false, nil) when the body was absent/empty.
func DecodeOptionalStrictJSON(r *http.Request, maxBytes int64, dst any) (bool, error) {
	if r.Body == nil {
		return false, nil
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return false, BadRequest("请求体读取失败。")
	}
	if int64(len(raw)) > maxBytes {
		return false, Fail(http.StatusRequestEntityTooLarge, "请求体过大。", "too_large")
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "{}" {
		return false, nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return false, BadRequest("请求参数无效：" + err.Error())
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return false, BadRequest("请求体包含多余数据。")
	}
	return true, nil
}

// SHA256Hex returns the lowercase hex SHA-256 digest of s.
func SHA256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// SHA256BytesHex returns the lowercase hex SHA-256 digest of b.
func SHA256BytesHex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// RandomSecret returns 32 random bytes encoded as unpadded base64url (matching server/store.ts secret()).
func RandomSecret() string {
	buf := make([]byte, 32)
	_, _ = rand.Read(buf)
	return base64.RawURLEncoding.EncodeToString(buf)
}

// NewUUID returns a random UUID v4 string.
func NewUUID() string {
	return uuid.NewString()
}

const (
	pageIDAlphabet = "0123456789abcdefghijklmnopqrstuvwxyz"
	pageIDLength   = 8
	// Largest multiple of 36 strictly below 256 (36*7 = 252) for rejection sampling.
	pageIDMaxUnbiasedByte = 252
)

// NewPageID returns an 8-character lowercase Base36 page ID (36^8 ≈ 2.82 trillion).
func NewPageID() string {
	var out [pageIDLength]byte
	var buf [16]byte
	filled := 0
	for filled < pageIDLength {
		_, _ = rand.Read(buf[:])
		for _, b := range buf {
			if b >= pageIDMaxUnbiasedByte {
				continue
			}
			out[filled] = pageIDAlphabet[b%36]
			filled++
			if filled == pageIDLength {
				break
			}
		}
	}
	return string(out[:])
}

// NowISO returns current UTC timestamp in JS Date.toISOString() millisecond format.
func NowISO() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
}

// FormatMillisISO formats unix milliseconds in JS Date.toISOString() format.
func FormatMillisISO(ms int64) string {
	return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z")
}
