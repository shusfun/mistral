package store

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"io"
	"sync/atomic"
)

const (
	codecRaw  = 0
	codecGzip = 1
)

type BlockRecord struct {
	Source      string `json:"source"`
	Translation string `json:"translation,omitempty"`
	SourceLang  string `json:"sourceLang,omitempty"`
	TargetLang  string `json:"targetLang,omitempty"`
	Domain      string `json:"domain,omitempty"`
	Scope       string `json:"scope,omitempty"`
	Deleted     bool   `json:"deleted,omitempty"`
}

type decodedBlock struct {
	raw     []byte
	offsets []int
	slots   []atomic.Pointer[BlockRecord]
}

func encodeBlockLines[T any](items []T) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	for _, it := range items {
		if err := enc.Encode(it); err != nil {
			return nil, err
		}
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

func compressBlock(raw []byte) (int, []byte) {
	if len(raw) < 256 {
		return codecRaw, raw
	}
	var buf bytes.Buffer
	gw, err := gzip.NewWriterLevel(&buf, gzip.DefaultCompression)
	if err != nil {
		return codecRaw, raw
	}
	if _, err := gw.Write(raw); err != nil {
		_ = gw.Close()
		return codecRaw, raw
	}
	if err := gw.Close(); err != nil {
		return codecRaw, raw
	}
	if buf.Len()+32 < len(raw) {
		return codecGzip, buf.Bytes()
	}
	return codecRaw, raw
}

func decompressBlock(data []byte, codec int, maxRawBytes int64) ([]byte, error) {
	if maxRawBytes <= 0 {
		maxRawBytes = 8 * MiB
	}
	switch codec {
	case codecRaw:
		if int64(len(data)) > maxRawBytes {
			return nil, errors.New("BLOCK_SIZE_LIMIT")
		}
		return data, nil
	case codecGzip:
		gr, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return nil, errors.New("CORRUPTED_BLOCK_GZIP")
		}
		defer gr.Close()
		raw, err := io.ReadAll(io.LimitReader(gr, maxRawBytes+1))
		if err != nil {
			return nil, errors.New("CORRUPTED_BLOCK_GZIP")
		}
		if int64(len(raw)) > maxRawBytes {
			return nil, errors.New("BLOCK_SIZE_LIMIT")
		}
		return raw, nil
	default:
		return nil, errors.New("UNKNOWN_BLOCK_CODEC")
	}
}

func parseDecodedBlock(raw []byte) *decodedBlock {
	offsets := []int{0}
	for i := 0; i < len(raw); i++ {
		if raw[i] == '\n' && i+1 < len(raw) {
			offsets = append(offsets, i+1)
		}
	}
	return &decodedBlock{
		raw:     raw,
		offsets: offsets,
		slots:   make([]atomic.Pointer[BlockRecord], len(offsets)),
	}
}

func (b *decodedBlock) estimatedBytes() int64 {
	if b == nil {
		return 256
	}
	return int64(len(b.raw))*2 + int64(len(b.offsets))*64 + 256
}

func (b *decodedBlock) readSlot(slot int) (*BlockRecord, bool) {
	if b == nil || slot < 0 || slot >= len(b.offsets) {
		return nil, false
	}
	if cached := b.slots[slot].Load(); cached != nil {
		return cached, true
	}
	start := b.offsets[slot]
	end := len(b.raw)
	if slot+1 < len(b.offsets) {
		end = b.offsets[slot+1] - 1
	}
	for end > start && (b.raw[end-1] == '\n' || b.raw[end-1] == '\r') {
		end--
	}
	if end <= start {
		return nil, false
	}
	var rec BlockRecord
	if err := json.Unmarshal(b.raw[start:end], &rec); err != nil {
		return nil, false
	}
	b.slots[slot].Store(&rec)
	return &rec, true
}

func decodeAllRecords(raw []byte) ([]BlockRecord, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil
	}
	lines := bytes.Split(trimmed, []byte("\n"))
	out := make([]BlockRecord, 0, len(lines))
	for _, line := range lines {
		line = bytes.TrimRight(line, "\r")
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var rec BlockRecord
		if err := json.Unmarshal(line, &rec); err != nil {
			return nil, errors.New("INVALID_PACK_ENTRY")
		}
		out = append(out, rec)
	}
	return out, nil
}
