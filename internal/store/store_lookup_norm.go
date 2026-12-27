package store

import (
	"encoding/hex"
)

func (s *Store) lookupNormModelCache(metas []lookupMeta, itemsNeedModel []int, opts LookupOptions, cloudOnly bool, hitBlocks *[]string, statEvents *[]lookupStatEvent) {
	// 3b. Normalized match (pendingNorm -> batched DB -> FallbackAny pendingNormByKey -> batched FallbackAny DB).
	normItems := make([]int, 0)
	normPendNeeded := make([]string, 0)
	seenNormPend := make(map[string]struct{})
	for _, i := range itemsNeedModel {
		if metas[i].resolved != "" {
			continue
		}
		normKeys := make([][]byte, 0, len(metas[i].candidateLangs))
		normHexes := make([]string, 0, len(metas[i].candidateLangs))
		for _, sl := range metas[i].candidateLangs {
			if nk := ModelNormKey(metas[i].item.Source, sl, metas[i].normTgtLang); nk != nil {
				normKeys = append(normKeys, nk)
				normHexes = append(normHexes, hex.EncodeToString(nk))
			}
		}
		if len(normKeys) == 0 {
			continue
		}
		metas[i].normKeys = normKeys
		metas[i].normHexes = normHexes
		normItems = append(normItems, i)
		for _, sc := range metas[i].itemScopes {
			if cloudOnly && isLocalScope(sc) {
				continue
			}
			for _, nh := range normHexes {
				nck := nh + "|" + sc
				if _, seen := seenNormPend[nck]; !seen {
					seenNormPend[nck] = struct{}{}
					normPendNeeded = append(normPendNeeded, nck)
				}
			}
		}
	}

	if len(normItems) == 0 {
		return
	}

	pendNormExact := make(map[string]pendingNormItem)
	if len(normPendNeeded) > 0 {
		s.mu.RLock()
		for _, nck := range normPendNeeded {
			if pn, ok := s.pendingNorm[nck]; ok {
				pendNormExact[nck] = pn
			}
		}
		s.mu.RUnlock()
	}

	normDBKeysMap := make(map[string][]byte)
	for _, i := range normItems {
		firstMemHit := false
		for _, sc := range metas[i].itemScopes {
			if cloudOnly && isLocalScope(sc) {
				continue
			}
			for _, nh := range metas[i].normHexes {
				if pn, ok := pendNormExact[nh+"|"+sc]; ok && (!cloudOnly || (pn.entry.Channel != "local" && !isLocalScope(sc))) && s.validator(metas[i].item.Source, pn.entry.Translation) {
					firstMemHit = true
					break
				}
			}
			break
		}
		if firstMemHit {
			continue
		}
		if len(metas[i].itemScopes) == 0 && !opts.FallbackAny {
			continue
		}
		for j, nh := range metas[i].normHexes {
			if _, exists := normDBKeysMap[nh]; !exists {
				normDBKeysMap[nh] = metas[i].normKeys[j]
			}
		}
	}

	type normDBRow struct {
		scope   string
		channel string
		blockID string
		slot    int
	}
	normDBMap := make(map[string]normDBRow)
	var normFbMap map[string][]normDBRow
	if opts.FallbackAny {
		normFbMap = make(map[string][]normDBRow)
	}
	if len(normDBKeysMap) > 0 {
		dbKeys := make([][]byte, 0, len(normDBKeysMap))
		for _, k := range normDBKeysMap {
			dbKeys = append(dbKeys, k)
		}
		for ks := 0; ks < len(dbKeys); ks += lookupBatchChunkSize {
			ke := min(ks+lookupBatchChunkSize, len(dbKeys))
			kChunk := dbKeys[ks:ke]
			args := make([]any, len(kChunk))
			for i, k := range kChunk {
				args[i] = k
			}
			q := `SELECT norm_k, scope, channel, block_id, slot FROM model_cache_norm WHERE norm_k IN (` + makePlaceholders(len(kChunk)) + `) ORDER BY norm_k ASC, created_at DESC`
			rows, qErr := s.readDB.Query(q, args...)
			if qErr != nil {
				continue
			}
			for rows.Next() {
				var nk []byte
				var r normDBRow
				if rows.Scan(&nk, &r.scope, &r.channel, &r.blockID, &r.slot) == nil {
					nh := hex.EncodeToString(nk)
					normDBMap[nh+"|"+r.scope] = r
					if opts.FallbackAny {
						normFbMap[nh] = append(normFbMap[nh], r)
					}
				}
			}
			_ = rows.Close()
		}
	}

	for _, i := range normItems {
	normResolveLoop:
		for _, sc := range metas[i].itemScopes {
			if cloudOnly && isLocalScope(sc) {
				continue
			}
			for _, nh := range metas[i].normHexes {
				nck := nh + "|" + sc
				if pn, ok := pendNormExact[nck]; ok && (!cloudOnly || (pn.entry.Channel != "local" && !isLocalScope(sc))) && s.validator(metas[i].item.Source, pn.entry.Translation) {
					metas[i].resolved = pn.entry.Translation
					if pn.entry.Channel == "local" {
						metas[i].resolvedSource = "local-cache"
					} else {
						metas[i].resolvedSource = "cloud-cache"
					}
					*statEvents = append(*statEvents, lookupStatEvent{scope: sc, hit: true})
					break normResolveLoop
				}
				if r, ok := normDBMap[nck]; ok && (!cloudOnly || (r.channel != "local" && !isLocalScope(sc))) {
					if rec, ok := s.readBlockRecord(r.blockID, r.slot); ok && s.validator(metas[i].item.Source, rec.Translation) {
						metas[i].resolved = rec.Translation
						if r.channel == "local" {
							metas[i].resolvedSource = "local-cache"
						} else {
							metas[i].resolvedSource = "cloud-cache"
						}
						*hitBlocks = append(*hitBlocks, r.blockID)
						*statEvents = append(*statEvents, lookupStatEvent{scope: sc, hit: true})
						break normResolveLoop
					}
				}
			}
		}
	}

	if opts.FallbackAny {
		// Snapshot pendingNormByKey once for all unresolved normItems.
		normFbPendHexes := make(map[string]struct{})
		var normFbIdxs []int
		for _, i := range normItems {
			if metas[i].resolved == "" {
				normFbIdxs = append(normFbIdxs, i)
				for _, nh := range metas[i].normHexes {
					normFbPendHexes[nh] = struct{}{}
				}
			}
		}
		if len(normFbPendHexes) > 0 {
			pendNormFbMap := make(map[string][]pendingNormItem)
			s.mu.RLock()
			for nh := range normFbPendHexes {
				if bucket := s.pendingNormByKey[nh]; len(bucket) > 0 {
					matched := make([]pendingNormItem, 0, len(bucket))
					for _, pn := range bucket {
						matched = append(matched, pn)
					}
					pendNormFbMap[nh] = matched
				}
			}
			s.mu.RUnlock()
			for _, i := range normFbIdxs {
			normPendFbLoop:
				for _, nh := range metas[i].normHexes {
					for _, pn := range pendNormFbMap[nh] {
						if cloudOnly && (pn.entry.Channel == "local" || isLocalScope(pn.entry.Scope)) {
							continue
						}
						if !matchGlossaryFallbackScope(pn.entry.Scope, metas[i].reqGlossarySuffixes) {
							continue
						}
						if s.validator(metas[i].item.Source, pn.entry.Translation) {
							metas[i].resolved = pn.entry.Translation
							metas[i].resolvedSource = "cache_fallback"
							*statEvents = append(*statEvents, lookupStatEvent{scope: pn.entry.Scope, hit: true})
							break normPendFbLoop
						}
					}
				}
			}
		}

		if len(normFbMap) > 0 {
			for _, i := range normFbIdxs {
				if metas[i].resolved != "" {
					continue
				}
				reqSufs := metas[i].reqGlossarySuffixes
			normFbResolveLoop:
				for _, nh := range metas[i].normHexes {
					for _, c := range normFbMap[nh] {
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
							break normFbResolveLoop
						}
					}
				}
			}
		}
	}
}
