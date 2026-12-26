package app

import (
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/shusfun/mistral/internal/safefs"
)

const (
	credentialOpTimeout = 5 * time.Second

	standaloneKeychainService = "com.shusfun.mistral.credentials"
	pluginKeychainService     = "com.shusfun.mistral.plugin.credentials"

	fixedKeychainAccountToken       = "token"
	fixedKeychainAccountCloudAPIKey = "cloud_api_key"
	fixedKeychainAccountDeepLKey    = "deepl_key"

	credentialsPendingMigrating   = "migrating"
	credentialsPendingLocked      = "keychain_locked"
	credentialsPendingDPAPIUnavail = "dpapi_unavailable"
	credentialsPendingTimeout     = "credential_timeout"
	credentialsPendingUnavailable = "credential_unavailable"
)

var (
	errCredentialNotFound      = errors.New("credential_not_found")
	errCredentialLocked        = errors.New("credential_interaction_not_allowed")
	errCredentialTimeout       = errors.New("credential_timeout")
	errCredentialDecryptFailed = errors.New("credential_decrypt_failed")

	credentialHooksMu sync.Mutex
	credentialHooks   *credentialBackend
)

// credentialBackend abstracts OS credential-store operations so tests across all
// platforms can count invocations and inject transient or permanent failures
// without touching any real system keychain or DPAPI state.
type credentialBackend struct {
	readKeychain   func(svc, account string) (string, error)
	writeKeychain  func(svc, account, plain string) error
	deleteKeychain func(svc, account string) error
	protectDPAPI   func(plain string) (string, error)
	unprotectDPAPI func(stored string) (string, error)
}

func defaultCredentialHooks() credentialBackend {
	return credentialBackend{
		readKeychain:   readKeychainItem,
		writeKeychain:  writeKeychainItem,
		deleteKeychain: deleteKeychainItem,
		protectDPAPI:   protectDPAPIValue,
		unprotectDPAPI: unprotectDPAPIValue,
	}
}

func getCredentialHooks() credentialBackend {
	credentialHooksMu.Lock()
	h := credentialHooks
	credentialHooksMu.Unlock()
	if h == nil {
		return defaultCredentialHooks()
	}
	return *h
}

func setCredentialHooksForTest(h credentialBackend) func() {
	credentialHooksMu.Lock()
	prev := credentialHooks
	cp := h
	credentialHooks = &cp
	credentialHooksMu.Unlock()
	return func() {
		credentialHooksMu.Lock()
		credentialHooks = prev
		credentialHooksMu.Unlock()
	}
}

func isTransientCredentialError(err error) bool {
	return errors.Is(err, errCredentialLocked) || errors.Is(err, errCredentialTimeout)
}

func isPermanentCredentialError(err error) bool {
	return errors.Is(err, errCredentialNotFound) || errors.Is(err, errCredentialDecryptFailed)
}

func isProtectedSecretRef(s string) bool {
	return strings.HasPrefix(s, "keychain:") || strings.HasPrefix(s, "dpapi:")
}

func isSHA256HexAccount(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func fixedKeychainAccountExt(id string) string {
	return "ext:" + strings.TrimSpace(id)
}

func pendingReasonForCredentialError(err error, ref string) string {
	switch {
	case errors.Is(err, errCredentialTimeout):
		return credentialsPendingTimeout
	case errors.Is(err, errCredentialLocked):
		if strings.HasPrefix(ref, "dpapi:") {
			return credentialsPendingDPAPIUnavail
		}
		return credentialsPendingLocked
	default:
		if strings.HasPrefix(ref, "dpapi:") {
			return credentialsPendingDPAPIUnavail
		}
		return credentialsPendingUnavailable
	}
}

func runCredentialOpWithTimeout[T any](timeout time.Duration, fn func() (T, error)) (T, error) {
	if timeout <= 0 {
		timeout = credentialOpTimeout
	}
	type opResult struct {
		val T
		err error
	}
	ch := make(chan opResult, 1)
	go func() {
		v, err := fn()
		ch <- opResult{val: v, err: err}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case res := <-ch:
		return res.val, res.err
	case <-timer.C:
		var zero T
		return zero, errCredentialTimeout
	}
}

func archiveUnreadableSecrets(path string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", nil
	}
	ts := time.Now().UTC().Format("20060102T150405Z")
	dest := fmt.Sprintf("%s.unreadable-%s", path, ts)
	if _, statErr := os.Lstat(dest); statErr == nil {
		dest = fmt.Sprintf("%s.unreadable-%s-%s", path, ts, randomToken()[:6])
	}
	if err := safefs.Rename(path, dest); err != nil {
		return "", err
	}
	return dest, nil
}

