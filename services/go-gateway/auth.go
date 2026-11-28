package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// Identity 是网关认可的可信身份。它只从验签后的 token（或 dev 模式）产生，
// 绝不从客户端请求体 / 未签名 header 读取——否则 RBAC 注入只是把伪造点挪了个位置。
type Identity struct {
	UserID string `json:"sub"`
	Role   string `json:"role"`
	Exp    int64  `json:"exp"`
}

type Auth struct {
	secret string // 空 = dev 模式
	now    func() time.Time
}

var (
	ErrNoToken      = errors.New("missing bearer token")
	ErrBadToken     = errors.New("invalid token")
	ErrExpiredToken = errors.New("token expired")
)

func NewAuth(secret string) *Auth {
	return &Auth{secret: secret, now: time.Now}
}

func (a *Auth) DevMode() bool { return a.secret == "" }

func (a *Auth) sign(payload string) string {
	mac := hmac.New(sha256.New, []byte(a.secret))
	mac.Write([]byte(payload))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

// IssueToken 供测试与本地工具签发 token；生产由 SSO 侧签发并共享密钥。
func (a *Auth) IssueToken(id Identity, ttl time.Duration) (string, error) {
	if a.DevMode() {
		return "", errors.New("token issuing disabled in dev mode")
	}
	claims := id
	if claims.Exp == 0 {
		claims.Exp = a.now().Add(ttl).Unix()
	}
	raw, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	payload := base64.RawURLEncoding.EncodeToString(raw)
	return "v1." + payload + "." + a.sign(payload), nil
}

// IdentityFromHeader 从 Authorization: Bearer <token> 验签解析身份。
func (a *Auth) IdentityFromHeader(header string) (Identity, error) {
	if a.DevMode() {
		return Identity{UserID: "dev-user", Role: "viewer", Exp: 0}, nil
	}
	if header == "" {
		return Identity{}, ErrNoToken
	}
	parts := strings.SplitN(header, " ", 2)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") || strings.TrimSpace(parts[1]) == "" {
		return Identity{}, ErrBadToken
	}
	return a.verify(parts[1])
}

// IdentityFromTokenValue 是 verify 的可测试入口，接受裸 token 字符串。
func (a *Auth) IdentityFromTokenValue(token string) (Identity, error) {
	if a.DevMode() {
		return Identity{UserID: "dev-user", Role: "viewer", Exp: 0}, nil
	}
	return a.verify(token)
}

func (a *Auth) verify(token string) (Identity, error) {
	segments := strings.Split(token, ".")
	if len(segments) != 3 || segments[0] != "v1" {
		return Identity{}, ErrBadToken
	}
	payload, signature := segments[1], segments[2]
	expected := a.sign(payload)
	// 常量时间比较，避免时序侧信道
	if !hmac.Equal([]byte(signature), []byte(expected)) {
		return Identity{}, ErrBadToken
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil {
		return Identity{}, ErrBadToken
	}
	var id Identity
	if err := json.Unmarshal(raw, &id); err != nil {
		return Identity{}, ErrBadToken
	}
	if strings.TrimSpace(id.UserID) == "" || strings.TrimSpace(id.Role) == "" {
		return Identity{}, ErrBadToken
	}
	if id.Exp == 0 || id.Exp <= a.now().Unix() {
		return Identity{}, ErrExpiredToken
	}
	return id, nil
}

// AuthErrorStatus 把鉴权错误映射为 HTTP 状态码。
func AuthErrorStatus(err error) int {
	switch {
	case errors.Is(err, ErrNoToken), errors.Is(err, ErrBadToken), errors.Is(err, ErrExpiredToken):
		return 401
	default:
		return 401
	}
}

func AuthErrorMessage(err error) string {
	switch {
	case errors.Is(err, ErrNoToken):
		return "缺少 Authorization: Bearer <token>"
	case errors.Is(err, ErrExpiredToken):
		return "token 已过期，请重新获取身份凭据"
	default:
		return fmt.Sprintf("身份凭据无效：%v", err)
	}
}
