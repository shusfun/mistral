package store

import (
	"sort"
	"time"
)

func (s *Store) Flush() error {
	s.flushMu.Lock()
	modelErr := s.flushLocked()
	s.flushMu.Unlock()
	usageErr := s.flushUsage()
	if modelErr != nil {
		return modelErr
	}
	return usageErr
}

func (s *Store) flushLocked() error {
	s.mu.Lock()
	if s.flushTimer != nil {
		s.flushTimer.Stop()
		s.flushTimer = nil
	}
	if len(s.pending) == 0 {
		s.mu.Unlock()
		return nil
	}
	batch := make(map[string]pendingModelItem, len(s.pending))
	for k, v := range s.pending {
		batch[k] = v
	}
	s.mu.Unlock()

	byChannel := map[string][]struct {
		compound string
		item     pendingModelItem
	}{}
	for k, v := range batch {
		byChannel[v.entry.Channel] = append(byChannel[v.entry.Channel], struct {
			compound string
			item     pendingModelItem
		}{compound: k, item: v})
	}

	type sealedBlock struct {
		id       string
		channel  string
		codec    int
		rawBytes int
		data     []byte
		items    []struct {
			compound string
			item     pendingModelItem
		}
	}

	var sealed []sealedBlock
	var incomingBytes int64
	for ch, listItems := range byChannel {
		sort.Slice(listItems, func(i, j int) bool { return listItems[i].compound < listItems[j].compound })
		const chunkTarget = 256 * 1024
		for start := 0; start < len(listItems); {
			end := start
			cur := 0
			for end < len(listItems) && (cur == 0 || cur < chunkTarget) {
				cur += len(listItems[end].item.entry.Source) + len(listItems[end].item.entry.Translation) + 96
				end++
			}
			slice := listItems[start:end]
			recs := make([]BlockRecord, len(slice))
			for i, it := range slice {
				recs[i] = BlockRecord{
					Source:      it.item.entry.Source,
					Translation: it.item.entry.Translation,
					SourceLang:  it.item.entry.SourceLang,
					TargetLang:  it.item.entry.TargetLang,
					Scope:       it.item.entry.Scope,
				}
			}
			raw, err := encodeBlockLines(recs)
			if err != nil {
				return err
			}
			codec, packed := compressBlock(raw)
			bid := SHA256Hex(raw)
			sealed = append(sealed, sealedBlock{
				id:       bid,
				channel:  ch,
				codec:    codec,
				rawBytes: len(raw),
				data:     packed,
				items:    slice,
			})
			incomingBytes += int64(len(packed)) + int64(len(slice))*96
			start = end
		}
	}

	_ = s.trimModelCacheLocked(incomingBytes)

	now := time.Now().UnixMilli()
	s.mu.Lock()
	dirtySnap := make(map[string]int64, len(s.dirtyUsed))
	for bid, u := range s.dirtyUsed {
		dirtySnap[bid] = u
	}
	blockSeqs := make([]int64, len(sealed))
	for i := range sealed {
		s.useSeq++
		blockSeqs[i] = s.useSeq
	}
	s.mu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtBlock, err := tx.Prepare(`INSERT OR IGNORE INTO blocks(id, codec, raw_bytes, data) VALUES(?, ?, ?, ?)`)
	if err != nil {
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtModelBlock, err := tx.Prepare(`INSERT OR IGNORE INTO model_blocks(block_id, channel, bytes, created_at, used_seq) VALUES(?, ?, ?, ?, ?)`)
	if err != nil {
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtModelBlockSeq, err := tx.Prepare(`UPDATE model_blocks SET used_seq = MAX(used_seq, ?) WHERE block_id = ?`)
	if err != nil {
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtSelCache, err := tx.Prepare(`SELECT block_id FROM model_cache WHERE base_k = ? AND scope = ?`)
	if err != nil {
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtInsCache, err := tx.Prepare(
		`INSERT INTO model_cache(base_k, scope, channel, block_id, slot, created_at)
		 VALUES(?, ?, ?, ?, ?, ?)
		 ON CONFLICT(base_k, scope) DO UPDATE SET channel=excluded.channel, block_id=excluded.block_id, slot=excluded.slot, created_at=excluded.created_at`,
	)
	if err != nil {
		_ = stmtSelCache.Close()
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtSelNorm, err := tx.Prepare(`SELECT block_id FROM model_cache_norm WHERE norm_k = ? AND scope = ?`)
	if err != nil {
		_ = stmtInsCache.Close()
		_ = stmtSelCache.Close()
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtInsNorm, err := tx.Prepare(
		`INSERT INTO model_cache_norm(norm_k, scope, base_k, channel, block_id, slot, created_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(norm_k, scope) DO UPDATE SET base_k=excluded.base_k, channel=excluded.channel, block_id=excluded.block_id, slot=excluded.slot, created_at=excluded.created_at`,
	)
	if err != nil {
		_ = stmtSelNorm.Close()
		_ = stmtInsCache.Close()
		_ = stmtSelCache.Close()
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtSelTpl, err := tx.Prepare(`SELECT block_id FROM cache_templates WHERE tpl_k = ? AND scope = ?`)
	if err != nil {
		_ = stmtInsNorm.Close()
		_ = stmtSelNorm.Close()
		_ = stmtInsCache.Close()
		_ = stmtSelCache.Close()
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtInsTpl, err := tx.Prepare(
		`INSERT INTO cache_templates(tpl_k, scope, source_k, channel, trust, block_id, slot, trans_tpl, created_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(tpl_k, scope) DO UPDATE SET source_k=excluded.source_k, channel=excluded.channel, trust=excluded.trust, block_id=excluded.block_id, slot=excluded.slot, trans_tpl=excluded.trans_tpl, created_at=excluded.created_at`,
	)
	if err != nil {
		_ = stmtSelTpl.Close()
		_ = stmtInsNorm.Close()
		_ = stmtSelNorm.Close()
		_ = stmtInsCache.Close()
		_ = stmtSelCache.Close()
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	stmtsClosed := false
	closeStmts := func() {
		if stmtsClosed {
			return
		}
		stmtsClosed = true
		_ = stmtInsTpl.Close()
		_ = stmtSelTpl.Close()
		_ = stmtInsNorm.Close()
		_ = stmtSelNorm.Close()
		_ = stmtInsCache.Close()
		_ = stmtSelCache.Close()
		_ = stmtModelBlockSeq.Close()
		_ = stmtModelBlock.Close()
		_ = stmtBlock.Close()
	}
	defer closeStmts()

	replacedBlocks := make(map[string]bool)
	var addedModelBytes int64
	for i, b := range sealed {
		if _, err := stmtBlock.Exec(b.id, b.codec, b.rawBytes, b.data); err != nil {
			closeStmts()
			_ = tx.Rollback()
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
		estBytes := int64(len(b.data)) + int64(len(b.items))*96
		for _, it := range b.items {
			if it.item.transTpl != "" {
				estBytes += int64(len(it.item.transTpl)) + 64
			}
		}
		mbRes, err := stmtModelBlock.Exec(b.id, b.channel, estBytes, now, blockSeqs[i])
		if err != nil {
			closeStmts()
			_ = tx.Rollback()
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
		if n, _ := mbRes.RowsAffected(); n > 0 {
			addedModelBytes += estBytes
		}
		if _, err := stmtModelBlockSeq.Exec(blockSeqs[i], b.id); err != nil {
			closeStmts()
			_ = tx.Rollback()
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
		for slot, it := range b.items {
			var prevBlockID string
			if err := stmtSelCache.QueryRow(it.item.baseKey, it.item.entry.Scope).Scan(&prevBlockID); err == nil && prevBlockID != "" && prevBlockID != b.id {
				replacedBlocks[prevBlockID] = true
			}
			if _, err := stmtInsCache.Exec(it.item.baseKey, it.item.entry.Scope, b.channel, b.id, slot, now); err != nil {
				closeStmts()
				_ = tx.Rollback()
				s.setWriteError("CACHE_COMMIT_FAILED")
				return err
			}
			if len(it.item.normKey) > 0 {
				var prevNormBlockID string
				if err := stmtSelNorm.QueryRow(it.item.normKey, it.item.entry.Scope).Scan(&prevNormBlockID); err == nil && prevNormBlockID != "" && prevNormBlockID != b.id {
					replacedBlocks[prevNormBlockID] = true
				}
				if _, err := stmtInsNorm.Exec(it.item.normKey, it.item.entry.Scope, it.item.baseKey, b.channel, b.id, slot, now); err != nil {
					closeStmts()
					_ = tx.Rollback()
					s.setWriteError("CACHE_COMMIT_FAILED")
					return err
				}
			}
			if len(it.item.tplKey) > 0 && it.item.transTpl != "" && it.item.trust != TemplateTrustNone && b.channel != "local" {
				var prevTplBlockID string
				if err := stmtSelTpl.QueryRow(it.item.tplKey, it.item.entry.Scope).Scan(&prevTplBlockID); err == nil && prevTplBlockID != "" && prevTplBlockID != b.id {
					replacedBlocks[prevTplBlockID] = true
				}
				if _, err := stmtInsTpl.Exec(it.item.tplKey, it.item.entry.Scope, it.item.baseKey, b.channel, string(it.item.trust), b.id, slot, it.item.transTpl, now); err != nil {
					closeStmts()
					_ = tx.Rollback()
					s.setWriteError("CACHE_COMMIT_FAILED")
					return err
				}
			}
		}
	}
	for bid, u := range dirtySnap {
		if _, err := stmtModelBlockSeq.Exec(u, bid); err != nil {
			closeStmts()
			_ = tx.Rollback()
			s.setWriteError("CACHE_COMMIT_FAILED")
			return err
		}
	}
	closeStmts()

	orphanModelBlocks, freedBytes, err := cleanupOrphanModelBlocksTx(tx, s.decoded, replacedBlocks)
	if err != nil {
		_ = tx.Rollback()
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	if err := tx.Commit(); err != nil {
		s.setWriteError("CACHE_COMMIT_FAILED")
		return err
	}
	s.addModelBytes(addedModelBytes - freedBytes)
	s.dbWrites.Add(1)

	s.mu.Lock()
	for _, bid := range orphanModelBlocks {
		delete(s.dirtyUsed, bid)
	}
	for k, committed := range batch {
		if cur, ok := s.pending[k]; ok && cur.entry.Translation == committed.entry.Translation {
			s.pendingBytes -= cur.bytes
			delete(s.pending, k)
			if cur.normCompound != "" {
				if pn, ok := s.pendingNorm[cur.normCompound]; ok && pn.ownerCompound == k && pn.entry.Translation == committed.entry.Translation {
					s.deletePendingNormLocked(cur.normHex, cur.normCompound)
				}
			}
			if cur.tplCompound != "" {
				if pt, ok := s.pendingTpl[cur.tplCompound]; ok && pt.ownerCompound == k && pt.entry.Translation == committed.entry.Translation {
					s.deletePendingTplLocked(cur.tplHex, cur.tplCompound)
				}
			}
		}
	}
	for bid, flushedSeq := range dirtySnap {
		if cur, ok := s.dirtyUsed[bid]; ok && cur == flushedSeq {
			delete(s.dirtyUsed, bid)
		}
	}
	if s.pendingBytes < 0 {
		s.pendingBytes = 0
	}
	s.writeError = ""
	s.mu.Unlock()

	for _, b := range sealed {
		for _, it := range b.items {
			s.hot.Set(it.compound, hotCacheEntry{value: it.item.entry.Translation, blockID: b.id}, int64(len(it.item.entry.Source)+len(it.item.entry.Translation))+128)
		}
	}

	return s.trimModelCacheLocked(0)
}