type legacyKeychainRef struct {
	svc     string
	account string
}

func resolveProtectedRef(stored string, pluginMode bool, hooks credentialBackend) (val string, migrated bool, oldRef *legacyKeychainRef, err error) {
	if stored == "" {
		return "", false, nil, nil
	}
	if strings.HasPrefix(stored, "keychain:") {
		account := strings.TrimPrefix(stored, "keychain:")
		if account == "" {
			return "", false, nil, errCredentialDecryptFailed
		}
		legacyAcct := isSHA256HexAccount(account)
		primarySvc := standaloneKeychainService
		if pluginMode {
			primarySvc = pluginKeychainService
		}
		readVal, readErr := hooks.readKeychain(primarySvc, account)
		if readErr == nil {
			if pluginMode {
				return readVal, true, &legacyKeychainRef{svc: primarySvc, account: account}, nil
			}
			var old *legacyKeychainRef
			if legacyAcct {
				old = &legacyKeychainRef{svc: primarySvc, account: account}
			}
			return readVal, legacyAcct, old, nil
		}
		if pluginMode && errors.Is(readErr, errCredentialNotFound) {
			fallbackVal, fbErr := hooks.readKeychain(standaloneKeychainService, account)
			if fbErr == nil {
				return fallbackVal, true, &legacyKeychainRef{svc: standaloneKeychainService, account: account}, nil
			}
			return "", false, nil, fbErr
		}
		return "", false, nil, readErr
	}
	if strings.HasPrefix(stored, "dpapi:") {
		dec, decErr := hooks.unprotectDPAPI(stored)
		if decErr != nil {
			return "", false, nil, decErr
		}
		return dec, pluginMode, nil, nil
	}
	return stored, false, nil, nil
}

func protectSecretForAccount(plain, account string, pluginMode bool, hooks credentialBackend) (string, error) {
	if pluginMode || plain == "" {
		return plain, nil
	}
	if useKeychainStore() {
		if account == "" {
			return "", errors.New("credential_account_missing")
		}
		if err := hooks.writeKeychain(standaloneKeychainService, account, plain); err != nil {
			return "", err
		}
		return "keychain:" + account, nil
	}
	if useDPAPIStore() {
		if strings.HasPrefix(plain, "dpapi:") {
			return plain, nil
		}
		return hooks.protectDPAPI(plain)
	}
	return "", errors.New("credential_store_unsupported")
}

func (a *App) credentialsPendingReason() string {
	root := a.root()
	root.mu.Lock()
	defer root.mu.Unlock()
	return root.credentialsPending
}

