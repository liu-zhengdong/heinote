package federation

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// PeerAssertion is carried in the browser fragment. The issuer and audience
// never exchange HTTP requests. Both signing and verification use the original
// base64url text, including its exact JSON field order.
type PeerAssertion struct {
	V       int         `json:"v"`
	Pub     string      `json:"pub"`
	Iss     string      `json:"iss"`
	Aud     string      `json:"aud"`
	Nonce   string      `json:"nonce"`
	Iat     float64     `json:"iat"`
	Exp     float64     `json:"exp"`
	Profile PeerProfile `json:"profile"`
}

type PeerProfile struct {
	Handle      string `json:"handle"`
	DisplayName string `json:"displayName"`
	AvatarData  string `json:"avatarData,omitempty"`
}

type peerKey struct {
	public, private string
}

// Re-read after INSERT OR IGNORE so concurrent first uses always sign with
// the same persisted SPKI / PKCS#8 pair, including keys created by Node.
func (s *Service) peerKeyFor(userID string) (peerKey, error) {
	var key peerKey
	read := func() error {
		return s.Store.DB.QueryRow("SELECT public_key,private_key FROM user_identity_keys WHERE user_id=?", userID).Scan(&key.public, &key.private)
	}
	if err := read(); err != sql.ErrNoRows {
		return key, err
	}
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return key, err
	}
	spki, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		return key, err
	}
	pkcs8, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		return key, err
	}
	encode := base64.RawURLEncoding.EncodeToString
	if _, err = s.Store.DB.Exec("INSERT OR IGNORE INTO user_identity_keys(user_id,public_key,private_key,created_at) VALUES(?,?,?,?)", userID, encode(spki), encode(pkcs8), httpx.NowISO()); err != nil {
		return key, err
	}
	err = read()
	return key, err
}

func (key peerKey) sign(payload PeerAssertion) (string, error) {
	encoding := base64.RawURLEncoding
	der, err := encoding.DecodeString(key.private)
	if err != nil {
		return "", err
	}
	keyObj, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return "", err
	}
	private, ok := keyObj.(ed25519.PrivateKey)
	if !ok {
		return "", errors.New("expected Ed25519 identity key")
	}
	payload.Pub = key.public
	raw, err := store.MarshalCanonicalJSON(payload)
	if err != nil {
		return "", err
	}
	body := encoding.EncodeToString(raw)
	sig := ed25519.Sign(private, []byte(body))
	return body + "." + encoding.EncodeToString(sig), nil
}

func peerLength(value string, min, max int) bool {
	n := ot.UTF16Len(value)
	return n >= min && n <= max
}

// Check exact property names and required fields before accepting signed
// claims. Go's default struct decoder would allow case-insensitive aliases.
func (p *PeerAssertion) decodeFields(fields row) bool {
	profile, _ := fields["profile"].(row)
	if len(fields) != 8 || fields["v"] != float64(1) || len(profile) < 2 || len(profile) > 3 {
		return false
	}
	p.V = 1
	p.Pub, _ = fields["pub"].(string)
	p.Iss, _ = fields["iss"].(string)
	p.Aud, _ = fields["aud"].(string)
	p.Nonce, _ = fields["nonce"].(string)
	var hasIat, hasExp bool
	p.Iat, hasIat = fields["iat"].(float64)
	p.Exp, hasExp = fields["exp"].(float64)
	handle, _ := profile["handle"].(string)
	display, _ := profile["displayName"].(string)
	p.Profile.Handle = strings.TrimSpace(handle)
	p.Profile.DisplayName = strings.TrimSpace(display)
	if len(profile) == 3 {
		data, ok := profile["avatarData"].(string)
		if !ok || ot.UTF16Len(data) > 70000 {
			return false
		}
		p.Profile.AvatarData = data
	}
	return hasIat && hasExp && peerLength(p.Pub, 16, 256) && peerLength(p.Iss, 1, 512) && peerLength(p.Aud, 1, 512) &&
		peerLength(p.Nonce, 16, 256) && peerLength(p.Profile.Handle, 1, 64) && peerLength(p.Profile.DisplayName, 1, 100)
}

// VerifyPeerAssertion verifies the signature and audience. The caller must
// also consume the corresponding browser-bound challenge before provisioning.
func VerifyPeerAssertion(raw, expectedAud string, ts int64) (PeerAssertion, string, error) {
	var p PeerAssertion
	body, signature, ok := strings.Cut(raw, ".")
	if !ok || body == "" || signature == "" || strings.Contains(signature, ".") || len(raw) > 120000 {
		return p, "", httpx.Fail(400, "身份凭证格式无效。", "invalid_assertion")
	}
	decode := base64.RawURLEncoding.Strict().DecodeString
	data, err := decode(body)
	var fields row
	if err != nil || json.Unmarshal(data, &fields) != nil {
		return p, "", httpx.Fail(400, "身份凭证无法解析。", "invalid_assertion")
	}
	if !p.decodeFields(fields) {
		return p, "", httpx.Fail(400, "身份凭证字段不完整。", "invalid_assertion")
	}
	if p.Exp <= float64(ts) {
		return p, "", httpx.Fail(400, "身份凭证已过期，请重新发起跨实例操作。", "expired")
	}
	if p.Iat > float64(ts)+30000 {
		return p, "", httpx.Fail(400, "身份凭证签发时间异常。", "invalid_assertion")
	}
	if p.Aud != expectedAud {
		return p, "", httpx.Fail(403, "身份凭证目标站点不匹配。", "audience_mismatch")
	}
	der, keyErr := decode(p.Pub)
	sig, sigErr := decode(signature)
	public, parseErr := x509.ParsePKIXPublicKey(der)
	key, isEd25519 := public.(ed25519.PublicKey)
	if keyErr != nil || sigErr != nil || parseErr != nil || !isEd25519 || !ed25519.Verify(key, []byte(body), sig) {
		return p, "", httpx.Fail(403, "身份签名校验失败。", "invalid_signature")
	}
	return p, httpx.SHA256Hex(p.Pub), nil
}
