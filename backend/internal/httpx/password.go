package httpx

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"strings"

	"golang.org/x/crypto/scrypt"
)

// Node.js crypto.scrypt default parameters: N=16384, r=8, p=1, dkLen=64.
// Keeping these exact parameters preserves 100% byte-for-byte compatibility
// with existing password hashes stored in notes.sqlite.
const (
	scryptN      = 16384
	scryptR      = 8
	scryptP      = 1
	scryptKeyLen = 64
)

// PasswordHash hashes a plaintext password into "<32-hex-salt>:<128-hex-derived-key>".
func PasswordHash(password string) (string, error) {
	saltBytes := make([]byte, 16)
	if _, err := rand.Read(saltBytes); err != nil {
		return "", err
	}
	salt := hex.EncodeToString(saltBytes)
	dk, err := scrypt.Key([]byte(password), []byte(salt), scryptN, scryptR, scryptP, scryptKeyLen)
	if err != nil {
		return "", err
	}
	return salt + ":" + hex.EncodeToString(dk), nil
}

// PasswordMatches verifies a plaintext password against a stored scrypt hash.
func PasswordMatches(password, encoded string) bool {
	if encoded == "" {
		return false
	}
	salt, expectedHex, ok := strings.Cut(encoded, ":")
	if !ok || salt == "" || expectedHex == "" {
		return false
	}
	expected, err := hex.DecodeString(expectedHex)
	if err != nil || len(expected) != scryptKeyLen {
		return false
	}
	actual, err := scrypt.Key([]byte(password), []byte(salt), scryptN, scryptR, scryptP, scryptKeyLen)
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(actual, expected) == 1
}
