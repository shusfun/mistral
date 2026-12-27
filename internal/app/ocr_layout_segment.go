package app

import (
	"math"
	"sort"
	"strings"
)

func segmentColumnBlocks(colLines []ocrLineGeom) [][]ocrLineGeom {
	rows := mergeSameVisualRow(colLines)
	if len(rows) <= 1 {
		if len(rows) == 0 {
			return nil
		}
		return [][]ocrLineGeom{rows}
	}

	heights := make([]float64, len(rows))
	lefts := make([]float64, len(rows))
	rights := make([]float64, len(rows))
	for i, r := range rows {
		heights[i] = r.h
		lefts[i] = r.x0
		rights[i] = r.x1
	}
	medH := medianFloat(heights)
	colLeft := percentileFloat(lefts, 0.15)
	colRight := percentileFloat(rights, 0.85)
	colSpan := math.Max(1, colRight-colLeft)

	var intraGaps []float64
	for i := 1; i < len(rows); i++ {
		gap := rows[i].y0 - rows[i-1].y1
		if gap >= -0.3*medH && gap <= 1.2*medH {
			intraGaps = append(intraGaps, math.Max(0, gap))
		}
	}
	baseGap := 0.35 * medH
	if len(intraGaps) > 0 {
		baseGap = medianFloat(intraGaps)
	}

	_, matchersErr := ensureRebuildMatchers()
	type fenceState struct {
		char   rune
		length int
	}
	var fence *fenceState
	if matchersErr == nil {
		if open, ok := parseFenceMarkerGo(rows[0].text); ok {
			fence = &fenceState{char: open.char, length: open.length}
		}
	}

	var blocks [][]ocrLineGeom
	cur := []ocrLineGeom{rows[0]}

	for i := 1; i < len(rows); i++ {
		prev := rows[i-1]
		nxt := rows[i]
		if fence != nil {
			cur = append(cur, nxt)
			if isClosingFenceGo(nxt.text, fence.char, fence.length) {
				fence = nil
			}
			continue
		}
		if matchersErr == nil {
			if open, ok := parseFenceMarkerGo(nxt.text); ok {
				blocks = append(blocks, cur)
				cur = []ocrLineGeom{nxt}
				fence = &fenceState{char: open.char, length: open.length}
				continue
			}
		}
		gap := nxt.y0 - prev.y1

		gapJump := gap > math.Max(0.75*medH, baseGap*1.85+0.15*medH)
		firstLineIndent := (nxt.x0-colLeft) >= 1.15*medH && (nxt.x0-prev.x0) >= 0.9*medH

		isUnindentAfterFirstLine := len(cur) == 1 && (prev.x0-colLeft) >= 1.15*medH && math.Abs(nxt.x0-colLeft) < 0.85*medH
		leftEdgeShift := !isUnindentAfterFirstLine && !firstLineIndent && math.Abs(nxt.x0-prev.x0) >= 1.5*medH

		prevEndedShort := colSpan > 5.5*medH && (colRight-prev.x1) > math.Max(2.8*medH, 0.25*colSpan)

		if gapJump || firstLineIndent || leftEdgeShift || prevEndedShort {
			blocks = append(blocks, cur)
			cur = []ocrLineGeom{nxt}
		} else {
			cur = append(cur, nxt)
		}
	}
	if len(cur) > 0 {
		blocks = append(blocks, cur)
	}
	return blocks
}

