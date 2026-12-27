package store

import (
	"context"
	"database/sql"
	"encoding/hex"
	"sort"
	"strings"
)

func (s *Store) readBlockRecord(blockID string, slot int) (*BlockRecord, bool) {
	if blockID == "" || slot < 0 {
		return nil, false
	}
	if blk, ok := s.decoded.Get(blockID); ok {
		return blk.readSlot(slot)
	}
	s.blockFlightMu.Lock()
	if blk, ok := s.decoded.Get(blockID); ok {
		s.blockFlightMu.Unlock()
		return blk.readSlot(slot)
	}
	if f, inFlight := s.blockFlights[blockID]; inFlight {
		s.blockFlightMu.Unlock()
		<-f.done
		if f.blk == nil {
			return nil, false
		}
		return f.blk.readSlot(slot)
	}
	f := &blockFlight{done: make(chan struct{})}
	if s.blockFlights == nil {
		s.blockFlights = make(map[string]*blockFlight)
	}
	s.blockFlights[blockID] = f
	s.blockFlightMu.Unlock()

	defer func() {
		s.blockFlightMu.Lock()
		delete(s.blockFlights, blockID)
		close(f.done)
		s.blockFlightMu.Unlock()
	}()

	var codec int
	var rawBytes int64
	var data []byte
	err := s.readDB.QueryRow(`SELECT codec, raw_bytes, data FROM blocks WHERE id = ?`, blockID).Scan(&codec, &rawBytes, &data)
	if err != nil {
		return nil, false
	}
	raw, err := decompressBlock(data, codec, max(rawBytes+1024, 8*MiB))
	if err != nil {
		return nil, false
	}
	blk := parseDecodedBlock(raw)
	f.blk = blk
	s.decoded.Set(blockID, blk, blk.estimatedBytes())
	return blk.readSlot(slot)
}

