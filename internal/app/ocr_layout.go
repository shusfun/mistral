package app

import (
	"bytes"
	"encoding/base64"
	"image"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"math"
	"net/http"
	"sort"
	"strings"
)

type OCRLineGeom struct {
	Box   [4]float64     `json:"box"`
	Quad  *[4][2]float64 `json:"quad,omitempty"`
	Angle float64        `json:"angle,omitempty"`
}

type OCRParagraph struct {
	Merged   string
	Raw      string
	Box      *[4]float64
	Lines    []OCRLineGeom
	Verbatim bool
}

type ocrLineGeom struct {
	text    string
	x0, y0  float64
	x1, y1  float64
	w, h    float64
	cx, cy  float64
	hasBox  bool
	quad    *[4][2]float64
	angle   float64
	members []ocrLineGeom
}

func decodeTranslateImageInputDirs(imageBase64, imagePath string, blockedDirs []string, includePreview bool) ([]byte, string, int, string) {
	if imagePath != "" {
		f, _, oerr := openValidatedLocalFileDirs(imagePath, maxImageFileBytes, blockedDirs...)
		if oerr != nil {
			if oerr.Error() == "path_forbidden" {
				return nil, "", 403, "path_forbidden"
			}
			return nil, "", 400, "invalid_image_path"
		}
		raw, rerr := io.ReadAll(io.LimitReader(f, maxImageFileBytes+1))
		_ = f.Close()
		if rerr != nil || len(raw) == 0 || len(raw) > maxImageFileBytes {
			return nil, "", 400, "invalid_image_path"
		}
		preview := ""
		if includePreview {
			preview = encodeImagePreviewDataURL(raw)
		}
		return raw, preview, 0, ""
	}
	rawB64 := strings.TrimSpace(imageBase64)
	if idx := strings.Index(rawB64, ","); idx >= 0 && strings.HasPrefix(rawB64, "data:") {
		rawB64 = rawB64[idx+1:]
	}
	decoded, err := base64.StdEncoding.DecodeString(rawB64)
	if err != nil || len(decoded) == 0 {
		return nil, "", 400, "invalid_json"
	}
	return decoded, "", 0, ""
}

func decodeImageDimensions(imgBytes []byte) (int, int) {
	if len(imgBytes) == 0 {
		return 0, 0
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(imgBytes))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return 0, 0
	}
	return cfg.Width, cfg.Height
}

const maxPreviewRawBytes = 1500 * 1024 // ~2.0 MiB base64, safely below sidecar 3.5 MiB cap

func encodeImagePreviewDataURL(imgBytes []byte) string {
	if len(imgBytes) == 0 {
		return ""
	}
	mime := http.DetectContentType(imgBytes)
	if len(imgBytes) <= maxPreviewRawBytes && (mime == "image/png" || mime == "image/jpeg" || mime == "image/webp" || mime == "image/gif") {
		return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(imgBytes)
	}
	img, _, err := image.Decode(bytes.NewReader(imgBytes))
	if err != nil {
		return ""
	}
	for _, quality := range []int{85, 70, 55} {
		var buf bytes.Buffer
		if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: quality}); err == nil && buf.Len() <= maxPreviewRawBytes {
			return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
		}
	}
	return ""
}

func isFinitePoint(pt [2]float64) bool {
	return !math.IsNaN(pt[0]) && !math.IsInf(pt[0], 0) && !math.IsNaN(pt[1]) && !math.IsInf(pt[1], 0)
}

func computeQuadAngle(quad [4][2]float64) float64 {
	dx := ((quad[1][0] - quad[0][0]) + (quad[2][0] - quad[3][0])) * 0.5
	dy := ((quad[1][1] - quad[0][1]) + (quad[2][1] - quad[3][1])) * 0.5
	if dx == 0 && dy == 0 {
		return 0
	}
	angle := math.Atan2(dy, dx)
	if math.IsNaN(angle) || math.IsInf(angle, 0) || math.Abs(angle) < 1e-4 {
		return 0
	}
	return math.Round(angle*10000) / 10000
}

