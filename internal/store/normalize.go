package store

import (
	"container/list"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"sync"
	"unicode/utf8"
)

const (
	MiB                     = 1024 * 1024
	DefaultModelBudgetBytes = 512 * MiB
	MaxRevisionHistory      = 20
	MaxUsageDays            = 60
)

func NormalizeSource(raw string) string {
	s := strings.ReplaceAll(raw, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return strings.TrimSpace(s)
}

func NormalizeLang(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "auto"
	}
	if trimmed == "*" || strings.EqualFold(trimmed, "auto") {
		if trimmed == "*" {
			return "*"
		}
		return "auto"
	}
	lower := strings.ToLower(strings.ReplaceAll(trimmed, "_", "-"))
	if strings.HasPrefix(lower, "zh") {
		if strings.Contains(lower, "tw") || strings.Contains(lower, "hk") || strings.Contains(lower, "mo") || strings.Contains(lower, "hant") {
			return "zh-TW"
		}
		return "zh-CN"
	}
	primary := strings.SplitN(lower, "-", 2)[0]
	if len(primary) >= 2 && len(primary) <= 3 && isASCIIAlpha(primary) {
		return primary
	}
	return trimmed
}

func isASCIIAlpha(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 'a' || s[i] > 'z' {
			return false
		}
	}
	return true
}

func InferScriptLang(text string) string {
	var latin, han, other int
	for _, r := range text {
		switch {
		case r >= 0x3040 && r <= 0x30ff:
			return "ja"
		case r >= 0xac00 && r <= 0xd7af:
			return "ko"
		case (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= 0x00c0 && r <= 0x024f):
			latin++
		case r >= 0x3400 && r <= 0x9fff:
			han++
		case (r >= 0x0370 && r <= 0x052f) || (r >= 0x0600 && r <= 0x06ff):
			other++
		}
	}
	if han > latin && han > 0 {
		return "zh-CN"
	}
	if latin >= 2 && other == 0 && han == 0 {
		return "en"
	}
	return "auto"
}

func NormalizeDomain(raw string) string {
	d := strings.TrimSpace(raw)
	if d == "" {
		return "*"
	}
	return d
}

const hexLower = "0123456789abcdef"

// writeJSONString appends s encoded identically to encoding/json.Marshal (HTML escaping enabled).
func writeJSONString(dst []byte, s string) []byte {
	dst = append(dst, '"')
	start := 0
	for i := 0; i < len(s); {
		if b := s[i]; b < utf8.RuneSelf {
			if b >= 0x20 && b != '\\' && b != '"' && b != '<' && b != '>' && b != '&' {
				i++
				continue
			}
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			switch b {
			case '\\', '"':
				dst = append(dst, '\\', b)
			case '\b':
				dst = append(dst, '\\', 'b')
			case '\f':
				dst = append(dst, '\\', 'f')
			case '\n':
				dst = append(dst, '\\', 'n')
			case '\r':
				dst = append(dst, '\\', 'r')
			case '\t':
				dst = append(dst, '\\', 't')
			default:
				dst = append(dst, '\\', 'u', '0', '0', hexLower[b>>4], hexLower[b&0xF])
			}
			i++
			start = i
			continue
		}
		c, size := utf8.DecodeRuneInString(s[i:])
		if c == utf8.RuneError && size == 1 {
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			dst = append(dst, '\\', 'u', 'f', 'f', 'f', 'd')
			i += size
			start = i
			continue
		}
		if c == '\u2028' || c == '\u2029' {
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			dst = append(dst, '\\', 'u', '2', '0', '2', hexLower[c&0xF])
			i += size
			start = i
			continue
		}
		i += size
	}
	if start < len(s) {
		dst = append(dst, s[start:]...)
	}
	dst = append(dst, '"')
	return dst
}

