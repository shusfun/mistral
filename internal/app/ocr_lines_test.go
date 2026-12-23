package app

import (
	"encoding/json"
	"math"
	"testing"
)

func makeTiltedQuad(cx, cy, w, h, angleRad float64) [][2]float64 {
	cos, sin := math.Cos(angleRad), math.Sin(angleRad)
	hw, hh := w/2, h/2
	corners := [4][2]float64{
		{-hw, -hh},
		{hw, -hh},
		{hw, hh},
		{-hw, hh},
	}
	out := make([][2]float64, 4)
	for i, c := range corners {
		out[i] = [2]float64{
			cx + c[0]*cos - c[1]*sin,
			cy + c[0]*sin + c[1]*cos,
		}
	}
	return out
}

func TestSegmentOCRLinesExposesPerLineGeometry(t *testing.T) {
	lines := []OCRLine{
		{Text: "Heading Title", Score: 0.99, Box: makeRectBox(250, 40, 750, 80)},
		{Text: "First body line with enough width to fill the paragraph", Score: 0.98, Box: makeRectBox(100, 140, 860, 170)},
		{Text: "shorter second line.", Score: 0.98, Box: makeRectBox(100, 176, 360, 206)},
	}

	paras, _, _, rawCount := SegmentOCRLines(lines, 1000, 500, false)
	if rawCount != 3 {
		t.Fatalf("expected 3 raw lines, got %d", rawCount)
	}
	if len(paras) != 2 {
		t.Fatalf("expected 2 paragraphs, got %d: %+v", len(paras), paras)
	}

	// Heading paragraph: 1 line
	if len(paras[0].Lines) != 1 {
		t.Fatalf("expected 1 line in heading paragraph, got %d", len(paras[0].Lines))
	}
	hLine := paras[0].Lines[0]
	if math.Abs(hLine.Box[0]-0.25) > 1e-3 || math.Abs(hLine.Box[1]-0.08) > 1e-3 ||
		math.Abs(hLine.Box[2]-0.75) > 1e-3 || math.Abs(hLine.Box[3]-0.16) > 1e-3 {
		t.Fatalf("unexpected heading normalized line box: %+v", hLine.Box)
	}
	if hLine.Quad == nil {
		t.Fatalf("expected normalized quad for 4-point OCR line")
	}
	if hLine.Angle != 0 {
		t.Fatalf("expected zero angle for axis-aligned line, got %f", hLine.Angle)
	}

	// Body paragraph: 2 lines in reading order
	if len(paras[1].Lines) != 2 {
		t.Fatalf("expected 2 lines in body paragraph, got %d", len(paras[1].Lines))
	}
	if paras[1].Lines[0].Box[1] >= paras[1].Lines[1].Box[1] {
		t.Fatalf("expected reading order top-to-bottom, got %+v", paras[1].Lines)
	}
	// Second line ends shorter than first line
	if paras[1].Lines[1].Box[2] >= paras[1].Lines[0].Box[2] {
		t.Fatalf("expected second line right edge shorter than first line: %+v", paras[1].Lines)
	}
	// Paragraph union box preserved
	if paras[1].Box == nil || math.Abs(paras[1].Box[2]-0.86) > 1e-3 {
		t.Fatalf("expected union box right edge 0.86, got %+v", paras[1].Box)
	}
}

func TestSegmentOCRLinesPreservesTiltedQuadAndAngleInPixelSpace(t *testing.T) {
	// Use non-square image (1000x500) to ensure angle is computed in pixel space, not normalized space.
	wantAngle := 0.25 // ~14.3 deg
	quad := makeTiltedQuad(500, 250, 400, 40, wantAngle)
	lines := []OCRLine{
		{Text: "Tilted Banner", Score: 0.99, Box: quad},
	}

	paras, _, _, _ := SegmentOCRLines(lines, 1000, 500, false)
	if len(paras) != 1 || len(paras[0].Lines) != 1 {
		t.Fatalf("expected 1 paragraph with 1 line, got %+v", paras)
	}
	ln := paras[0].Lines[0]
	if ln.Quad == nil {
		t.Fatalf("expected quad to be present")
	}
	if math.Abs(ln.Angle-wantAngle) > 0.002 {
		t.Fatalf("expected pixel-space angle ~%.4f, got %.4f", wantAngle, ln.Angle)
	}
	for i, pt := range ln.Quad {
		wantX := quad[i][0] / 1000.0
		wantY := quad[i][1] / 500.0
		if math.Abs(pt[0]-wantX) > 1e-3 || math.Abs(pt[1]-wantY) > 1e-3 {
			t.Fatalf("quad corner %d mismatch: got %+v, want [%.4f %.4f]", i, pt, wantX, wantY)
		}
	}
}

