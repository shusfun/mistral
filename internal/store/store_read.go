package store

import (
	"context"
	"database/sql"
	"encoding/hex"
	"strings"
)

func (s *Store) readBlockRecord(blockID string, slot int) (*BlockRecord, bool) {
	if blockID == "" || slot < 0 {
		return nil, false
	}
	if blk, ok := s.decoded.Get(blockID); ok {
		return blk.readSlot(slot)
	}
	var codec int
	var rawBytes int64
	var data []byte
	err := s.db.QueryRow(`SELECT codec, raw_bytes, data FROM blocks WHERE id = ?`, blockID).Scan(&codec, &rawBytes, &data)
	if err != nil {
		return nil, false
	}
	raw, err := decompressBlock(data, codec, max(rawBytes+1024, 8*MiB))
	if err != nil {
		return nil, false
	}
	blk := parseDecodedBlock(raw)
	s.decoded.Set(blockID, blk, int64(len(raw))+256)
	return blk.readSlot(slot)
}

func (s *Store) LookupBatch(_ context.Context, items []LookupItem, opts LookupOptions) (LookupResult, error) {
	if len(items) == 0 {
		return LookupResult{Translations: []*string{}, Sources: []string{}}, nil
	}
	enabledPacks, err := s.enabledPacks()
	if err != nil {
		return LookupResult{}, err
	}

	out := make([]*string, len(items))
	sources := make([]string, len(items))
	hits := 0

	scopes := make([]string, 0, 2)
	if strings.TrimSpace(opts.PreferredScope) != "" {
		scopes = append(scopes, strings.TrimSpace(opts.PreferredScope))
	}
	if strings.TrimSpace(opts.FallbackScope) != "" && opts.FallbackScope != opts.PreferredScope {
		scopes = append(scopes, strings.TrimSpace(opts.FallbackScope))
	}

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

		var resolved string
		var resolvedSource string

		// 1. User revisions (exact domain -> *)
	revisionLoop:
		for _, dom := range candidateDomains {
			for _, sl := range candidateLangs {
				rk := DictKey(item.Source, sl, normTgtLang, dom)
				var blockID string
				var slot int
				err := s.db.QueryRow(`SELECT block_id, slot FROM revisions WHERE k = ? ORDER BY revision DESC LIMIT 1`, rk).Scan(&blockID, &slot)
				if err == nil {
					if rec, ok := s.readBlockRecord(blockID, slot); ok && s.validator(item.Source, rec.Translation) {
						resolved = rec.Translation
						resolvedSource = "user"
						break revisionLoop
					}
				}
			}
		}

		// 2. Enabled dictionary packs (ordered by priority DESC, id ASC)
		if resolved == "" {
			for _, p := range enabledPacks {
				normPackSrc := NormalizeLang(p.SourceLang)
				normPackTgt := NormalizeLang(p.TargetLang)
				langOK := normPackSrc == "*" || normPackSrc == normSrcLang || (normSrcLang == "auto" && normPackSrc == inferredLang)
				if !langOK || normPackTgt != normTgtLang {
					continue
				}
				if p.Domain != "*" && p.Domain != domain {
					continue
				}
				pk := DictKey(item.Source, p.SourceLang, p.TargetLang, p.Domain)
				var blockID sql.NullString
				var slot sql.NullInt64
				var deleted int
				err := s.db.QueryRow(
					`SELECT block_id, slot, deleted FROM pack_rows WHERE pack = ? AND k = ? AND vfrom >= ? AND vfrom <= ? AND (vto IS NULL OR vto > ?) ORDER BY vfrom DESC LIMIT 1`,
					p.ID, pk, p.Root, p.Active, p.Active,
				).Scan(&blockID, &slot, &deleted)
				if err == nil && deleted == 0 && blockID.Valid && slot.Valid {
					if rec, ok := s.readBlockRecord(blockID.String, int(slot.Int64)); ok && s.validator(item.Source, rec.Translation) {
						resolved = rec.Translation
						resolvedSource = "pack:" + p.ID
						break
					}
				}
			}
		}

		// 3. Cross-site model cache (preferred scope -> fallback scope)
		if resolved == "" && !opts.DictionaryOnly && len(scopes) > 0 {
		modelLoop:
			for _, sc := range scopes {
				for _, sl := range candidateLangs {
					baseKey := ModelBaseKey(item.Source, sl, normTgtLang)
					compoundKey := hex.EncodeToString(baseKey) + "|" + sc
					if hotVal, ok := s.hot.Get(compoundKey); ok {
						if s.validator(item.Source, hotVal) {
							resolved = hotVal
							if strings.HasPrefix(sc, "local:") {
								resolvedSource = "local-cache"
							} else {
								resolvedSource = "cloud-cache"
							}
							break modelLoop
						}
						s.hot.Delete(compoundKey)
					}

					s.mu.Lock()
					pend, hasPend := s.pending[compoundKey]
					s.mu.Unlock()
					if hasPend && s.validator(item.Source, pend.entry.Translation) {
						resolved = pend.entry.Translation
						if pend.entry.Channel == "local" {
							resolvedSource = "local-cache"
						} else {
							resolvedSource = "cloud-cache"
						}
						s.hot.Set(compoundKey, resolved, int64(len(item.Source)+len(resolved))+128)
						break modelLoop
					}

					var channel, blockID string
					var slot int
					err := s.db.QueryRow(`SELECT channel, block_id, slot FROM model_cache WHERE base_k = ? AND scope = ?`, baseKey, sc).Scan(&channel, &blockID, &slot)
					if err == nil {
						if rec, ok := s.readBlockRecord(blockID, slot); ok && s.validator(item.Source, rec.Translation) {
							resolved = rec.Translation
							if channel == "local" {
								resolvedSource = "local-cache"
							} else {
								resolvedSource = "cloud-cache"
							}
							s.hot.Set(compoundKey, resolved, int64(len(item.Source)+len(resolved))+128)
							break modelLoop
						}
					}
				}
			}
		}

		if resolved != "" {
			val := resolved
			out[idx] = &val
			sources[idx] = resolvedSource
			hits++
		} else {
			sources[idx] = "miss"
		}
	}

	s.mu.Lock()
	s.lookups += int64(len(items))
	s.hits += int64(hits)
	s.mu.Unlock()

	return LookupResult{
		Translations: out,
		Sources:      sources,
		Hits:         hits,
	}, nil
}

