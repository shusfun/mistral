package store

import (
	"encoding/hex"
)

func (s *Store) lookupExactModelCache(metas []lookupMeta, opts LookupOptions, cloudOnly bool, hitBlocks *[]string, statEvents *[]lookupStatEvent) []int {
	// 3a. Exact scope match (hot -> pending -> batched DB).
	hotHits := make(map[string]hotCacheEntry)
	pendNeeded := make([]string, 0)
	seenPendNeed := make(map[string]struct{})
	itemsNeedModel := make([]int, 0, len(metas))
	for i := range metas {
		if metas[i].resolved != "" || (len(metas[i].itemScopes) == 0 && !opts.FallbackAny) {
			continue
		}
		itemsNeedModel = append(itemsNeedModel, i)
		baseKeys := make([][]byte, len(metas[i].candidateLangs))
		baseHexes := make([]string, len(metas[i].candidateLangs))
		for j, sl := range metas[i].candidateLangs {
			bk := ModelBaseKey(metas[i].item.Source, sl, metas[i].normTgtLang)
			baseKeys[j] = bk
			baseHexes[j] = hex.EncodeToString(bk)
		}
		metas[i].baseKeys = baseKeys
		metas[i].baseHexes = baseHexes

		for _, sc := range metas[i].itemScopes {
			if cloudOnly && isLocalScope(sc) {
				continue
			}
			for _, bh := range baseHexes {
				ck := bh + "|" + sc
				if hv, ok := s.hot.Get(ck); ok {
					hotHits[ck] = hv
				}
				if _, seen := seenPendNeed[ck]; !seen {
					seenPendNeed[ck] = struct{}{}
					pendNeeded = append(pendNeeded, ck)
				}
			}
		}
	}

	// Snapshot all needed pending exact entries in one RLock.
	pendExact := make(map[string]pendingModelItem)
	if len(pendNeeded) > 0 {
		s.mu.RLock()
		for _, ck := range pendNeeded {
			if p, ok := s.pending[ck]; ok {
				pendExact[ck] = p
			}
		}
		s.mu.RUnlock()
	}

	// Check if any item can still require DB lookup for exact scope or FallbackAny match.
	// An item can skip DB only if its very first non-skipped scope hits in hot or pending.
	exactDBKeysMap := make(map[string][]byte)
	for _, i := range itemsNeedModel {
		firstScopeMemHit := false
		for _, sc := range metas[i].itemScopes {
			if cloudOnly && isLocalScope(sc) {
				continue
			}
			for _, bh := range metas[i].baseHexes {
				ck := bh + "|" + sc
				if hv, ok := hotHits[ck]; ok && s.validator(metas[i].item.Source, hv.value) {
					firstScopeMemHit = true
					break
				}
				if p, ok := pendExact[ck]; ok && (!cloudOnly || p.entry.Channel != "local") && s.validator(metas[i].item.Source, p.entry.Translation) {
					firstScopeMemHit = true
					break
				}
			}
			break // only guaranteed DB-free if the FIRST non-skipped scope hits in memory
		}
		if firstScopeMemHit {
			continue
		}
		if len(metas[i].itemScopes) == 0 && !opts.FallbackAny {
			continue
		}
		for j, bh := range metas[i].baseHexes {
			if _, exists := exactDBKeysMap[bh]; !exists {
				exactDBKeysMap[bh] = metas[i].baseKeys[j]
			}
		}
	}

	type exactDBRow struct {
		scope   string
		channel string
		blockID string
		slot    int
	}
	exactDBMap := make(map[string]exactDBRow)
	var fbMap map[string][]exactDBRow
	if opts.FallbackAny {
		fbMap = make(map[string][]exactDBRow)
	}
	if len(exactDBKeysMap) > 0 {
		dbKeys := make([][]byte, 0, len(exactDBKeysMap))
		for _, k := range exactDBKeysMap {
			dbKeys = append(dbKeys, k)
		}
		for ks := 0; ks < len(dbKeys); ks += lookupBatchChunkSize {
			ke := min(ks+lookupBatchChunkSize, len(dbKeys))
			kChunk := dbKeys[ks:ke]
			args := make([]any, len(kChunk))
			for i, k := range kChunk {
				args[i] = k
			}
			q := `SELECT base_k, scope, channel, block_id, slot FROM model_cache WHERE base_k IN (` + makePlaceholders(len(kChunk)) + `) ORDER BY base_k ASC, created_at DESC`
			rows, qErr := s.readDB.Query(q, args...)
			if qErr != nil {
				continue
			}
			for rows.Next() {
				var bk []byte
				var r exactDBRow
				if rows.Scan(&bk, &r.scope, &r.channel, &r.blockID, &r.slot) == nil {
					bh := hex.EncodeToString(bk)
					exactDBMap[bh+"|"+r.scope] = r
					if opts.FallbackAny {
						fbMap[bh] = append(fbMap[bh], r)
					}
				}
			}
			_ = rows.Close()
		}
	}

	// Resolve exact scope matches in exact priority order (preserving recordScopeStat semantics).
	for _, i := range itemsNeedModel {
		if len(metas[i].itemScopes) == 0 {
			continue
		}
	exactResolveLoop:
		for _, sc := range metas[i].itemScopes {
			if cloudOnly && isLocalScope(sc) {
				continue
			}
			scopeMatched := false
			for _, bh := range metas[i].baseHexes {
				ck := bh + "|" + sc
				if hv, ok := hotHits[ck]; ok {
					if s.validator(metas[i].item.Source, hv.value) {
						metas[i].resolved = hv.value
						if isLocalScope(sc) {
							metas[i].resolvedSource = "local-cache"
						} else {
							metas[i].resolvedSource = "cloud-cache"
						}
						if hv.blockID != "" {
							*hitBlocks = append(*hitBlocks, hv.blockID)
						}
						scopeMatched = true
						*statEvents = append(*statEvents, lookupStatEvent{scope: sc, hit: true})
						break exactResolveLoop
					}
					s.hot.Delete(ck)
				}
				if p, ok := pendExact[ck]; ok && (!cloudOnly || p.entry.Channel != "local") && s.validator(metas[i].item.Source, p.entry.Translation) {
					metas[i].resolved = p.entry.Translation
					if p.entry.Channel == "local" {
						metas[i].resolvedSource = "local-cache"
					} else {
						metas[i].resolvedSource = "cloud-cache"
					}
					s.hot.Set(ck, hotCacheEntry{value: metas[i].resolved}, int64(len(metas[i].item.Source)+len(metas[i].resolved))+128)
					scopeMatched = true
					*statEvents = append(*statEvents, lookupStatEvent{scope: sc, hit: true})
					break exactResolveLoop
				}
				if r, ok := exactDBMap[ck]; ok && (!cloudOnly || (r.channel != "local" && !isLocalScope(sc))) {
					if rec, ok := s.readBlockRecord(r.blockID, r.slot); ok && s.validator(metas[i].item.Source, rec.Translation) {
						metas[i].resolved = rec.Translation
						if r.channel == "local" {
							metas[i].resolvedSource = "local-cache"
						} else {
							metas[i].resolvedSource = "cloud-cache"
						}
						*hitBlocks = append(*hitBlocks, r.blockID)
						s.hot.Set(ck, hotCacheEntry{value: metas[i].resolved, blockID: r.blockID}, int64(len(metas[i].item.Source)+len(metas[i].resolved))+128)
						scopeMatched = true
						*statEvents = append(*statEvents, lookupStatEvent{scope: sc, hit: true})
						break exactResolveLoop
					}
				}
			}
			if !scopeMatched {
				*statEvents = append(*statEvents, lookupStatEvent{scope: sc, hit: false})
			}
		}
	}

	// 3a-fb. FallbackAny on model_cache (reuses single-pass rows ordered by created_at DESC).
	if opts.FallbackAny && len(fbMap) > 0 {
		for _, i := range itemsNeedModel {
			if metas[i].resolved != "" {
				continue
			}
			reqSufs := metas[i].reqGlossarySuffixes
		fbResolveLoop:
			for _, bh := range metas[i].baseHexes {
				for _, c := range fbMap[bh] {
					if cloudOnly && (c.channel == "local" || isLocalScope(c.scope)) {
						continue
					}
					if !matchGlossaryFallbackScope(c.scope, reqSufs) {
						continue
					}
					if rec, ok := s.readBlockRecord(c.blockID, c.slot); ok && s.validator(metas[i].item.Source, rec.Translation) {
						metas[i].resolved = rec.Translation
						metas[i].resolvedSource = "cache_fallback"
						*hitBlocks = append(*hitBlocks, c.blockID)
						*statEvents = append(*statEvents, lookupStatEvent{scope: c.scope, hit: true})
						break fbResolveLoop
					}
				}
			}
		}
	}

	return itemsNeedModel
}
