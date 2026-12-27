package store

import (
	"encoding/hex"
	"strings"
	"time"
	"unicode/utf8"
)

func (s *Store) setPendingNormLocked(normHex, nck string, item pendingNormItem) {
	if s.pendingNorm == nil {
		s.pendingNorm = make(map[string]pendingNormItem)
	}
	s.pendingNorm[nck] = item
	if normHex == "" {
		return
	}
	if s.pendingNormByKey == nil {
		s.pendingNormByKey = make(map[string]map[string]pendingNormItem)
	}
	bucket := s.pendingNormByKey[normHex]
	if bucket == nil {
		bucket = make(map[string]pendingNormItem)
		s.pendingNormByKey[normHex] = bucket
	}
	bucket[nck] = item
}

func (s *Store) deletePendingNormLocked(normHex, nck string) {
	delete(s.pendingNorm, nck)
	if normHex == "" || s.pendingNormByKey == nil {
		return
	}
	if bucket := s.pendingNormByKey[normHex]; bucket != nil {
		delete(bucket, nck)
		if len(bucket) == 0 {
			delete(s.pendingNormByKey, normHex)
		}
	}
}

func (s *Store) setPendingTplLocked(tplHex, tck string, item pendingTplItem) {
	if s.pendingTpl == nil {
		s.pendingTpl = make(map[string]pendingTplItem)
	}
	s.pendingTpl[tck] = item
	if tplHex == "" {
		return
	}
	if s.pendingTplByKey == nil {
		s.pendingTplByKey = make(map[string]map[string]pendingTplItem)
	}
	bucket := s.pendingTplByKey[tplHex]
	if bucket == nil {
		bucket = make(map[string]pendingTplItem)
		s.pendingTplByKey[tplHex] = bucket
	}
	bucket[tck] = item
}

func (s *Store) deletePendingTplLocked(tplHex, tck string) {
	delete(s.pendingTpl, tck)
	if tplHex == "" || s.pendingTplByKey == nil {
		return
	}
	if bucket := s.pendingTplByKey[tplHex]; bucket != nil {
		delete(bucket, tck)
		if len(bucket) == 0 {
			delete(s.pendingTplByKey, tplHex)
		}
	}
}

const MaxPendingBytes = 8 * MiB

func (s *Store) EnqueueModelCache(entries []ModelCacheEntry) error {
	needSyncFlush := false
	needAsyncFlush := false
	for _, raw := range entries {
		src := NormalizeSource(raw.Source)
		tr := strings.TrimSpace(raw.Translation)
		sc := strings.TrimSpace(raw.Scope)
		if src == "" || utf8.RuneCountInString(src) > 8000 || sc == "" || !s.validator(src, tr) {
			continue
		}
		channel := raw.Channel
		if channel != "local" && channel != "cloud" {
			if strings.HasPrefix(sc, "local:") {
				channel = "local"
			} else {
				channel = "cloud"
			}
		}
		srcLang := NormalizeLang(raw.SourceLang)
		tgtLang := NormalizeLang(raw.TargetLang)
		if tgtLang == "auto" || tgtLang == "*" {
			tgtLang = "zh-CN"
		}
		baseKey := ModelBaseKey(src, srcLang, tgtLang)
		compoundKey := hex.EncodeToString(baseKey) + "|" + sc
		normKey := ModelNormKey(src, srcLang, tgtLang)
		normHex := ""
		normCompound := ""
		if normKey != nil {
			normHex = hex.EncodeToString(normKey)
			normCompound = normHex + "|" + sc
		}
		var tplKey []byte
		var transTpl, tplHex, tplCompound string
		trust := TemplateTrustForModelEntry(channel, sc)
		if trust != TemplateTrustNone {
			if tpl, tt, ok := extractCacheTemplate(src, tr); ok {
				if tk := ModelTemplateKey(tpl, srcLang, tgtLang); tk != nil {
					tplKey = tk
					transTpl = tt
					tplHex = hex.EncodeToString(tk)
					tplCompound = tplHex + "|" + sc
				}
			}
		}
		itemBytes := int64(len(src)+len(tr)+len(sc)+len(transTpl)) + 128

		s.hot.Set(compoundKey, hotCacheEntry{value: tr}, int64(len(src)+len(tr))+128)

		entryCopy := ModelCacheEntry{
			Source:      src,
			Translation: tr,
			SourceLang:  srcLang,
			TargetLang:  tgtLang,
			Channel:     channel,
			Scope:       sc,
		}

		s.mu.Lock()
		prev, hasPrev := s.pending[compoundKey]
		if hasPrev && prev.entry.Translation == tr {
			s.mu.Unlock()
			continue
		}
		projected := s.pendingBytes + itemBytes
		if hasPrev {
			projected -= prev.bytes
		}
		if s.writeError != "" || projected > MaxPendingBytes {
			s.droppedPending++
			s.mu.Unlock()
			continue
		}
		if hasPrev {
			s.pendingBytes -= prev.bytes
			if prev.normCompound != "" {
				if cur, ok := s.pendingNorm[prev.normCompound]; ok && cur.ownerCompound == compoundKey {
					s.deletePendingNormLocked(prev.normHex, prev.normCompound)
				}
			}
			if prev.tplCompound != "" {
				if cur, ok := s.pendingTpl[prev.tplCompound]; ok && cur.ownerCompound == compoundKey {
					s.deletePendingTplLocked(prev.tplHex, prev.tplCompound)
				}
			}
		}
		s.pending[compoundKey] = pendingModelItem{
			baseKey:      baseKey,
			normKey:      normKey,
			normHex:      normHex,
			tplKey:       tplKey,
			tplHex:       tplHex,
			transTpl:     transTpl,
			trust:        trust,
			normCompound: normCompound,
			tplCompound:  tplCompound,
			entry:        entryCopy,
			bytes:        itemBytes,
		}
		if normCompound != "" {
			s.setPendingNormLocked(normHex, normCompound, pendingNormItem{
				ownerCompound: compoundKey,
				entry:         entryCopy,
			})
		}
		if tplCompound != "" {
			s.setPendingTplLocked(tplHex, tplCompound, pendingTplItem{
				ownerCompound: compoundKey,
				entry:         entryCopy,
				transTpl:      transTpl,
				trust:         trust,
			})
		}
		s.pendingBytes += itemBytes
		interval := s.flushInterval
		if interval <= 0 {
			interval = 15 * time.Second
		}
		if s.pendingBytes >= 24*MiB && s.writeError == "" {
			needSyncFlush = true
		} else if s.pendingBytes >= 4*MiB && s.writeError == "" {
			needAsyncFlush = true
		} else if s.flushTimer == nil && !s.closed && s.writeError == "" {
			s.flushTimer = time.AfterFunc(interval, s.triggerAsyncFlush)
		}
		s.mu.Unlock()
	}
	if needSyncFlush {
		return s.Flush()
	}
	if needAsyncFlush {
		s.triggerAsyncFlush()
	}
	return nil
}