// SegmentOCRLines groups OCR lines by column and reading order, segments paragraphs by layout cues,
// and applies the shared intra-paragraph reconstruction rules.
// Returns reconstructed paragraphs, reconstructed text, raw reading-order text, and raw line count.
func SegmentOCRLines(lines []OCRLine, imgWidth, imgHeight int, preserveLineBreaks bool) ([]OCRParagraph, string, string, int) {
	geoms := make([]ocrLineGeom, 0, len(lines))
	hasBoxes := true
	for _, ln := range lines {
		g, ok := toLineGeom(ln)
		if !ok {
			continue
		}
		if !g.hasBox {
			hasBoxes = false
		}
		geoms = append(geoms, g)
	}
	if len(geoms) == 0 {
		return nil, "", "", 0
	}

	// Fallback when OCR lines have no coordinates (e.g. legacy mock tests)
	if !hasBoxes {
		rawParts := make([]string, len(geoms))
		for i, g := range geoms {
			rawParts[i] = g.text
		}
		rawJoined := strings.Join(rawParts, "\n")
		rebuilt := RebuildParagraphs(rawJoined, preserveLineBreaks)
		out := make([]OCRParagraph, len(rebuilt))
		mergedParts := make([]string, len(rebuilt))
		for i, rp := range rebuilt {
			out[i] = OCRParagraph{Merged: rp.Merged, Raw: rp.Raw, Verbatim: rp.Verbatim}
			mergedParts[i] = rp.Merged
		}
		sep := "\n\n"
		if preserveLineBreaks {
			sep = "\n"
		}
		return out, strings.Join(mergedParts, sep), rawJoined, len(geoms)
	}

	// Determine canvas dimensions (exact decoded image dimensions, or tight bounding canvas fallback)
	canvasW := float64(imgWidth)
	canvasH := float64(imgHeight)
	for _, g := range geoms {
		if g.x1 > canvasW {
			canvasW = g.x1
		}
		if g.y1 > canvasH {
			canvasH = g.y1
		}
	}

	// Sort preliminarily top-to-bottom
	sort.SliceStable(geoms, func(i, j int) bool {
		if math.Abs(geoms[i].y0-geoms[j].y0) < 2 {
			return geoms[i].x0 < geoms[j].x0
		}
		return geoms[i].y0 < geoms[j].y0
	})

	minX, maxX := geoms[0].x0, geoms[0].x1
	heights := make([]float64, len(geoms))
	for i, g := range geoms {
		if g.x0 < minX {
			minX = g.x0
		}
		if g.x1 > maxX {
			maxX = g.x1
		}
		heights[i] = g.h
	}
	totalSpan := math.Max(1, maxX-minX)
	midX := (minX + maxX) / 2
	medH := medianFloat(heights)

	isSpanning := func(g ocrLineGeom) bool {
		if len(geoms) < 4 || totalSpan < 8*medH {
			return false
		}
		return g.w > 0.68*totalSpan && g.x0 < midX-0.12*totalSpan && g.x1 > midX+0.12*totalSpan
	}

	// Partition into spanning banners and multi-column bands
	var orderedColumns [][]ocrLineGeom
	var currentBand []ocrLineGeom
	hasMultiColumn := false
	flushBand := func() {
		if len(currentBand) == 0 {
			return
		}
		cols := splitBandIntoColumns(currentBand, medH)
		if len(cols) > 1 {
			hasMultiColumn = true
		}
		orderedColumns = append(orderedColumns, cols...)
		currentBand = nil
	}

	for _, g := range geoms {
		if isSpanning(g) {
			flushBand()
			orderedColumns = append(orderedColumns, []ocrLineGeom{g})
		} else {
			currentBand = append(currentBand, g)
		}
	}
	flushBand()
	if !hasMultiColumn {
		orderedColumns = [][]ocrLineGeom{geoms}
	}

	var out []OCRParagraph
	var rawAllLines []string
	var mergedAll []string

	for _, col := range orderedColumns {
		if preserveLineBreaks {
			rows := mergeSameVisualRow(col)
			rowLines := make([]string, len(rows))
			for i, r := range rows {
				rowLines[i] = r.text
				rawAllLines = append(rawAllLines, r.text)
			}
			subRebuilt := RebuildParagraphs(strings.Join(rowLines, "\n"), true)
			lineCursor := 0
			for _, sp := range subRebuilt {
				cnt := strings.Count(sp.Raw, "\n") + 1
				end := lineCursor + cnt
				if end > len(rows) {
					end = len(rows)
				}
				subSlice := rows[lineCursor:end]
				lineCursor = end
				out = append(out, OCRParagraph{
					Merged:   sp.Merged,
					Raw:      sp.Raw,
					Box:      normalizeUnionBox(subSlice, canvasW, canvasH),
					Lines:    normalizeParagraphLines(subSlice, canvasW, canvasH),
					Verbatim: sp.Verbatim,
				})
				mergedAll = append(mergedAll, sp.Merged)
			}
			continue
		}

		blocks := segmentColumnBlocks(col)
		for _, blk := range blocks {
			blkLines := make([]string, len(blk))
			for i, l := range blk {
				blkLines[i] = l.text
				rawAllLines = append(rawAllLines, l.text)
			}
			blkRaw := strings.Join(blkLines, "\n")
			subRebuilt := RebuildParagraphs(blkRaw, false)
			if len(subRebuilt) == 1 {
				out = append(out, OCRParagraph{
					Merged:   subRebuilt[0].Merged,
					Raw:      subRebuilt[0].Raw,
					Box:      normalizeUnionBox(blk, canvasW, canvasH),
					Lines:    normalizeParagraphLines(blk, canvasW, canvasH),
					Verbatim: subRebuilt[0].Verbatim,
				})
				mergedAll = append(mergedAll, subRebuilt[0].Merged)
				continue
			}
			// Map sub-paragraphs back to their line slices inside blk for accurate per-paragraph boxes
			lineCursor := 0
			for _, sp := range subRebuilt {
				cnt := strings.Count(sp.Raw, "\n") + 1
				end := lineCursor + cnt
				if end > len(blk) {
					end = len(blk)
				}
				subSlice := blk[lineCursor:end]
				lineCursor = end
				out = append(out, OCRParagraph{
					Merged:   sp.Merged,
					Raw:      sp.Raw,
					Box:      normalizeUnionBox(subSlice, canvasW, canvasH),
					Lines:    normalizeParagraphLines(subSlice, canvasW, canvasH),
					Verbatim: sp.Verbatim,
				})
				mergedAll = append(mergedAll, sp.Merged)
			}
		}
	}

	sep := "\n\n"
	if preserveLineBreaks {
		sep = "\n"
	}
	return out, strings.Join(mergedAll, sep), strings.Join(rawAllLines, "\n"), len(rawAllLines)
}
