package app

import (
	"encoding/json"
	"testing"
)

func TestDeploymentViewPort(t *testing.T) {
	t.Run("running_returns_engine_listen_port", func(t *testing.T) {
		a := fixtureApp(t)
		a.mu.Lock()
		a.engine = &engineProcess{target: "http://127.0.0.1:43215"}
		a.state.State = "running"
		a.mu.Unlock()

		views := a.deploymentViews()
		if len(views) != 1 {
			t.Fatalf("len(views) = %d, want 1", len(views))
		}
		if views[0].Port != 43215 {
			t.Fatalf("views[0].Port = %d, want 43215", views[0].Port)
		}
		raw, err := json.Marshal(views[0])
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		if got, ok := m["port"].(float64); !ok || int(got) != 43215 {
			t.Fatalf("json port = %v (ok=%v), want 43215", m["port"], ok)
		}
	})

	t.Run("stopped_with_no_configured_port_omits_field", func(t *testing.T) {
		// Deployment/Config currently have no static port field (ports are assigned dynamically via freePort()).
		a := fixtureApp(t)
		views := a.deploymentViews()
		if len(views) != 1 {
			t.Fatalf("len(views) = %d, want 1", len(views))
		}
		if views[0].Port != 0 {
			t.Fatalf("views[0].Port = %d, want 0", views[0].Port)
		}
		raw, err := json.Marshal(views[0])
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		if _, exists := m["port"]; exists {
			t.Fatalf("expected port field to be omitted when 0, got %s", string(raw))
		}
	})

	t.Run("running_child_deployment_port_isolated", func(t *testing.T) {
		a := fixtureApp(t)
		d := Deployment{ID: "child-port", Model: "fixture.gguf", Backend: "cpu"}
		child := a.newDeployment(d)
		child.mu.Lock()
		child.engine = &engineProcess{target: "http://127.0.0.1:51234"}
		child.state.State = "running"
		child.mu.Unlock()
		a.mu.Lock()
		a.config.Deployments = append(a.config.Deployments, d)
		a.deployments[d.ID] = child
		a.mu.Unlock()

		views := a.deploymentViews()
		var gotChild, gotDefault *DeploymentView
		for i := range views {
			if views[i].ID == "child-port" {
				gotChild = &views[i]
			} else {
				gotDefault = &views[i]
			}
		}
		if gotChild == nil || gotChild.Port != 51234 {
			t.Fatalf("child view = %+v, want port 51234", gotChild)
		}
		if gotDefault == nil || gotDefault.Port != 0 {
			t.Fatalf("default view = %+v, want port 0", gotDefault)
		}
	})
}