// hashJSONStrings produces the exact SHA-256 of json.Marshal([]string{...}) without reflection.
func hashJSONStrings3(a, b, c string) []byte {
	var stack [256]byte
	buf := stack[:0]
	buf = append(buf, '[')
	buf = writeJSONString(buf, a)
	buf = append(buf, ',')
	buf = writeJSONString(buf, b)
	buf = append(buf, ',')
	buf = writeJSONString(buf, c)
	buf = append(buf, ']')
	sum := sha256.Sum256(buf)
	return sum[:]
}

func hashJSONStrings5(a, b, c, d, e string) []byte {
	var stack [256]byte
	buf := stack[:0]
	buf = append(buf, '[')
	buf = writeJSONString(buf, a)
	buf = append(buf, ',')
	buf = writeJSONString(buf, b)
	buf = append(buf, ',')
	buf = writeJSONString(buf, c)
	buf = append(buf, ',')
	buf = writeJSONString(buf, d)
	buf = append(buf, ',')
	buf = writeJSONString(buf, e)
	buf = append(buf, ']')
	sum := sha256.Sum256(buf)
	return sum[:]
}

func DictKey(source, sourceLang, targetLang, domain string) []byte {
	return hashJSONStrings5(
		NormalizeSource(source),
		NormalizeLang(sourceLang),
		NormalizeLang(targetLang),
		domain,
		"",
	)
}

func ModelBaseKey(source, sourceLang, targetLang string) []byte {
	return hashJSONStrings3(
		NormalizeSource(source),
		NormalizeLang(sourceLang),
		NormalizeLang(targetLang),
	)
}

func SHA256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

type lruItem[V any] struct {
	key   string
	value V
	bytes int64
}

type ByteLRU[V any] struct {
	mu       sync.Mutex
	maxBytes int64
	used     int64
	ll       *list.List
	items    map[string]*list.Element
}

func NewByteLRU[V any](maxBytes int64) *ByteLRU[V] {
	return &ByteLRU[V]{
		maxBytes: maxBytes,
		ll:       list.New(),
		items:    make(map[string]*list.Element),
	}
}

func (c *ByteLRU[V]) Get(key string) (V, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if elem, ok := c.items[key]; ok {
		c.ll.MoveToFront(elem)
		return elem.Value.(*lruItem[V]).value, true
	}
	var zero V
	return zero, false
}

func (c *ByteLRU[V]) Set(key string, value V, sizeBytes int64) {
	if sizeBytes <= 0 {
		sizeBytes = 64
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if sizeBytes > c.maxBytes {
		return
	}
	if elem, ok := c.items[key]; ok {
		c.ll.MoveToFront(elem)
		it := elem.Value.(*lruItem[V])
		c.used += sizeBytes - it.bytes
		it.value = value
		it.bytes = sizeBytes
	} else {
		elem := c.ll.PushFront(&lruItem[V]{key: key, value: value, bytes: sizeBytes})
		c.items[key] = elem
		c.used += sizeBytes
	}
	for c.used > c.maxBytes && c.ll.Len() > 0 {
		back := c.ll.Back()
		if back == nil {
			break
		}
		it := back.Value.(*lruItem[V])
		delete(c.items, it.key)
		c.used -= it.bytes
		c.ll.Remove(back)
	}
}

func (c *ByteLRU[V]) Delete(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if elem, ok := c.items[key]; ok {
		it := elem.Value.(*lruItem[V])
		delete(c.items, key)
		c.used -= it.bytes
		c.ll.Remove(elem)
	}
}

func (c *ByteLRU[V]) DeleteFunc(fn func(key string, val V) bool) {
	if fn == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for elem := c.ll.Front(); elem != nil; {
		next := elem.Next()
		it := elem.Value.(*lruItem[V])
		if fn(it.key, it.value) {
			delete(c.items, it.key)
			c.used -= it.bytes
			c.ll.Remove(elem)
		}
		elem = next
	}
	if c.used < 0 {
		c.used = 0
	}
}

func (c *ByteLRU[V]) Clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ll.Init()
	c.items = make(map[string]*list.Element)
	c.used = 0
}