func (a *App) startPluginCredentialMigration() {
	root := a.root()
	root.mu.Lock()
	if !root.pluginMode || !root.hasPendingSecrets {
		root.mu.Unlock()
		return
	}
	pending := root.pendingSecrets
	mask := root.pendingSecretsMask
	root.credentialsPending = credentialsPendingMigrating
	root.secretsReadOnly = true
	root.mu.Unlock()

	root.credMigrateWG.Add(1)
	go func() {
		defer root.credMigrateWG.Done()
		hooks := getCredentialHooks()

		var resolved persistedSecrets
		var oldRefs []legacyKeychainRef
		var firstPermErr error
		var permFailed bool

		checkClosed := func() bool {
			select {
			case <-root.closed:
				return true
			default:
				return false
			}
		}

		resolveOne := func(raw string) (string, bool, error) {
			if checkClosed() {
				return "", false, contextErrClosed
			}
			val, _, oldRef, err := resolveProtectedRef(raw, true, hooks)
			if err != nil {
				return "", false, err
			}
			if oldRef != nil {
				oldRefs = append(oldRefs, *oldRef)
			}
			return val, true, nil
		}

		handleTransient := func(err error, ref string) {
			reason := pendingReasonForCredentialError(err, ref)
			root.mu.Lock()
			root.credentialsPending = reason
			root.secretsReadOnly = true
			root.mu.Unlock()
		}

		if mask.token && isProtectedSecretRef(pending.Token) {
			val, ok, err := resolveOne(pending.Token)
			if errors.Is(err, contextErrClosed) {
				return
			}
			if err != nil {
				if isTransientCredentialError(err) {
					handleTransient(err, pending.Token)
					return
				}
				permFailed = true
				if firstPermErr == nil {
					firstPermErr = err
				}
			} else if ok {
				resolved.Token = val
			}
		}
		if mask.channelKeys && len(pending.ChannelKeys) > 0 {
			for id, rawKey := range pending.ChannelKeys {
				if !isProtectedSecretRef(rawKey) {
					if resolved.ChannelKeys == nil {
						resolved.ChannelKeys = map[string]string{}
					}
					resolved.ChannelKeys[id] = rawKey
					continue
				}
				val, ok, err := resolveOne(rawKey)
				if errors.Is(err, contextErrClosed) {
					return
				}
				if err != nil {
					if isTransientCredentialError(err) {
						handleTransient(err, rawKey)
						return
					}
					permFailed = true
					if firstPermErr == nil {
						firstPermErr = err
					}
					continue
				}
				if ok && val != "" {
					if resolved.ChannelKeys == nil {
						resolved.ChannelKeys = map[string]string{}
					}
					resolved.ChannelKeys[id] = val
				}
			}
		}
		var resolvedClients []legacyClientGrant
		if mask.clientTokens {
			for _, g := range pending.ClientTokens {
				if !isProtectedSecretRef(g.Token) {
					resolvedClients = append(resolvedClients, g)
					continue
				}
				val, ok, err := resolveOne(g.Token)
				if errors.Is(err, contextErrClosed) {
					return
				}
				if err != nil {
					if isTransientCredentialError(err) {
						handleTransient(err, g.Token)
						return
					}
					permFailed = true
					if firstPermErr == nil {
						firstPermErr = err
					}
					continue
				}
				if ok {
					g.Token = val
					resolvedClients = append(resolvedClients, g)
				}
			}
		}

		if checkClosed() {
			return
		}

		root.persist.Lock()
		defer root.persist.Unlock()
		if checkClosed() {
			return
		}

		if permFailed {
			if _, archErr := archiveUnreadableSecrets(root.secretsPath); archErr != nil {
				root.mu.Lock()
				root.credentialsPending = credentialsPendingUnavailable
				root.secretsReadOnly = true
				root.mu.Unlock()
				return
			}
		}

		root.mu.Lock()
		if resolved.Token != "" {
			root.config.Token = resolved.Token
		} else if root.config.Token == "" {
			root.config.Token = randomToken()
		}
		if mask.channelKeys && len(resolved.ChannelKeys) > 0 {
			for i := range root.config.Channels {
				if root.config.Channels[i].APIKey == "" {
					if k, ok := resolved.ChannelKeys[root.config.Channels[i].ID]; ok {
						root.config.Channels[i].APIKey = k
					}
				}
			}
		}
		root.mu.Unlock()
		if mask.clientTokens && len(resolvedClients) > 0 {
			if err := root.importLegacyClientGrants(resolvedClients); err != nil {
				slog.Warn("auth.import_legacy_background_failed", "reason", err.Error())
				root.mu.Lock()
				root.credentialsPending = credentialsPendingUnavailable
				root.secretsReadOnly = true
				root.mu.Unlock()
				return
			}
		}
		root.mu.Lock()
		if permFailed {
			root.reauthRequired = true
			root.reauthReason = firstPermErr.Error()
		}
		root.secretsReadOnly = false
		root.hasSecretsHash = false
		root.hasPendingSecrets = false
		root.mu.Unlock()

		if err := root.saveSecretsLocked(); err != nil {
			root.mu.Lock()
			root.credentialsPending = credentialsPendingUnavailable
			root.secretsReadOnly = true
			root.mu.Unlock()
			return
		}

		// Only remove legacy keychain entries after plaintext schema: 2 is safely persisted.
		seen := map[legacyKeychainRef]bool{}
		for _, ref := range oldRefs {
			if seen[ref] {
				continue
			}
			seen[ref] = true
			_ = hooks.deleteKeychain(ref.svc, ref.account)
		}

		root.mu.Lock()
		root.credentialsPending = ""
		root.mu.Unlock()
	}()
}

var contextErrClosed = errors.New("app_closed")