func toLineGeom(ln OCRLine) (ocrLineGeom, bool) {
	txt := strings.TrimSpace(ln.Text)
	if txt == "" {
		return ocrLineGeom{}, false
	}
	if len(ln.Box) < 2 {
		return ocrLineGeom{text: txt, hasBox: false}, true
	}
	validPts := make([][2]float64, 0, len(ln.Box))
	for _, pt := range ln.Box {
		if isFinitePoint(pt) {
			validPts = append(validPts, pt)
		}
	}
	if len(validPts) < 2 {
		return ocrLineGeom{text: txt, hasBox: false}, true
	}
	x0, y0 := validPts[0][0], validPts[0][1]
	x1, y1 := x0, y0
	for _, pt := range validPts[1:] {
		if pt[0] < x0 {
			x0 = pt[0]
		}
		if pt[0] > x1 {
			x1 = pt[0]
		}
		if pt[1] < y0 {
			y0 = pt[1]
		}
		if pt[1] > y1 {
			y1 = pt[1]
		}
	}
	w := math.Max(1, x1-x0)
	h := math.Max(1, y1-y0)
	var quad *[4][2]float64
	var angle float64
	if len(validPts) == 4 && len(ln.Box) == 4 {
		q := [4][2]float64{validPts[0], validPts[1], validPts[2], validPts[3]}
		quad = &q
		angle = computeQuadAngle(q)
	}
	return ocrLineGeom{
		text:   txt,
		x0:     x0,
		y0:     y0,
		x1:     x1,
		y1:     y1,
		w:      w,
		h:      h,
		cx:     (x0 + x1) / 2,
		cy:     (y0 + y1) / 2,
		hasBox: true,
		quad:   quad,
		angle:  angle,
	}, true
}

func medianFloat(vals []float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	cp := append([]float64(nil), vals...)
	sort.Float64s(cp)
	mid := len(cp) / 2
	if len(cp)%2 == 1 {
		return cp[mid]
	}
	return (cp[mid-1] + cp[mid]) / 2
}

func percentileFloat(vals []float64, p float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	cp := append([]float64(nil), vals...)
	sort.Float64s(cp)
	idx := int(math.Round(p * float64(len(cp)-1)))
	if idx < 0 {
		idx = 0
	}
	if idx >= len(cp) {
		idx = len(cp) - 1
	}
	return cp[idx]
}

// mergeSameVisualRow combines OCR boxes that sit on the same horizontal text line within a column.
func mergeSameVisualRow(lines []ocrLineGeom) []ocrLineGeom {
	if len(lines) <= 1 {
		return lines
	}
	sorted := append([]ocrLineGeom(nil), lines...)
	sort.SliceStable(sorted, func(i, j int) bool {
		if math.Abs(sorted[i].cy-sorted[j].cy) <= 0.45*math.Min(sorted[i].h, sorted[j].h) {
			return sorted[i].x0 < sorted[j].x0
		}
		return sorted[i].cy < sorted[j].cy
	})

	var rows [][]ocrLineGeom
	for _, item := range sorted {
		placed := false
		if len(rows) > 0 {
			lastRow := rows[len(rows)-1]
			ref := lastRow[len(lastRow)-1]
			overlap := math.Min(ref.y1, item.y1) - math.Max(ref.y0, item.y0)
			if overlap > 0.5*math.Min(ref.h, item.h) {
				rows[len(rows)-1] = append(lastRow, item)
				placed = true
			}
		}
		if !placed {
			rows = append(rows, []ocrLineGeom{item})
		}
	}

	merged := make([]ocrLineGeom, 0, len(rows))
	for _, row := range rows {
		sort.SliceStable(row, func(i, j int) bool { return row[i].x0 < row[j].x0 })
		acc := row[0]
		if len(row) > 1 {
			members := make([]ocrLineGeom, 0, len(row))
			for _, item := range row {
				if len(item.members) > 0 {
					members = append(members, item.members...)
				} else {
					members = append(members, item)
				}
			}
			for _, nxt := range row[1:] {
				acc.text = MergeTwoLines(acc.text, nxt.text)
				if nxt.x0 < acc.x0 {
					acc.x0 = nxt.x0
				}
				if nxt.y0 < acc.y0 {
					acc.y0 = nxt.y0
				}
				if nxt.x1 > acc.x1 {
					acc.x1 = nxt.x1
				}
				if nxt.y1 > acc.y1 {
					acc.y1 = nxt.y1
				}
				acc.w = math.Max(1, acc.x1-acc.x0)
				acc.h = math.Max(1, acc.y1-acc.y0)
				acc.cx = (acc.x0 + acc.x1) / 2
				acc.cy = (acc.y0 + acc.y1) / 2
			}
			acc.quad = nil
			acc.angle = 0
			acc.members = members
		}
		merged = append(merged, acc)
	}
	return merged
}

