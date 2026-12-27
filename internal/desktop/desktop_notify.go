package desktop

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log/slog"
	"strings"

	"github.com/shusfun/mistral/internal/app"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
)

func shouldNotifyOperationKind(kind string) bool {
	switch kind {
	case "update", "install", "import", "prepare", "start", "stop", "restart", "ocr_install", "fallback_cpu":
		return true
	default:
		return false
	}
}

func routeForOperation(op app.Operation) string {
	switch op.Kind {
	case "update":
		return "updates"
	case "install", "import":
		return "models"
	case "prepare", "start", "stop", "restart":
		return "instances"
	case "ocr_install":
		if op.Source == "translate" {
			return "translate"
		}
		return "updates"
	case "fallback_cpu":
		return "overview"
	default:
		return "activity"
	}
}

func (s *Service) routeForNotification(id string) string {
	s.mu.Lock()
	route := s.notificationRoutes[id]
	s.mu.Unlock()
	if route != "" {
		return route
	}
	if strings.HasPrefix(id, pairingNotificationPrefix) {
		return "connection"
	}
	return "activity"
}

func pairingNotificationID(requestID string) string {
	return pairingNotificationPrefix + requestID
}

func clientDisplayName(clientType string, en bool) string {
	if clientType == "t3_powertools" {
		return "T3 PowerTools"
	}
	if en {
		return "Browser extension"
	}
	return "浏览器扩展"
}

func formatPairingNotificationBody(clientType, code string, reauthorize, en bool) string {
	name := clientDisplayName(clientType, en)
	if reauthorize {
		if en {
			return name + " requested reauthorization (approving replaces its old token). Code " + code
		}
		return name + " 请求重新授权（批准后会替换旧 Token），核对码 " + code
	}
	if en {
		return name + " requested to connect. Code " + code
	}
	return name + " 请求接入，核对码 " + code
}

func (s *Service) activeNotifier() notificationSender {
	if s.pairingNotifier != nil {
		return s.pairingNotifier
	}
	if s.notifier != nil {
		return s.notifier
	}
	return nil
}

func (s *Service) pairingWindowState() (visible, minimised, focused bool) {
	if s.windowStateFn != nil {
		return s.windowStateFn()
	}
	if s.window == nil {
		return false, false, false
	}
	return s.window.IsVisible(), s.window.IsMinimised(), s.window.IsFocused()
}

func (s *Service) triggerShowRoute(route string) {
	if s.showRouteFn != nil {
		s.showRouteFn(route)
		return
	}
	if s.window != nil && s.host != nil {
		s.ShowRoute(route)
	}
}

func (s *Service) PairingRequested(requestID string) {
	if requestID == "" || s.manager == nil {
		return
	}
	ticket, ok := s.manager.PendingPairing(requestID)
	if !ok {
		return
	}
	notifID := pairingNotificationID(requestID)

	s.mu.Lock()
	if s.notified == nil {
		s.notified = map[string]bool{}
	}
	if s.notificationRoutes == nil {
		s.notificationRoutes = map[string]string{}
	}
	if _, found := s.notified[notifID]; found {
		s.mu.Unlock()
		return
	}
	if len(s.notificationOrder) >= 200 {
		evict := s.notificationOrder[0]
		delete(s.notified, evict)
		delete(s.notificationRoutes, evict)
		s.notificationOrder = s.notificationOrder[1:]
	}
	s.notificationOrder = append(s.notificationOrder, notifID)
	s.notificationRoutes[notifID] = "connection"
	s.notified[notifID] = true
	inConfirm := len(s.confirmations) > 0
	s.mu.Unlock()

	visible, minimised, focused := s.pairingWindowState()
	// 主人正在确认框中时不抢焦点，只发通知；窗口不可见、最小化或未聚焦时唤起并切到 connection。
	if !inConfirm && (!visible || minimised || !focused) {
		s.triggerShowRoute("connection")
	}

	n := s.activeNotifier()
	if n == nil {
		return
	}
	allowed, err := n.CheckNotificationAuthorization()
	if err != nil || !allowed {
		return
	}
	en := s.manager.Language() == "en-US"
	body := formatPairingNotificationBody(ticket.ClientType, ticket.Code, ticket.Reauthorize, en)
	if err := n.SendNotification(notifications.NotificationOptions{ID: notifID, Title: "mistral", Body: body}); err != nil {
		slog.Warn("notification.failed", "reason", "NATIVE_NOTIFICATION_UNAVAILABLE")
	} else {
		s.manager.NativeTrace("notification.pairing", "")
	}
}

func (s *Service) notifyTask(id string) (bool, error) {
	op, ok := s.manager.CompletedOperation(id)
	if !ok || !shouldNotifyOperationKind(op.Kind) {
		return false, nil
	}
	if op.Kind == "update" && op.Step == "already_current" {
		return false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if sent, found := s.notified[id]; found {
		return sent, nil
	}
	if s.notificationRoutes == nil {
		s.notificationRoutes = map[string]string{}
	}
	if len(s.notificationOrder) >= 200 {
		evict := s.notificationOrder[0]
		delete(s.notified, evict)
		delete(s.notificationRoutes, evict)
		s.notificationOrder = s.notificationOrder[1:]
	}
	s.notificationOrder = append(s.notificationOrder, id)
	s.notificationRoutes[id] = routeForOperation(op)
	if s.window != nil && s.window.IsFocused() && s.window.IsVisible() {
		s.notified[id] = false
		s.manager.NativeTrace("notification.foreground", op.TraceID)
		return false, nil
	}
	if s.notifier == nil {
		s.notified[id] = true
		return true, nil
	}
	allowed, err := s.notifier.CheckNotificationAuthorization()
	if err != nil || !allowed {
		s.notified[id] = true
		return true, nil
	}
	body := s.text("任务已完成，可返回管理器查看。", "Task completed. Open the manager to review.")
	if op.State == "failed" {
		body = s.text("任务失败，请返回管理器查看原因。", "Task failed. Open the manager for details.")
	}
	if detail := strings.TrimSpace(op.Detail); detail != "" {
		runes := []rune(detail)
		if len(runes) > 120 {
			detail = string(runes[:120]) + "…"
		}
		body = body + " " + detail
	}
	s.notified[id] = true
	err = s.notifier.SendNotification(notifications.NotificationOptions{ID: op.ID, Title: "mistral", Body: body})
	if err == nil {
		s.manager.NativeTrace("notification.native", op.TraceID)
		s.notified[id] = true
	}
	return true, err
}

func (s *Service) TaskCompleted(id string) {
	if _, err := s.notifyTask(id); err != nil {
		slog.Warn("notification.failed", "reason", "NATIVE_NOTIFICATION_UNAVAILABLE")
	}
}

func (s *Service) confirm(ctx context.Context, trace, message string) bool {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return false
	}
	id := hex.EncodeToString(nonce[:])
	answer := make(chan bool, 1)
	s.mu.Lock()
	s.confirmations[id] = answer
	s.mu.Unlock()
	defer func() { s.mu.Lock(); delete(s.confirmations, id); s.mu.Unlock() }()
	s.Show()
	s.host.Event.Emit("desktop:confirm", map[string]string{"id": id, "message": message, "trace": trace})
	select {
	case accepted := <-answer:
		return accepted
	case <-ctx.Done():
		return false
	}
}