func dedupStrings(in []string) []string {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, v := range in {
		if seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	return out
}

const lookupBatchChunkSize = 500
const lookupScopeChunkSize = 50

func glossarySuffixGroupKey(required map[string]bool) string {
	if len(required) == 0 {
		return ""
	}
	sufs := make([]string, 0, len(required))
	for suf := range required {
		sufs = append(sufs, suf)
	}
	sort.Strings(sufs)
	return strings.Join(sufs, ",")
}

func makePlaceholders(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.TrimRight(strings.Repeat("?,", n), ",")
}

type lookupMeta struct {
	item                LookupItem
	normSrcLang         string
	normTgtLang         string
	inferredLang        string
	candidateLangs      []string
	domain              string
	candidateDomains    []string
	itemScopes          []string
	reqGlossarySuffixes map[string]bool
	sufGroupKey         string
	revKeys             [][]byte
	revHexes            []string
	baseKeys            [][]byte
	baseHexes           []string
	normKeys            [][]byte
	normHexes           []string
	tpl                 string
	tplVals             []slotVal
	tplKeys             [][]byte
	tplHexes            []string
	resolved            string
	resolvedSource      string
}

type lookupStatEvent struct {
	scope string
	hit   bool
}

func (s *Store) LookupBatch(_ context.Context, items []LookupItem, opts LookupOptions) (LookupResult, error) {
	if len(items) == 0 {
		return LookupResult{Translations: []*string{}, Sources: []string{}}, nil
	}
	enabledPacks, err := s.enabledPacks()
	if err != nil {
		return LookupResult{}, err
	}

	var baseScopes []string
	if len(opts.Scopes) > 0 {
		for _, sc := range opts.Scopes {
			if t := strings.TrimSpace(sc); t != "" {
				baseScopes = append(baseScopes, t)
			}
		}
		baseScopes = dedupStrings(baseScopes)
	} else {
		if strings.TrimSpace(opts.PreferredScope) != "" {
			baseScopes = append(baseScopes, strings.TrimSpace(opts.PreferredScope))
		}
		if strings.TrimSpace(opts.FallbackScope) != "" && opts.FallbackScope != opts.PreferredScope {
			baseScopes = append(baseScopes, strings.TrimSpace(opts.FallbackScope))
		}
	}

	cloudOnly := strings.TrimSpace(opts.MinCacheTier) == CacheTierCloud

	checkRevs := s.hasRevisions.Load()
	metas := make([]lookupMeta, len(items))
	for idx, item := range items {
		normSrcLang := NormalizeLang(item.SourceLang)
		normTgtLang := NormalizeLang(item.TargetLang)
		if normTgtLang == "auto" || normTgtLang == "*" {
			normTgtLang = "zh-CN"
		}
		inferredLang := normSrcLang
		if normSrcLang == "auto" {
			inferredLang = InferScriptLang(item.Source)
		}
		candidateLangs := []string{normSrcLang}
		if inferredLang != normSrcLang && inferredLang != "auto" {
			candidateLangs = append(candidateLangs, inferredLang)
		}
		if normSrcLang != "auto" {
			candidateLangs = append(candidateLangs, "auto")
		}
		candidateLangs = dedupStrings(candidateLangs)

		domain := strings.TrimSpace(item.Domain)
		candidateDomains := []string{domain}
		if domain != "*" {
			candidateDomains = append(candidateDomains, "*")
		}
		if domain != "" {
			candidateDomains = append(candidateDomains, "")
		}
		candidateDomains = dedupStrings(candidateDomains)

		itemScopes := baseScopes
		if idx < len(opts.ItemScopes) && len(opts.ItemScopes[idx]) > 0 {
			itemScopes = opts.ItemScopes[idx]
		}
		reqSufs := requiredGlossarySuffixes(itemScopes, cloudOnly)

		var revKeys [][]byte
		var revHexes []string
		if checkRevs {
			revCount := len(candidateDomains) * len(candidateLangs)
			revKeys = make([][]byte, 0, revCount)
			revHexes = make([]string, 0, revCount)
			for _, dom := range candidateDomains {
				for _, sl := range candidateLangs {
					rk := DictKey(item.Source, sl, normTgtLang, dom)
					revKeys = append(revKeys, rk)
					revHexes = append(revHexes, hex.EncodeToString(rk))
				}
			}
		}

		metas[idx] = lookupMeta{
			item:                item,
			normSrcLang:         normSrcLang,
			normTgtLang:         normTgtLang,
			inferredLang:        inferredLang,
			candidateLangs:      candidateLangs,
			domain:              domain,
			candidateDomains:    candidateDomains,
			itemScopes:          itemScopes,
			reqGlossarySuffixes: reqSufs,
			sufGroupKey:         glossarySuffixGroupKey(reqSufs),
			revKeys:             revKeys,
			revHexes:            revHexes,
		}
	}

	// Stage 1: User revisions (batched IN query, latest revision per key).
	if checkRevs {
		s.lookupRevisions(metas)
	}

	// Stage 2: Enabled dictionary packs (only when enabled packs exist).
	if len(enabledPacks) > 0 {
		s.lookupEnabledPacks(metas, enabledPacks)
	}

	// Deferred stats & block hit updates flushed in a single lock acquisition at the end.
	var hitBlocks []string
	var statEvents []lookupStatEvent

	// Stage 3: Cross-site model cache.
	if !opts.DictionaryOnly {
		itemsNeedModel := s.lookupExactModelCache(metas, opts, cloudOnly, &hitBlocks, &statEvents)
		s.lookupNormModelCache(metas, itemsNeedModel, opts, cloudOnly, &hitBlocks, &statEvents)
		s.lookupTemplateModelCache(metas, enabledPacks, opts, &hitBlocks, &statEvents)
	}

	out := make([]*string, len(items))
	sources := make([]string, len(items))
	hits := 0
	for i := range metas {
		if metas[i].resolved != "" {
			val := metas[i].resolved
			out[i] = &val
			sources[i] = metas[i].resolvedSource
			hits++
		} else {
			sources[i] = "miss"
		}
	}

	s.mu.Lock()
	if len(hitBlocks) > 0 {
		if s.dirtyUsed == nil {
			s.dirtyUsed = make(map[string]int64)
		}
		for _, bid := range hitBlocks {
			if bid != "" {
				s.useSeq++
				s.dirtyUsed[bid] = s.useSeq
			}
		}
	}
	for _, ev := range statEvents {
		s.recordScopeStatLocked(ev.scope, ev.hit)
	}
	s.lookups += int64(len(items))
	s.hits += int64(hits)
	s.mu.Unlock()

	return LookupResult{
		Translations: out,
		Sources:      sources,
		Hits:         hits,
	}, nil
}

func (s *Store) lookupRevisions(metas []lookupMeta) {
	type revRow struct {
		blockID  string
		slot     int
		revision int
	}
	uniqueRevKeys := make([][]byte, 0, len(metas)*2)
	seenRevHex := make(map[string]struct{}, len(metas)*2)
	for i := range metas {
		for j, rh := range metas[i].revHexes {
			if _, ok := seenRevHex[rh]; !ok {
				seenRevHex[rh] = struct{}{}
				uniqueRevKeys = append(uniqueRevKeys, metas[i].revKeys[j])
			}
		}
	}
	revMap := make(map[string]revRow)
	for start := 0; start < len(uniqueRevKeys); start += lookupBatchChunkSize {
		end := min(start+lookupBatchChunkSize, len(uniqueRevKeys))
		chunk := uniqueRevKeys[start:end]
		args := make([]any, len(chunk))
		for i, k := range chunk {
			args[i] = k
		}
		q := `SELECT k, block_id, slot, revision FROM revisions WHERE k IN (` + makePlaceholders(len(chunk)) + `) ORDER BY k ASC, revision DESC`
		rows, qErr := s.readDB.Query(q, args...)
		if qErr != nil {
			continue
		}
		for rows.Next() {
			var k []byte
			var r revRow
			if rows.Scan(&k, &r.blockID, &r.slot, &r.revision) == nil {
				kh := hex.EncodeToString(k)
				if prev, exists := revMap[kh]; !exists || r.revision > prev.revision {
					revMap[kh] = r
				}
			}
		}
		_ = rows.Close()
	}
	for i := range metas {
		for _, rh := range metas[i].revHexes {
			if r, ok := revMap[rh]; ok {
				if rec, ok := s.readBlockRecord(r.blockID, r.slot); ok && s.validator(metas[i].item.Source, rec.Translation) {
					metas[i].resolved = rec.Translation
					metas[i].resolvedSource = "user"
					break
				}
			}
		}
	}
}

func (s *Store) lookupEnabledPacks(metas []lookupMeta, enabledPacks []packState) {
	type packRow struct {
		blockID sql.NullString
		slot    sql.NullInt64
		deleted int
		vfrom   int
	}
	for _, p := range enabledPacks {
		normPackSrc := NormalizeLang(p.SourceLang)
		normPackTgt := NormalizeLang(p.TargetLang)
		var matchIdx []int
		var matchKeyHex []string
		uniquePackKeys := make([][]byte, 0)
		seenPackHex := make(map[string]struct{})
		for i := range metas {
			if metas[i].resolved != "" {
				continue
			}
			langOK := normPackSrc == "*" || normPackSrc == metas[i].normSrcLang || (metas[i].normSrcLang == "auto" && normPackSrc == metas[i].inferredLang)
			if !langOK || normPackTgt != metas[i].normTgtLang {
				continue
			}
			if p.Domain != "*" && p.Domain != metas[i].domain {
				continue
			}
			pk := DictKey(metas[i].item.Source, p.SourceLang, p.TargetLang, p.Domain)
			pkh := hex.EncodeToString(pk)
			matchIdx = append(matchIdx, i)
			matchKeyHex = append(matchKeyHex, pkh)
			if _, ok := seenPackHex[pkh]; !ok {
				seenPackHex[pkh] = struct{}{}
				uniquePackKeys = append(uniquePackKeys, pk)
			}
		}
		if len(uniquePackKeys) == 0 {
			continue
		}
		packMap := make(map[string]packRow, len(uniquePackKeys))
		for start := 0; start < len(uniquePackKeys); start += lookupBatchChunkSize {
			end := min(start+lookupBatchChunkSize, len(uniquePackKeys))
			chunk := uniquePackKeys[start:end]
			args := make([]any, 0, len(chunk)+4)
			args = append(args, p.ID)
			for _, k := range chunk {
				args = append(args, k)
			}
			args = append(args, p.Root, p.Active, p.Active)
			q := `SELECT k, block_id, slot, deleted, vfrom FROM pack_rows WHERE pack = ? AND k IN (` + makePlaceholders(len(chunk)) + `) AND vfrom >= ? AND vfrom <= ? AND (vto IS NULL OR vto > ?) ORDER BY k ASC, vfrom DESC`
			rows, qErr := s.readDB.Query(q, args...)
			if qErr != nil {
				continue
			}
			for rows.Next() {
				var k []byte
				var pr packRow
				if rows.Scan(&k, &pr.blockID, &pr.slot, &pr.deleted, &pr.vfrom) == nil {
					kh := hex.EncodeToString(k)
					if prev, exists := packMap[kh]; !exists || pr.vfrom > prev.vfrom {
						packMap[kh] = pr
					}
				}
			}
			_ = rows.Close()
		}
		for mi, idx := range matchIdx {
			if metas[idx].resolved != "" {
				continue
			}
			if pr, ok := packMap[matchKeyHex[mi]]; ok && pr.deleted == 0 && pr.blockID.Valid && pr.slot.Valid {
				if rec, ok := s.readBlockRecord(pr.blockID.String, int(pr.slot.Int64)); ok && s.validator(metas[idx].item.Source, rec.Translation) {
					metas[idx].resolved = rec.Translation
					metas[idx].resolvedSource = "pack:" + p.ID
				}
			}
		}
	}
}
