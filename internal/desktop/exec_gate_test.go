package desktop

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// TestStaticDesktopExecCallsCaptureStderr enforces the D26 rule in internal/desktop:
// synchronous exec.Cmd.Run() calls must go through runCmdWithStderr so failures preserve
// both exit code and stderr instead of silently discarding child output.
func TestStaticDesktopExecCallsCaptureStderr(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	var violations []string
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		if name == "exec_diag.go" {
			continue
		}
		file, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		cmdVars := map[string]bool{}
		ast.Inspect(file, func(n ast.Node) bool {
			switch node := n.(type) {
			case *ast.AssignStmt:
				for i, rhs := range node.Rhs {
					if i < len(node.Lhs) && isExecCommandCall(rhs) {
						if id, ok := node.Lhs[i].(*ast.Ident); ok && id.Name != "_" {
							cmdVars[id.Name] = true
						}
					}
				}
			case *ast.ValueSpec:
				for i, val := range node.Values {
					if i < len(node.Names) && isExecCommandCall(val) && node.Names[i].Name != "_" {
						cmdVars[node.Names[i].Name] = true
					}
				}
			}
			return true
		})
		ast.Inspect(file, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "Run" {
				return true
			}
			if isExecCommandCall(sel.X) {
				pos := fset.Position(call.Pos())
				violations = append(violations, pos.String()+": direct exec.Command(...).Run() discards stderr; use runCmdWithStderr")
				return true
			}
			if id, ok := sel.X.(*ast.Ident); ok && cmdVars[id.Name] {
				pos := fset.Position(call.Pos())
				violations = append(violations, fmt.Sprintf("%s:%d: %s.Run() discards stderr; use runCmdWithStderr", filepath.Base(pos.Filename), pos.Line, id.Name))
			}
			return true
		})
	}
	sort.Strings(violations)
	if len(violations) > 0 {
		t.Fatalf("exec.Cmd stderr gate violations:\n%s", strings.Join(violations, "\n"))
	}
}

func isExecCommandCall(expr ast.Expr) bool {
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return false
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	pkg, ok := sel.X.(*ast.Ident)
	if !ok || pkg.Name != "exec" {
		return false
	}
	return sel.Sel.Name == "Command" || sel.Sel.Name == "CommandContext"
}