// splitBandIntoColumns partitions a vertical band of non-spanning lines into left-to-right columns.
func splitBandIntoColumns(band []ocrLineGeom, medH float64) [][]ocrLineGeom {
	if len(band) <= 1 {
		return [][]ocrLineGeom{band}
	}
	type xInterval struct {
		x0, x1 float64
	}
	intervals := make([]xInterval, len(band))
	for i, ln := range band {
		intervals[i] = xInterval{x0: ln.x0, x1: ln.x1}
	}
	sort.Slice(intervals, func(i, j int) bool { return intervals[i].x0 < intervals[j].x0 })

	minGutter := math.Max(18, 2.0*medH)
	mergedCols := []xInterval{intervals[0]}
	for _, iv := range intervals[1:] {
		cur := &mergedCols[len(mergedCols)-1]
		if iv.x0-cur.x1 < minGutter {
			if iv.x1 > cur.x1 {
				cur.x1 = iv.x1
			}
		} else {
			mergedCols = append(mergedCols, iv)
		}
	}
	if len(mergedCols) == 1 {
		return [][]ocrLineGeom{band}
	}

	cols := make([][]ocrLineGeom, len(mergedCols))
	for _, ln := range band {
		bestIdx := 0
		bestDist := math.MaxFloat64
		for idx, c := range mergedCols {
			if ln.cx >= c.x0 && ln.cx <= c.x1 {
				bestIdx = idx
				bestDist = 0
				break
			}
			dist := math.Min(math.Abs(ln.cx-c.x0), math.Abs(ln.cx-c.x1))
			if dist < bestDist {
				bestDist = dist
				bestIdx = idx
			}
		}
		cols[bestIdx] = append(cols[bestIdx], ln)
	}

	nonEmpty := make([][]ocrLineGeom, 0, len(cols))
	for _, c := range cols {
		if len(c) > 0 {
			nonEmpty = append(nonEmpty, c)
		}
	}
	return nonEmpty
}

func clampNorm(v float64) float64 {
	if math.IsNaN(v) || v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return math.Round(v*10000) / 10000
}

func normalizeParagraphLines(group []ocrLineGeom, canvasW, canvasH float64) []OCRLineGeom {
	if len(group) == 0 || canvasW <= 0 || canvasH <= 0 {
		return nil
	}
	var out []OCRLineGeom
	appendOne := func(g ocrLineGeom) {
		if !g.hasBox {
			return
		}
		item := OCRLineGeom{
			Box: [4]float64{
				clampNorm(g.x0 / canvasW),
				clampNorm(g.y0 / canvasH),
				clampNorm(g.x1 / canvasW),
				clampNorm(g.y1 / canvasH),
			},
			Angle: g.angle,
		}
		if g.quad != nil {
			q := [4][2]float64{}
			for i, pt := range g.quad {
				q[i] = [2]float64{
					clampNorm(pt[0] / canvasW),
					clampNorm(pt[1] / canvasH),
				}
			}
			item.Quad = &q
		}
		out = append(out, item)
	}
	for _, g := range group {
		if len(g.members) > 0 {
			for _, m := range g.members {
				appendOne(m)
			}
		} else {
			appendOne(g)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func normalizeUnionBox(group []ocrLineGeom, canvasW, canvasH float64) *[4]float64 {
	if len(group) == 0 || canvasW <= 0 || canvasH <= 0 {
		return nil
	}
	hasAny := false
	var x0, y0, x1, y1 float64
	for _, g := range group {
		if !g.hasBox {
			continue
		}
		if !hasAny {
			x0, y0, x1, y1 = g.x0, g.y0, g.x1, g.y1
			hasAny = true
			continue
		}
		if g.x0 < x0 {
			x0 = g.x0
		}
		if g.y0 < y0 {
			y0 = g.y0
		}
		if g.x1 > x1 {
			x1 = g.x1
		}
		if g.y1 > y1 {
			y1 = g.y1
		}
	}
	if !hasAny {
		return nil
	}
	box := [4]float64{
		clampNorm(x0 / canvasW),
		clampNorm(y0 / canvasH),
		clampNorm(x1 / canvasW),
		clampNorm(y1 / canvasH),
	}
	return &box
}
