package main

import (
	"errors"
	"testing"
	"time"
)

var fixedNow = time.Unix(1_700_000_000, 0)

func TestDevModeNoTokenRequired(t *testing.T) {
	a := NewAuth("")
	if !a.DevMode() {
		t.Fatal("空密钥应进入 dev 模式")
	}
	id, err := a.IdentityFromHeader("")
	if err != nil {
		t.Fatalf("dev 模式不应要求 token: %v", err)
	}
	if id.UserID != "dev-user" || id.Role != "viewer" {
		t.Fatalf("dev 身份不符: %+v", id)
	}
}

func TestIssueAndVerify(t *testing.T) {
	a := NewAuth("test-secret")
	a.now = func() time.Time { return fixedNow }
	token, err := a.IssueToken(Identity{UserID: "u-123", Role: "admin"}, time.Hour)
	if err != nil {
		t.Fatalf("签发失败: %v", err)
	}
	id, err := a.IdentityFromTokenValue(token)
	if err != nil {
		t.Fatalf("验签失败: %v", err)
	}
	if id.UserID != "u-123" || id.Role != "admin" {
		t.Fatalf("身份不符: %+v", id)
	}
}

func TestBearerHeader(t *testing.T) {
	a := NewAuth("test-secret")
	a.now = func() time.Time { return fixedNow }
	token, _ := a.IssueToken(Identity{UserID: "u-1", Role: "editor"}, time.Hour)
	for _, header := range []string{"Bearer " + token, "bearer " + token} {
		id, err := a.IdentityFromHeader(header)
		if err != nil || id.UserID != "u-1" {
			t.Fatalf("header %q 解析失败: %+v %v", header, id, err)
		}
	}
}

func TestMissingToken(t *testing.T) {
	a := NewAuth("test-secret")
	_, err := a.IdentityFromHeader("")
	if !errors.Is(err, ErrNoToken) {
		t.Fatalf("期望 ErrNoToken，得到 %v", err)
	}
}

func TestTamperedTokenRejected(t *testing.T) {
	a := NewAuth("test-secret")
	a.now = func() time.Time { return fixedNow }
	token, _ := a.IssueToken(Identity{UserID: "u-1", Role: "viewer"}, time.Hour)
	parts := splitToken(token)
	parts[2] = parts[2][:len(parts[2])-2] + "xx"
	_, err := a.IdentityFromTokenValue(joinToken(parts))
	if !errors.Is(err, ErrBadToken) {
		t.Fatalf("篡改 token 应被拒，得到 %v", err)
	}
}

func TestTamperedPayloadRejected(t *testing.T) {
	a := NewAuth("test-secret")
	a.now = func() time.Time { return fixedNow }
	token, _ := a.IssueToken(Identity{UserID: "u-1", Role: "viewer"}, time.Hour)
	parts := splitToken(token)
	// 换一个合法 base64url 但签名不匹配
	parts[1] = "eyJzdWIiOiJhZG1pbiIsInJvbGUiOiJhZG1pbiJ9"
	_, err := a.IdentityFromTokenValue(joinToken(parts))
	if !errors.Is(err, ErrBadToken) {
		t.Fatalf("篡改 payload 应被拒，得到 %v", err)
	}
}

func TestExpiredTokenRejected(t *testing.T) {
	a := NewAuth("test-secret")
	a.now = func() time.Time { return fixedNow }
	token, err := a.IssueToken(Identity{UserID: "u-1", Role: "viewer"}, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	a.now = func() time.Time { return fixedNow.Add(2 * time.Second) }
	_, err = a.IdentityFromTokenValue(token)
	if !errors.Is(err, ErrExpiredToken) {
		t.Fatalf("过期 token 应被拒，得到 %v", err)
	}
}

func TestMalformedTokenRejected(t *testing.T) {
	a := NewAuth("test-secret")
	for _, token := range []string{"", "abc", "v1.only.two", "v2.a.b", "v1.!!!.sig"} {
		if _, err := a.IdentityFromTokenValue(token); err == nil {
			t.Fatalf("畸形 token %q 应被拒", token)
		}
	}
}

func TestEmptyIdentityFieldsRejected(t *testing.T) {
	a := NewAuth("test-secret")
	a.now = func() time.Time { return fixedNow }
	token, err := a.IssueToken(Identity{UserID: "", Role: "admin"}, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.IdentityFromTokenValue(token); !errors.Is(err, ErrBadToken) {
		t.Fatalf("空 sub 应被拒，得到 %v", err)
	}
}

func TestAuthErrorStatus(t *testing.T) {
	for _, err := range []error{ErrNoToken, ErrBadToken, ErrExpiredToken} {
		if got := AuthErrorStatus(err); got != 401 {
			t.Fatalf("%v 应映射 401，得到 %d", err, got)
		}
	}
}

func splitToken(token string) []string {
	parts := make([]string, 0, 3)
	start := 0
	for i := 0; i < len(token); i++ {
		if token[i] == '.' {
			parts = append(parts, token[start:i])
			start = i + 1
		}
	}
	return append(parts, token[start:])
}

func joinToken(parts []string) string {
	result := ""
	for i, p := range parts {
		if i > 0 {
			result += "."
		}
		result += p
	}
	return result
}