func TestSegmentOCRLinesMergesSameVisualRowPreservingMembers(t *testing.T) {
	lines := []OCRLine{
		{Text: "Left", Score: 0.99, Box: makeRectBox(80, 100, 200, 130)},
		{Text: "Right", Score: 0.99, Box: makeRectBox(215, 102, 340, 132)},
	}
	paras, _, _, _ := SegmentOCRLines(lines, 1000, 500, false)
	if len(paras) != 1 {
		t.Fatalf("expected 1 merged paragraph, got %d", len(paras))
	}
	if len(paras[0].Lines) != 2 {
		t.Fatalf("expected 2 member lines preserved in reading order, got %d: %+v", len(paras[0].Lines), paras[0].Lines)
	}
	if paras[0].Lines[0].Box[0] >= paras[0].Lines[1].Box[0] {
		t.Fatalf("expected left-to-right reading order, got %+v", paras[0].Lines)
	}
}

func TestSegmentOCRLinesOmitsQuadWhenNotFourPoints(t *testing.T) {
	lines := []OCRLine{
		{Text: "Two point box", Score: 0.99, Box: [][2]float64{{100, 50}, {400, 90}}},
	}
	paras, _, _, _ := SegmentOCRLines(lines, 1000, 500, false)
	if len(paras) != 1 || len(paras[0].Lines) != 1 {
		t.Fatalf("expected 1 paragraph with 1 line, got %+v", paras)
	}
	ln := paras[0].Lines[0]
	if ln.Quad != nil {
		t.Fatalf("expected nil quad for 2-point box, got %+v", ln.Quad)
	}
	if ln.Angle != 0 {
		t.Fatalf("expected zero angle for 2-point box, got %f", ln.Angle)
	}
	raw, err := json.Marshal(TranslateSegmentResult{
		Source: "Two point box",
		Box:    paras[0].Box,
		Lines:  paras[0].Lines,
	})
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("unmarshal failed: %v", err)
	}
	arr, ok := m["lines"].([]any)
	if !ok || len(arr) != 1 {
		t.Fatalf("expected lines array in JSON, got %s", string(raw))
	}
	item := arr[0].(map[string]any)
	if _, hasQuad := item["quad"]; hasQuad {
		t.Fatalf("expected quad omitted in JSON when absent, got %s", string(raw))
	}
	if _, hasAngle := item["angle"]; hasAngle {
		t.Fatalf("expected angle omitted in JSON when zero, got %s", string(raw))
	}
}

func TestSegmentOCRLinesNoBoxesOmitsLines(t *testing.T) {
	lines := []OCRLine{
		{Text: "Plain line one", Score: 0.99},
		{Text: "Plain line two", Score: 0.99},
	}
	paras, _, _, _ := SegmentOCRLines(lines, 0, 0, false)
	if len(paras) == 0 {
		t.Fatal("expected at least 1 paragraph")
	}
	for i, p := range paras {
		if len(p.Lines) != 0 {
			t.Fatalf("paragraph %d expected no lines when OCR boxes are missing, got %+v", i, p.Lines)
		}
	}
}

func TestSegmentOCRLinesHandlesPreserveLineBreaks(t *testing.T) {
	lines := []OCRLine{
		{Text: "Row one", Score: 0.99, Box: makeRectBox(100, 100, 300, 130)},
		{Text: "Row two", Score: 0.99, Box: makeRectBox(100, 140, 320, 170)},
	}
	paras, _, _, _ := SegmentOCRLines(lines, 1000, 500, true)
	if len(paras) != 2 {
		t.Fatalf("expected 2 paragraphs in preserveLineBreaks mode, got %d", len(paras))
	}
	for i, p := range paras {
		if len(p.Lines) != 1 {
			t.Fatalf("paragraph %d expected 1 line, got %d", i, len(p.Lines))
		}
	}
}
