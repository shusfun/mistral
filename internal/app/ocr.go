package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	"github.com/shusfun/mistral/internal/safefs"
)

const (
	ocrReleaseTag            = "ocr-v1.4.4"
	ocrEstimatedArchiveBytes = 137 * 1024 * 1024 // Rounded to nearest MiB from the 137.06 MiB release archive
	ocrRequiredDiskBytes     = 640 * 1024 * 1024 // Archive + 358.2 MiB unpacked runtime + headroom
	ocrIdleTimeout           = 10 * time.Minute
)

const embeddedOCRWorkerPy = `import io
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

TOKEN = os.environ.get("MISTRAL_GUI_OCR_TOKEN", "")
PORT = int(os.environ.get("MISTRAL_GUI_OCR_PORT", "0"))

engine = None

def get_engine():
    global engine
    if engine is None:
        from rapidocr_onnxruntime import RapidOCR
        engine = RapidOCR()
    return engine

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def do_GET(self):
        if self.path == "/healthz":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"ok":true}')
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        if self.headers.get("X-OCR-Token", "") != TOKEN:
            self.send_response(401)
            self.end_headers()
            return
        if self.path != "/ocr":
            self.send_response(404)
            self.end_headers()
            return
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 20 * 1024 * 1024:
            self.send_response(400)
            self.end_headers()
            return
        img_bytes = self.rfile.read(length)
        try:
            ocr = get_engine()
            result, _ = ocr(img_bytes)
            lines = []
            if result:
                for item in result:
                    if len(item) >= 3 and item[1]:
                        box = []
                        if item[0] and isinstance(item[0], (list, tuple)):
                            for pt in item[0]:
                                if isinstance(pt, (list, tuple)) and len(pt) >= 2:
                                    box.append([float(pt[0]), float(pt[1])])
                        lines.append({
                            "text": str(item[1]).strip(),
                            "score": float(item[2]),
                            "box": box,
                        })
            body = json.dumps({"lines": lines}, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except Exception as exc:
            err_body = json.dumps({"error": str(exc)}).encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(err_body)

if __name__ == "__main__":
    get_engine()
    srv = HTTPServer(("127.0.0.1", PORT), Handler)
    srv.serve_forever()
`

type OCRLine struct {
	Text  string       `json:"text"`
	Score float64      `json:"score"`
	Box   [][2]float64 `json:"box,omitempty"`
}

type ocrProcess struct {
	cmd     *exec.Cmd
	target  string
	token   string
	done    chan struct{}
	release func()
}

type OCRSupervisor struct {
	app            *App
	mu             sync.Mutex
	startMu        sync.Mutex
	dir            string
	proc           *ocrProcess
	lastUse        time.Time
	archiveBytes   int64  // Exact release archive size once resolved from metadata
	customExecPath string // Optional override for offline integration tests
	diskBytesCache int64
	diskBytesValid bool
	lastInstalled  bool
}

func newOCRSupervisor(a *App) *OCRSupervisor {
	s := &OCRSupervisor{
		app: a,
		dir: filepath.Join(a.dataDir, "ocr"),
	}
	go s.idleReaper()
	return s
}

func (o *OCRSupervisor) idleReaper() {
	if o == nil || o.app == nil {
		return
	}
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-o.app.closed:
			return
		case <-tick.C:
			o.mu.Lock()
			shouldStop := o.proc != nil && !o.lastUse.IsZero() && time.Since(o.lastUse) > ocrIdleTimeout
			o.mu.Unlock()
			if shouldStop {
				o.Stop()
			}
		}
	}
}

func (o *OCRSupervisor) findInstalledBinaryLocked() (bin string, args []string, ok bool) {
	if o.customExecPath != "" {
		return o.customExecPath, nil, true
	}
	candidates := []string{
		filepath.Join(o.dir, "python", "python.exe"),
		filepath.Join(o.dir, "python.exe"),
		filepath.Join(o.dir, "bin", "python3"),
		filepath.Join(o.dir, "python", "bin", "python3"),
	}
	workerScript := filepath.Join(o.dir, "ocr_worker.py")
	if _, err := os.Stat(workerScript); err != nil {
		return "", nil, false
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c, []string{workerScript}, true
		}
	}
	return "", nil, false
}

func (o *OCRSupervisor) dirDiskBytes() int64 {
	var total int64
	_ = filepath.WalkDir(o.dir, func(_ string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if info, e := d.Info(); e == nil {
			total += info.Size()
		}
		return nil
	})
	return total
}

func (o *OCRSupervisor) setArchiveBytes(size int64) {
	if o == nil || size <= 0 {
		return
	}
	o.mu.Lock()
	o.archiveBytes = size
	o.mu.Unlock()
}

func (o *OCRSupervisor) invalidateDiskBytes() {
	if o == nil {
		return
	}
	o.mu.Lock()
	o.diskBytesValid = false
	o.diskBytesCache = 0
	o.mu.Unlock()
}

