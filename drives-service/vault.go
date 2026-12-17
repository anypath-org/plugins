package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"

	"github.com/zalando/go-keyring"
)

const keyringService = "AnyPath 网盘"

// useKeyring: Windows and macOS keep the key in the system credential
// store. Linux servers rarely run one, so the key is a file there.
var useKeyring = runtime.GOOS == "windows" || runtime.GOOS == "darwin"

// vault seals account data with a key that is not stored next to it where
// the system offers a credential store.
type vault struct{ aead cipher.AEAD }

// openVault loads the key of this data directory. It creates one only when
// fresh says that nothing has been sealed yet: a new key would make the
// saved accounts unreadable for good.
func openVault(data string, fresh bool) (*vault, error) {
	file := filepath.Join(data, "key")
	sum := sha256.Sum256([]byte(data))
	user := hex.EncodeToString(sum[:16])
	if b, err := os.ReadFile(file); err == nil {
		return newVault(string(b))
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("无法读取账号密钥：%w", err)
	}
	if useKeyring {
		s, err := keyring.Get(keyringService, user)
		if err == nil {
			return newVault(s)
		}
		if !fresh {
			if errors.Is(err, keyring.ErrNotFound) {
				return nil, errors.New("系统钥匙串中找不到网盘账号的密钥，请移除网盘后重新添加")
			}
			return nil, fmt.Errorf("无法访问系统钥匙串，请解锁后重试：%w", err)
		}
	} else if !fresh {
		return nil, errors.New("网盘账号的密钥文件丢失，请移除网盘后重新添加")
	}
	key := make([]byte, 32)
	rand.Read(key)
	s := base64.StdEncoding.EncodeToString(key)
	if useKeyring && keyring.Set(keyringService, user, s) == nil {
		return newVault(s)
	}
	if err := os.MkdirAll(data, 0700); err != nil {
		return nil, err
	}
	if err := os.WriteFile(file, []byte(s), 0600); err != nil {
		return nil, fmt.Errorf("无法保存账号密钥：%w", err)
	}
	return newVault(s)
}

func newVault(s string) (*vault, error) {
	key, err := base64.StdEncoding.DecodeString(s)
	if err != nil || len(key) != 32 {
		return nil, errors.New("网盘账号的密钥已损坏")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &vault{aead}, nil
}

// seal encrypts options for the drive id; the result opens only for it.
func (v *vault) seal(id string, options map[string]string) string {
	b, _ := json.Marshal(options)
	nonce := make([]byte, v.aead.NonceSize())
	rand.Read(nonce)
	return base64.StdEncoding.EncodeToString(v.aead.Seal(nonce, nonce, b, []byte(id)))
}

func (v *vault) open(id, sealed string) (map[string]string, error) {
	bad := errors.New("无法解密保存的网盘账号，请重新填写")
	b, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil || len(b) < v.aead.NonceSize() {
		return nil, bad
	}
	n := v.aead.NonceSize()
	plain, err := v.aead.Open(nil, b[:n], b[n:], []byte(id))
	if err != nil {
		return nil, bad
	}
	var options map[string]string
	if json.Unmarshal(plain, &options) != nil {
		return nil, bad
	}
	return options, nil
}
