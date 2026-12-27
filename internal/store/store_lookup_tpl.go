package store

import (
	"encoding/hex"
)

func (s *Store) lookupTemplateModelCache(metas []lookupMeta, enabledPacks []packState, opts LookupOptions, hitBlocks *[]string, statEvents *[]lookupStatEvent) {
	// 3c. Trusted template match (enabled packs -> ordered trusted scopes -> optional fallback).
	var tplItems []int
	for i := range metas {
		if metas[i].resolved != "" {
			continue
		}
		if tpl, vals := templatize(metas[i].item.Source); len(vals) > 0 && hasProse(tpl) {
			metas[i].tpl = tpl
			metas[i].tplVals = vals
			tplItems = append(tplItems, i)
		}
	}
	if len(tplItems) == 0 {
		return
	}

	// Pack templates.
	if len(enabledPacks) > 0 {
		type tplPackRow struct {
			transTpl string
			trust    string
		}
		packScopes := make([]string, 0, len(enabledPacks))
		packKeysMap := make(map[string][]byte)
		itemPackKeys := make(map[[2]int]string)
		for _, i := range tplItems {
			for pi, p := range enabledPacks {
				normPackSrc := NormalizeLang(p.SourceLang)
				normPackTgt := NormalizeLang(p.TargetLang)
				langOK := normPackSrc == "*" || normPackSrc == metas[i].normSrcLang || (metas[i].normSrcLang == "auto" && normPackSrc == metas[i].inferredLang)
				if !langOK || normPackTgt != metas[i].normTgtLang {
					continue
				}
				if p.Domain != "*" && p.Domain != metas[i].domain {
					continue
				}
				tk := ModelTemplateKey(metas[i].tpl, p.SourceLang, p.TargetLang)
				if tk == nil {
					continue
				}
				th := hex.EncodeToString(tk)
				itemPackKeys[[2]int{i, pi}] = th
				if _, ok := packKeysMap[th]; !ok {
					packKeysMap[th] = tk
				}
			}
		}
		for _, p := range enabledPacks {
			packScopes = append(packScopes, "pack:"+p.ID)
		}
		packTplMap := make(map[string]tplPackRow)
		if len(packKeysMap) > 0 {
			dbKeys := make([][]byte, 0, len(packKeysMap))
			for _, k := range packKeysMap {
				dbKeys = append(dbKeys, k)
			}
			for ks := 0; ks < len(dbKeys); ks += lookupBatchChunkSize {
				ke := min(ks+lookupBatchChunkSize, len(dbKeys))
				kChunk := dbKeys[ks:ke]
				for ss := 0; ss < len(packScopes); ss += lookupScopeChunkSize {
					se := min(ss+lookupScopeChunkSize, len(packScopes))
					sChunk := packScopes[ss:se]
					args := make([]any, 0, len(kChunk)+len(sChunk))
					for _, k := range kChunk {
						args = append(args, k)
					}
					for _, sc := range sChunk {
						args = append(args, sc)
					}
					q := `SELECT tpl_k, scope, trans_tpl, trust FROM cache_templates WHERE tpl_k IN (` + makePlaceholders(len(kChunk)) + `) AND scope IN (` + makePlaceholders(len(sChunk)) + `)`
					rows, qErr := s.readDB.Query(q, args...)
					if qErr != nil {
						continue
					}
					for rows.Next() {
						var tk []byte
						var sc string
						var r tplPackRow
						if rows.Scan(&tk, &sc, &r.transTpl, &r.trust) == nil {
							packTplMap[hex.EncodeToString(tk)+"|"+sc] = r
						}
					}
					_ = rows.Close()
				}
			}
		}
		for _, i := range tplItems {
			for pi, p := range enabledPacks {
				th, ok := itemPackKeys[[2]int{i, pi}]
				if !ok {
					continue
				}
				if r, ok := packTplMap[th+"|pack:"+p.ID]; ok && r.trust != "" {
					if filled, ok := fillTemplate(r.transTpl, metas[i].tplVals); ok && s.validator(metas[i].item.Source, filled) {
						metas[i].resolved = filled
						metas[i].resolvedSource = SourceCacheTemplate
						break
					}
				}
			}
		}
	}

	// Scope & fallback templates.
	var scopeTplItems []int
	tplPendNeeded := make([]string, 0)
	seenTplPend := make(map[string]struct{})
	for _, i := range tplItems {
		if metas[i].resolved != "" || (len(metas[i].itemScopes) == 0 && !opts.FallbackAny) {
			continue
		}
		tplKeys := make([][]byte, 0, len(metas[i].candidateLangs))
		tplHexes := make([]string, 0, len(metas[i].candidateLangs))
		for _, sl := range metas[i].candidateLangs {
			if tk := ModelTemplateKey(metas[i].tpl, sl, metas[i].normTgtLang); tk != nil {
				tplKeys = append(tplKeys, tk)
				tplHexes = append(tplHexes, hex.EncodeToString(tk))
			}
		}
		if len(tplKeys) == 0 {
			continue
		}
		metas[i].tplKeys = tplKeys
		metas[i].tplHexes = tplHexes
		scopeTplItems = append(scopeTplItems, i)
		for _, sc := range metas[i].itemScopes {
			if isLocalScope(sc) {
				continue
			}
			for _, th := range tplHexes {
				tck := th + "|" + sc
				if _, seen := seenTplPend[tck]; !seen {
					seenTplPend[tck] = struct{}{}
					tplPendNeeded = append(tplPendNeeded, tck)
				}
			}
		}
	}

	if len(scopeTplItems) == 0 {
		return
	}

	pendTplExact := make(map[string]pendingTplItem)
	if len(tplPendNeeded) > 0 {
		s.mu.RLock()
		for _, tck := range tplPendNeeded {
			if pt, ok := s.pendingTpl[tck]; ok {
				pendTplExact[tck] = pt
			}
		}
		s.mu.RUnlock()
	}

	tplDBKeysMap := make(map[string][]byte)
	for _, i := range scopeTplItems {
		firstMemHit := false
		for _, sc := range metas[i].itemScopes {
			if isLocalScope(sc) {
				continue
			}
			for _, th := range metas[i].tplHexes {
				if pt, ok := pendTplExact[th+"|"+sc]; ok && pt.trust != TemplateTrustNone {
					if filled, ok := fillTemplate(pt.transTpl, metas[i].tplVals); ok && s.validator(metas[i].item.Source, filled) {
						firstMemHit = true
						break
					}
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
		for j, th := range metas[i].tplHexes {
			if _, exists := tplDBKeysMap[th]; !exists {
				tplDBKeysMap[th] = metas[i].tplKeys[j]
			}
		}
	}

	type tplDBRow struct {
		scope    string
		channel  string
		blockID  string
		transTpl string
		trust    string
	}
	tplDBMap := make(map[string]tplDBRow)
	var tplFbMap map[string][]tplDBRow
	if opts.FallbackAny {
		tplFbMap = make(map[string][]tplDBRow)
	}
	if len(tplDBKeysMap) > 0 {
		dbKeys := make([][]byte, 0, len(tplDBKeysMap))
		for _, k := range tplDBKeysMap {
			dbKeys = append(dbKeys, k)
		}
		for ks := 0; ks < len(dbKeys); ks += lookupBatchChunkSize {
			ke := min(ks+lookupBatchChunkSize, len(dbKeys))
			kChunk := dbKeys[ks:ke]
			args := make([]any, len(kChunk))
			for i, k := range kChunk {
				args[i] = k
			}
			q := `SELECT tpl_k, scope, channel, block_id, trans_tpl, trust FROM cache_templates WHERE tpl_k IN (` + makePlaceholders(len(kChunk)) + `) AND channel != 'local' ORDER BY tpl_k ASC, created_at DESC`
			rows, qErr := s.readDB.Query(q, args...)
			if qErr != nil {
				continue
			}
			for rows.Next() {
				var tk []byte
				var r tplDBRow
				if rows.Scan(&tk, &r.scope, &r.channel, &r.blockID, &r.transTpl, &r.trust) == nil {
					th := hex.EncodeToString(tk)
					tplDBMap[th+"|"+r.scope] = r
					if opts.FallbackAny && r.channel != "pack" && r.trust != "" {
						tplFbMap[th] = append(tplFbMap[th], r)
					}
				}
			}
			_ = rows.Close()
		}
	}

	for _, i := range scopeTplItems {
	tplScopeResolveLoop:
		for _, sc := range metas[i].itemScopes {
			if isLocalScope(sc) {
				continue
			}
			for _, th := range metas[i].tplHexes {
				tck := th + "|" + sc
				if pt, ok := pendTplExact[tck]; ok && pt.trust != TemplateTrustNone {
					if filled, ok := fillTemplate(pt.transTpl, metas[i].tplVals); ok && s.validator(metas[i].item.Source, filled) {
						metas[i].resolved = filled
						metas[i].resolvedSource = SourceCacheTemplate
						*statEvents = append(*statEvents, lookupStatEvent{scope: sc, hit: true})
						break tplScopeResolveLoop
					}
				}
				if r, ok := tplDBMap[tck]; ok && r.trust != "" {
					if filled, ok := fillTemplate(r.transTpl, metas[i].tplVals); ok && s.validator(metas[i].item.Source, filled) {
						metas[i].resolved = filled
						metas[i].resolvedSource = SourceCacheTemplate
						*hitBlocks = append(*hitBlocks, r.blockID)
						*statEvents = append(*statEvents, lookupStatEvent{scope: sc, hit: true})
						break tplScopeResolveLoop
					}
				}
			}
		}
	}

	if opts.FallbackAny {
		tplFbPendHexes := make(map[string]struct{})
		var tplFbIdxs []int
		for _, i := range scopeTplItems {
			if metas[i].resolved == "" {
				tplFbIdxs = append(tplFbIdxs, i)
				for _, th := range metas[i].tplHexes {
					tplFbPendHexes[th] = struct{}{}
				}
			}
		}
		if len(tplFbPendHexes) > 0 {
			pendTplFbMap := make(map[string][]pendingTplItem)
			s.mu.RLock()
			for th := range tplFbPendHexes {
				if bucket := s.pendingTplByKey[th]; len(bucket) > 0 {
					matched := make([]pendingTplItem, 0, len(bucket))
					for _, pt := range bucket {
						matched = append(matched, pt)
					}
					pendTplFbMap[th] = matched
				}
			}
			s.mu.RUnlock()
			for _, i := range tplFbIdxs {
			tplPendFbLoop:
				for _, th := range metas[i].tplHexes {
					for _, pt := range pendTplFbMap[th] {
						if pt.trust == TemplateTrustNone || pt.entry.Channel == "local" || isLocalScope(pt.entry.Scope) {
							continue
						}
						if !matchGlossaryFallbackScope(pt.entry.Scope, metas[i].reqGlossarySuffixes) {
							continue
						}
						if filled, ok := fillTemplate(pt.transTpl, metas[i].tplVals); ok && s.validator(metas[i].item.Source, filled) {
							metas[i].resolved = filled
							metas[i].resolvedSource = SourceCacheTemplate
							*statEvents = append(*statEvents, lookupStatEvent{scope: pt.entry.Scope, hit: true})
							break tplPendFbLoop
						}
					}
				}
			}
		}

		if len(tplFbMap) > 0 {
			for _, i := range tplFbIdxs {
				if metas[i].resolved != "" {
					continue
				}
				reqSufs := metas[i].reqGlossarySuffixes
			tplFbResolveLoop:
				for _, th := range metas[i].tplHexes {
					for _, c := range tplFbMap[th] {
						if c.trust == "" || isLocalScope(c.scope) {
							continue
						}
						if !matchGlossaryFallbackScope(c.scope, reqSufs) {
							continue
						}
						if filled, ok := fillTemplate(c.transTpl, metas[i].tplVals); ok && s.validator(metas[i].item.Source, filled) {
							metas[i].resolved = filled
							metas[i].resolvedSource = SourceCacheTemplate
							*hitBlocks = append(*hitBlocks, c.blockID)
							*statEvents = append(*statEvents, lookupStatEvent{scope: c.scope, hit: true})
							break tplFbResolveLoop
						}
					}
				}
			}
		}
	}
}