func (s *Store) ListRevisions(limit int) ([]RevisionEntry, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	rows, err := s.db.Query(`
		SELECT r.k, r.revision, r.source_lang, r.target_lang, r.domain, r.block_id, r.slot, r.created_at, r.trace_id
		FROM revisions r
		INNER JOIN (
			SELECT k, MAX(revision) AS max_rev FROM revisions GROUP BY k
		) latest ON r.k = latest.k AND r.revision = latest.max_rev
		ORDER BY r.created_at DESC
		LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type rawRow struct {
		key       []byte
		revision  int
		srcLang   string
		tgtLang   string
		domain    string
		blockID   string
		slot      int
		createdAt int64
		traceID   string
	}
	var pendingRows []rawRow
	for rows.Next() {
		var item rawRow
		if err := rows.Scan(&item.key, &item.revision, &item.srcLang, &item.tgtLang, &item.domain, &item.blockID, &item.slot, &item.createdAt, &item.traceID); err != nil {
			return nil, err
		}
		pendingRows = append(pendingRows, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]RevisionEntry, 0, len(pendingRows))
	for _, r := range pendingRows {
		rec, ok := s.readBlockRecord(r.blockID, r.slot)
		if !ok {
			continue
		}
		out = append(out, RevisionEntry{
			KeyHex:      hex.EncodeToString(r.key),
			Source:      rec.Source,
			Translation: rec.Translation,
			SourceLang:  r.srcLang,
			TargetLang:  r.tgtLang,
			Domain:      r.domain,
			Revision:    r.revision,
			CreatedAt:   r.createdAt,
			TraceID:     r.traceID,
		})
	}
	return out, nil
}

func (s *Store) RevisionHistory(source, sourceLang, targetLang, domain string) ([]RevisionEntry, error) {
	srcLang := NormalizeLang(sourceLang)
	tgtLang := NormalizeLang(targetLang)
	if tgtLang == "auto" || tgtLang == "*" {
		tgtLang = "zh-CN"
	}
	dom := NormalizeDomain(domain)
	key := DictKey(source, srcLang, tgtLang, dom)
	rows, err := s.db.Query(`SELECT revision, block_id, slot, created_at, trace_id FROM revisions WHERE k = ? ORDER BY revision DESC LIMIT 20`, key)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type item struct {
		rev       int
		blockID   string
		slot      int
		createdAt int64
		traceID   string
	}
	var raw []item
	for rows.Next() {
		var it item
		if err := rows.Scan(&it.rev, &it.blockID, &it.slot, &it.createdAt, &it.traceID); err != nil {
			return nil, err
		}
		raw = append(raw, it)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]RevisionEntry, 0, len(raw))
	for _, it := range raw {
		if rec, ok := s.readBlockRecord(it.blockID, it.slot); ok {
			out = append(out, RevisionEntry{
				KeyHex:      hex.EncodeToString(key),
				Source:      rec.Source,
				Translation: rec.Translation,
				SourceLang:  srcLang,
				TargetLang:  tgtLang,
				Domain:      dom,
				Revision:    it.rev,
				CreatedAt:   it.createdAt,
				TraceID:     it.traceID,
			})
		}
	}
	return out, nil
}
