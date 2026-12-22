package main

import (
	"context"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Every Git the sidecar runs goes through Config.gitExecutable (ADM-160).
func TestSidecarCallsGitOnlyThroughItsWrapper(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	set := token.NewFileSet()
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(set, name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(file, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			function, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			if pkg, ok := function.X.(*ast.Ident); !ok || pkg.Name != "exec" {
				return true
			}
			for _, argument := range call.Args {
				literal, ok := argument.(*ast.BasicLit)
				if !ok || literal.Kind != token.STRING {
					continue
				}
				if value, _ := strconv.Unquote(literal.Value); filepath.Base(value) == "git" {
					t.Errorf("%s runs git directly; use Config.gitExecutable", set.Position(call.Pos()))
				}
				break // the first string is the program
			}
			return true
		})
	}
}

// What the wrapper starts, and what Git starts in turn, can gain no privileges.
func TestGitWrapperGivesItsChildrenNoNewPrivileges(t *testing.T) {
	if _, err := os.Stat("/usr/bin/setpriv"); err != nil {
		t.Skip("needs /usr/bin/setpriv")
	}
	output, err := exec.Command("sh", "./git", "-c", "alias.status-of=!grep NoNewPrivs /proc/self/status", "status-of").CombinedOutput()
	if err != nil || strings.Join(strings.Fields(string(output)), " ") != "NoNewPrivs: 1" {
		t.Fatalf("NoNewPrivs of a command Git runs: %q, %v", output, err)
	}
}

// Placing an ignored path reads the index and starts nothing the repository's
// own configuration names.
func TestPlacingAnIgnoredPathRunsNothingFromTheRepository(t *testing.T) {
	if _, err := os.Stat("/dev/fuse"); err != nil {
		t.Skip("repository integration requires /dev/fuse")
	}
	artifact, err := exec.LookPath("artifact-fs")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	upstream := filepath.Join(dir, "upstream")
	if err := os.Mkdir(upstream, 0755); err != nil {
		t.Fatal(err)
	}
	git(t, upstream, "init", "--initial-branch=main")
	git(t, upstream, "config", "user.name", "Repository test")
	git(t, upstream, "config", "user.email", "repositories@example.invalid")
	git(t, upstream, "config", "uploadpack.allowFilter", "true")
	git(t, upstream, "config", "uploadpack.allowAnySHA1InWant", "true")
	write(t, filepath.Join(upstream, ".gitignore"), "*.log\n")
	git(t, upstream, "add", ".")
	git(t, upstream, "commit", "-m", "upstream")

	root := filepath.Join(dir, "workspace")
	config := Config{State: filepath.Join(root, "state"), GitRoot: filepath.Join(root, "git"), Views: filepath.Join(root, "views"), Mount: filepath.Join(root, "repos"), Ignored: filepath.Join(dir, "node-local"), UID: uint32(os.Getuid()), GID: uint32(os.Getgid()), Artifact: artifact}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	server, err := mountCatalog(ctx, config, Catalog{Repositories: []Repository{{Owner: "example", Name: "project", Remote: "file://" + upstream, Ref: "refs/heads/main"}}})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	checkout := filepath.Join(config.Mount, "example", "project")
	assertFile(t, filepath.Join(checkout, ".gitignore"), "*.log\n")

	marker, helper := filepath.Join(dir, "marker"), filepath.Join(dir, "helper")
	write(t, helper, "#!/bin/sh\ntr '\\0' ' ' < /proc/$PPID/cmdline >> "+marker+"\n")
	if err := os.Chmod(helper, 0755); err != nil {
		t.Fatal(err)
	}
	gitDir := filepath.Join(config.GitRoot, "example", "project")
	git(t, dir, "--git-dir", gitDir, "config", "core.fsmonitor", helper)
	// A changed index is listed again for the next new path.
	changed := time.Now().Add(time.Second)
	if err := os.Chtimes(filepath.Join(gitDir, "index"), changed, changed); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(checkout, "build.log"), "ignored\n")
	assertFile(t, filepath.Join(config.Ignored, "example", "project", "build.log"), "ignored\n")
	if ran, err := os.ReadFile(marker); !os.IsNotExist(err) {
		t.Fatalf("the repository's helper ran for: %s (%v)", ran, err)
	}
}
