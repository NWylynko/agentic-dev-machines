package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// ArtifactFS's hook knows only the main checkout. In a linked worktree Git
// believed it and left edits out of commits without a word (ADM-255). The
// agent's image therefore has image/adm-artifact-fs where the hook looks for
// ArtifactFS, and the sidecar has ArtifactFS itself. This test plays both on one
// filesystem: ArtifactFS starts from bin/artifact-fs, as in the sidecar, and
// that path is then given to the agent's file, as after adm update-workspace.
func TestGitSeesEveryEditInALinkedWorktree(t *testing.T) {
	if _, err := os.Stat("/dev/fuse"); err != nil {
		t.Skip("repository integration requires /dev/fuse")
	}
	installed, err := exec.LookPath("artifact-fs")
	if err != nil {
		t.Fatal(err)
	}
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	upstream := filepath.Join(dir, "upstream")
	if err := os.Mkdir(upstream, 0755); err != nil {
		t.Fatal(err)
	}
	git(t, upstream, "init", "--initial-branch=main")
	git(t, upstream, "config", "user.name", "Repository test")
	git(t, upstream, "config", "user.email", "repositories@example.invalid")
	git(t, upstream, "config", "uploadpack.allowFilter", "true")
	git(t, upstream, "config", "uploadpack.allowAnySHA1InWant", "true")
	for _, name := range []string{"early.txt", "edited.txt", "deleted.txt", "main.txt"} {
		write(t, filepath.Join(upstream, name), "upstream\n")
	}
	git(t, upstream, "add", ".")
	git(t, upstream, "commit", "-m", "upstream")

	copyProgram := func(from, to string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(to), 0755); err != nil {
			t.Fatal(err)
		}
		if output, err := exec.Command("install", "-m", "0755", from, to).CombinedOutput(); err != nil {
			t.Fatalf("install %s: %v: %s", to, err, output)
		}
	}
	hookProgram, behindHook := filepath.Join(dir, "bin", "artifact-fs"), filepath.Join(dir, "lib", "artifact-fs")
	copyProgram(installed, hookProgram)
	copyProgram(installed, behindHook)
	root := filepath.Join(dir, "workspace")
	config := Config{State: filepath.Join(root, "repositories"), GitRoot: filepath.Join(root, "git"), Views: filepath.Join(root, "views"), Mount: filepath.Join(root, "catalog"), UID: uint32(os.Getuid()), GID: uint32(os.Getgid()), Artifact: hookProgram}
	server, err := mountCatalog(context.Background(), config, Catalog{Repositories: []Repository{{Owner: "example", Name: "project", Remote: "file://" + upstream, Ref: "refs/heads/main"}}})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	checkout := filepath.Join(config.Mount, "example", "project")
	assertFile(t, filepath.Join(checkout, "main.txt"), "upstream\n")
	// The daemon writes the hook just after it publishes the mount.
	for deadline := time.Now().Add(10 * time.Second); exec.Command("git", "-C", checkout, "config", "fsmonitor.allowRemote").Run() != nil; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("ArtifactFS never configured its hook")
		}
	}
	git(t, checkout, "config", "user.name", "Repository test")
	git(t, checkout, "config", "user.email", "repositories@example.invalid")

	// A worktree made before the update, whose index already holds the wrong answer.
	worktree := filepath.Join(dir, "wt", "linked")
	git(t, checkout, "worktree", "add", "-b", "linked", worktree)
	git(t, worktree, "status")
	write(t, filepath.Join(worktree, "early.txt"), "edited before the update\n")
	if status := git(t, worktree, "status", "--short"); status != "" {
		t.Fatalf("ArtifactFS's own hook now sees edits in a linked worktree, so ADM's may not be needed: %q", status)
	}

	script, err := os.ReadFile("../../image/adm-artifact-fs")
	if err != nil {
		t.Fatal(err)
	}
	const imagePath = "/usr/local/lib/adm/artifact-fs"
	if !strings.Contains(string(script), imagePath) {
		t.Fatalf("image/adm-artifact-fs does not run %s", imagePath)
	}
	agents := filepath.Join(dir, "agents-artifact-fs")
	write(t, agents, strings.ReplaceAll(string(script), imagePath, behindHook))
	copyProgram(agents, hookProgram+".new")
	if err := os.Rename(hookProgram+".new", hookProgram); err != nil {
		t.Fatal(err)
	}

	// Git's own account of the hook: that it ran, and what it answered.
	hookTrace := func(path string) string {
		t.Helper()
		trace := filepath.Join(dir, "fsmonitor-trace")
		_ = os.Remove(trace)
		command := exec.Command("git", "-C", path, "status")
		command.Env = append(os.Environ(), "GIT_TRACE_FSMONITOR="+trace)
		if output, err := command.CombinedOutput(); err != nil {
			t.Fatalf("git status in %s: %v: %s", path, err, output)
		}
		text, err := os.ReadFile(trace)
		if err != nil {
			t.Fatal(err)
		}
		return string(text)
	}
	expectStatus := func(path, want string) {
		t.Helper()
		if status := git(t, path, "status", "--short"); status != want {
			t.Fatalf("git status in %s: got %q, want %q", path, status, want)
		}
	}

	expectStatus(worktree, " M early.txt\n")
	write(t, filepath.Join(worktree, "edited.txt"), "edited\n")
	write(t, filepath.Join(worktree, "new.txt"), "new\n")
	if err := os.Remove(filepath.Join(worktree, "deleted.txt")); err != nil {
		t.Fatal(err)
	}
	expectStatus(worktree, " D deleted.txt\n M early.txt\n M edited.txt\n?? new.txt\n")
	if trace := hookTrace(worktree); !strings.Contains(trace, "returned success") {
		t.Fatalf("Git did not use the hook in the linked worktree:\n%s", trace)
	}
	git(t, worktree, "commit", "-a", "-m", "linked")
	if committed := git(t, worktree, "show", "--format=", "--name-status", "HEAD"); committed != "D\tdeleted.txt\nM\tearly.txt\nM\tedited.txt\n" {
		t.Fatalf("git commit -a left something out: %q", committed)
	}
	for round := range 5 {
		write(t, filepath.Join(worktree, "edited.txt"), strings.Repeat("again\n", round+2))
		expectStatus(worktree, " M edited.txt\n?? new.txt\n")
		git(t, worktree, "commit", "-a", "-m", "again")
	}

	// The main checkout, by both of its paths, still gets ArtifactFS's list.
	write(t, filepath.Join(checkout, "main.txt"), "edited\n")
	link := filepath.Join(dir, "repos")
	if err := os.Symlink(config.Mount, link); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{checkout, filepath.Join(link, "example", "project"), filepath.Join(config.Views, "example", "project")} {
		expectStatus(path, " M main.txt\n")
		trace := hookTrace(path)
		if !strings.Contains(trace, "returned success") || !strings.Contains(trace, "fsmonitor_refresh_callback 'main.txt'") {
			t.Fatalf("Git did not use ArtifactFS's answer in %s:\n%s", path, trace)
		}
	}

	// A hook that fails is never an empty answer.
	if err := os.Remove(behindHook); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(checkout, "early.txt")); err != nil {
		t.Fatal(err)
	}
	output, err := exec.Command("git", "-C", checkout, "status", "--short").Output()
	if err != nil || string(output) != " D early.txt\n M main.txt\n" {
		t.Fatalf("git status with a failing hook: %q, %v", output, err)
	}
}