func (o *OCRSupervisor) Status() map[string]any {
	if o == nil {
		return map[string]any{"installed": false, "running": false, "state": "not_installed"}
	}
	o.mu.Lock()
	_, _, installed := o.findInstalledBinaryLocked()
	running := o.proc != nil
	cachedArchiveBytes := o.archiveBytes
	if installed != o.lastInstalled {
		o.diskBytesValid = false
		o.diskBytesCache = 0
		o.lastInstalled = installed
	}
	diskValid := o.diskBytesValid
	diskBytes := o.diskBytesCache
	o.mu.Unlock()

	state := "not_installed"
	if running {
		state = "running"
	} else if installed {
		state = "installed"
	}
	if installed && !diskValid {
		diskBytes = o.dirDiskBytes()
		o.mu.Lock()
		if o.lastInstalled == installed {
			o.diskBytesCache = diskBytes
			o.diskBytesValid = true
		}
		o.mu.Unlock()
	} else if !installed {
		diskBytes = 0
	}
	downloadBytes := int64(ocrEstimatedArchiveBytes)
	estimated := true
	if cachedArchiveBytes > 0 {
		downloadBytes = cachedArchiveBytes
		estimated = false
	}
	return map[string]any{
		"installed":                installed,
		"running":                  running,
		"state":                    state,
		"download_bytes":           downloadBytes,
		"download_bytes_estimated": estimated,
		"disk_bytes":               diskBytes,
		"engine":                   "RapidOCR v1.4.4 + PP-OCRv4 ONNX (CPU)",
		"license":                  "Apache-2.0 (RapidOCR & PP-OCRv4) / MIT (ONNX Runtime) / PSF (Python)",
		"platform_capture":         runtime.GOOS == "windows",
	}
}

func (o *OCRSupervisor) Stop() {
	if o == nil {
		return
	}
	o.mu.Lock()
	p := o.proc
	o.proc = nil
	o.mu.Unlock()
	if p != nil {
		if p.cmd != nil && p.cmd.Process != nil {
			_ = p.cmd.Process.Kill()
		}
		if p.release != nil {
			p.release()
		}
		select {
		case <-p.done:
		case <-time.After(2 * time.Second):
		}
	}
}

func (o *OCRSupervisor) Delete() error {
	if o == nil {
		return nil
	}
	o.Stop()
	o.mu.Lock()
	defer o.mu.Unlock()
	if err := safefs.RemoveAll(o.dir); err != nil && !os.IsNotExist(err) {
		return err
	}
	o.diskBytesValid = false
	o.diskBytesCache = 0
	o.lastInstalled = false
	return nil
}

func (o *OCRSupervisor) ensureWorker(ctx context.Context) (*ocrProcess, error) {
	o.startMu.Lock()
	defer o.startMu.Unlock()

	o.mu.Lock()
	if o.proc != nil {
		p := o.proc
		o.lastUse = time.Now()
		o.mu.Unlock()
		return p, nil
	}
	bin, args, installed := o.findInstalledBinaryLocked()
	custom := o.customExecPath != ""
	o.mu.Unlock()
	if !installed {
		return nil, errors.New("ocr_not_installed")
	}
	if !custom {
		workerScript := filepath.Join(o.dir, "ocr_worker.py")
		if cur, rErr := os.ReadFile(workerScript); rErr == nil && string(cur) != embeddedOCRWorkerPy {
			_ = os.WriteFile(workerScript, []byte(embeddedOCRWorkerPy), 0600)
		}
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, errors.New("ocr_failed")
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()

	secret := randomToken()[:24]
	cmd := exec.Command(bin, args...)
	setProcess(cmd)
	cmd.Dir = o.dir
	cmd.Env = append(os.Environ(),
		fmt.Sprintf("MISTRAL_GUI_OCR_PORT=%d", port),
		"MISTRAL_GUI_OCR_TOKEN="+secret,
		"PYTHONUTF8=1",
	)
	if err := cmd.Start(); err != nil {
		return nil, errors.New("ocr_failed")
	}
	release, err := ownProcess(cmd)
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, errors.New("process_supervision_failed")
	}

	p := &ocrProcess{
		cmd:     cmd,
		target:  fmt.Sprintf("http://127.0.0.1:%d", port),
		token:   secret,
		done:    make(chan struct{}),
		release: release,
	}
	go func() {
		defer release()
		_ = cmd.Wait()
		o.mu.Lock()
		if o.proc == p {
			o.proc = nil
		}
		close(p.done)
		o.mu.Unlock()
	}()

	// Poll worker /healthz up to 45s for cold ONNX initialization
	client := &http.Client{Timeout: 2 * time.Second}
	deadline := time.Now().Add(45 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			_ = cmd.Process.Kill()
			return nil, ctx.Err()
		case <-p.done:
			return nil, errors.New("ocr_failed")
		default:
		}
		resp, hErr := client.Get(p.target + "/healthz")
		if hErr == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == 200 {
				o.mu.Lock()
				o.proc = p
				o.lastUse = time.Now()
				o.mu.Unlock()
				return p, nil
			}
		}
		time.Sleep(120 * time.Millisecond)
	}
	_ = cmd.Process.Kill()
	return nil, errors.New("ocr_failed")
}

func (o *OCRSupervisor) Recognize(ctx context.Context, imageBytes []byte) ([]OCRLine, int64, error) {
	if len(imageBytes) == 0 || len(imageBytes) > 20<<20 {
		return nil, 0, errors.New("ocr_failed")
	}
	start := time.Now()
	p, err := o.ensureWorker(ctx)
	if err != nil {
		return nil, 0, err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", p.target+"/ocr", bytes.NewReader(imageBytes))
	if err != nil {
		return nil, 0, errors.New("ocr_failed")
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("X-OCR-Token", p.token)

	client := &http.Client{Timeout: 60 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, errors.New("ocr_failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, 0, errors.New("ocr_failed")
	}
	var parsed struct {
		Lines []OCRLine `json:"lines"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&parsed); err != nil {
		return nil, 0, errors.New("ocr_failed")
	}
	o.mu.Lock()
	o.lastUse = time.Now()
	o.mu.Unlock()
	return parsed.Lines, time.Since(start).Milliseconds(), nil
}
