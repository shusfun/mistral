package desktop

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strings"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

const (
	imagePreviewChanged = "desktop:image-preview-changed"
	maxPreviewDataURL   = ((16*1024*1024 + 2) / 3 * 4) + 128
	maxPreviewPayload   = maxPreviewDataURL + 2*1024*1024
)

type imagePreviewOverlayLine struct {
	Box   [4]float64     `json:"box"`
	Quad  *[4][2]float64 `json:"quad,omitempty"`
	Angle float64        `json:"angle,omitempty"`
}

type imagePreviewOverlay struct {
	Box         [4]float64                `json:"box"`
	Lines       []imagePreviewOverlayLine `json:"lines,omitempty"`
	Text        string                    `json:"text"`
	SourceLines int                       `json:"sourceLines"`
}

type imagePreviewSnapshot struct {
	Src        string                `json:"src"`
	Overlays   []imagePreviewOverlay `json:"overlays"`
	View       string                `json:"view"`
	Theme      string                `json:"theme"`
	Lang       string                `json:"lang"`
	SourceLang string                `json:"source_lang,omitempty"`
	TargetLang string                `json:"target_lang,omitempty"`
	Revision   uint64                `json:"revision"`
	Trace      string                `json:"trace"`
}

func sanitizePreviewLang(value string) string {
	if len(value) == 0 || len(value) > 16 {
		return ""
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		isLetter := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
		isDigit := c >= '0' && c <= '9'
		if !isLetter && !isDigit && c != '-' {
			return ""
		}
	}
	return value
}

type imagePreviewState struct {
	window   *application.WebviewWindow
	snapshot *imagePreviewSnapshot
	revision uint64
}

func parseImagePreview(value string) (*imagePreviewSnapshot, error) {
	invalid := errors.New("image_preview_failed")
	if len(value) > maxPreviewPayload {
		return nil, invalid
	}
	snapshot := &imagePreviewSnapshot{}
	if err := json.Unmarshal([]byte(value), snapshot); err != nil {
		return nil, invalid
	}
	header, encoded, ok := strings.Cut(snapshot.Src, ",")
	if !ok || !strings.HasPrefix(header, "data:image/") || !strings.HasSuffix(header, ";base64") || encoded == "" || len(header) > 127 || len(snapshot.Src) > maxPreviewDataURL || len(snapshot.Overlays) > 128 {
		return nil, invalid
	}
	if snapshot.View != "original" && snapshot.View != "translated" {
		return nil, invalid
	}
	for _, overlay := range snapshot.Overlays {
		box := overlay.Box
		if box[0] < 0 || box[1] < 0 || box[2] > 1 || box[3] > 1 || box[0] >= box[2] || box[1] >= box[3] || overlay.Text == "" || overlay.SourceLines < 1 || len(overlay.Lines) > 256 {
			return nil, invalid
		}
		for _, ln := range overlay.Lines {
			lb := ln.Box
			if math.IsNaN(ln.Angle) || math.IsInf(ln.Angle, 0) ||
				lb[0] < 0 || lb[1] < 0 || lb[2] > 1 || lb[3] > 1 || lb[0] >= lb[2] || lb[1] >= lb[3] {
				return nil, invalid
			}
			if ln.Quad != nil {
				for _, pt := range ln.Quad {
					if math.IsNaN(pt[0]) || math.IsInf(pt[0], 0) || math.IsNaN(pt[1]) || math.IsInf(pt[1], 0) ||
						pt[0] < 0 || pt[0] > 1 || pt[1] < 0 || pt[1] > 1 {
						return nil, invalid
					}
				}
			}
		}
	}
	if len(snapshot.Overlays) == 0 {
		snapshot.Overlays = []imagePreviewOverlay{}
		snapshot.View = "original"
	}
	if snapshot.Theme != "light" && snapshot.Theme != "dark" {
		snapshot.Theme = "system"
	}
	snapshot.SourceLang = sanitizePreviewLang(snapshot.SourceLang)
	snapshot.TargetLang = sanitizePreviewLang(snapshot.TargetLang)
	return snapshot, nil
}

func (s *Service) openImagePreview(ctx context.Context, value, trace string) error {
	if s.window == nil || ctx.Value(application.WindowKey) != s.window {
		return errors.New("desktop_action_required")
	}
	snapshot, err := parseImagePreview(value)
	if err != nil {
		return err
	}
	snapshot.Trace = trace
	application.InvokeSync(func() {
		preview := &s.imagePreview
		preview.revision++
		snapshot.Revision = preview.revision
		preview.snapshot = snapshot
		if preview.window != nil {
			preview.window.Show()
			if preview.window.IsMinimised() {
				preview.window.UnMinimise()
			}
			preview.window.Focus()
			preview.window.EmitEvent(imagePreviewChanged)
			return
		}
		window := s.host.Window.NewWithOptions(application.WebviewWindowOptions{
			Name: "image-preview", Title: s.text("图片预览", "Image Preview"),
			URL: "/manage?desktop=1&view=image-preview", Width: 961, Height: 671,
			MinWidth: 419, MinHeight: 301,
		})
		preview.window = window
		window.RegisterHook(events.Common.WindowClosing, func(*application.WindowEvent) {
			application.InvokeSync(func() {
				if preview.window == window {
					s.manager.NativeTrace("image.preview.closed", preview.snapshot.Trace)
					preview.window = nil
					preview.snapshot = nil
				}
			})
		})
	})
	return nil
}

func (s *Service) readImagePreview(ctx context.Context) (*imagePreviewSnapshot, error) {
	snapshot := application.InvokeSyncWithResult(func() *imagePreviewSnapshot {
		preview := &s.imagePreview
		if preview.window == nil || ctx.Value(application.WindowKey) != preview.window {
			return nil
		}
		return preview.snapshot
	})
	if snapshot == nil {
		return nil, errors.New("image_preview_failed")
	}
	s.manager.NativeTrace("image.preview.ready", snapshot.Trace)
	return snapshot, nil
}
