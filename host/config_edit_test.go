package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestConfigEditAndRestore(t *testing.T) {
	root := t.TempDir()
	must(t, prepareDirectories(root))
	must(t, os.WriteFile(filepath.Join(root, "docker-compose.release.yml"), []byte("x-youplayer-config: 1\n"), 0600))
	must(t, prepareEnvironment(root, "admin", "long-test-password"))
	file := filepath.Join(root, ".env")
	before, err := os.ReadFile(file)
	must(t, err)
	newLevel := "debug"
	must(t, applyConfig(root, map[string]*string{"YOUPLAYER_LOG_LEVEL": &newLevel, "YOUPLAYER_YOUTUBE_API_KEY": nil}))
	after, err := os.ReadFile(file)
	must(t, err)
	if !strings.Contains(string(after), "YOUPLAYER_LOG_LEVEL=debug\n") || strings.Contains(string(after), "YOUPLAYER_LOG_LEVEL='info'") {
		t.Fatal("new value missing")
	}
	if strings.Contains(string(after), "YOUPLAYER_YOUTUBE_API_KEY=''") {
		t.Fatal("clear missing")
	}
	if stat, err := os.Stat(file); err != nil || stat.Mode().Perm() != 0600 {
		t.Fatal("configuration permissions changed")
	}
	must(t, restoreConfigBackup(root))
	restored, err := os.ReadFile(file)
	must(t, err)
	if string(restored) != string(before) {
		t.Fatal("rollback changed the configuration")
	}
	if err := applyConfig(root, map[string]*string{"COMPOSE_PROJECT_NAME": &newLevel}); err == nil {
		t.Fatal("project identity changed")
	}
}

func TestWorkerConfigRollback(t *testing.T) {
	w, d, _ := workerFixture(t)
	must(t, os.WriteFile(filepath.Join(w.root, "docker-compose.release.yml"), []byte("x-youplayer-config: 1\n"), 0600))
	must(t, prepareEnvironment(w.root, "admin", "long-test-password"))
	file := filepath.Join(w.root, ".env")
	before, err := os.ReadFile(file)
	must(t, err)
	value := "debug"
	d.fail = "configure"
	must(t, writeJSON(filepath.Join(w.root, ".updates/requests/release.json"), job{
		ID: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", Action: "config", Values: map[string]*string{"YOUPLAYER_LOG_LEVEL": &value},
	}))
	must(t, w.tick())
	after, err := os.ReadFile(file)
	must(t, err)
	if string(before) != string(after) || w.state.Phase != "failed" || strings.Join(d.calls, ",") != "current,configure,configure,healthy" {
		t.Fatal("configuration rollback failed", w.state.Phase, d.calls)
	}
}

func TestWorkerRestoresInterruptedConfig(t *testing.T) {
	w, d, _ := workerFixture(t)
	must(t, os.WriteFile(filepath.Join(w.root, "docker-compose.release.yml"), []byte("x-youplayer-config: 1\n"), 0600))
	must(t, prepareEnvironment(w.root, "admin", "long-test-password"))
	file := filepath.Join(w.root, ".env")
	before, err := os.ReadFile(file)
	must(t, err)
	value := "debug"
	must(t, applyConfig(w.root, map[string]*string{"YOUPLAYER_LOG_LEVEL": &value}))
	d.calls = nil
	must(t, w.initialize())
	after, err := os.ReadFile(file)
	must(t, err)
	if string(after) != string(before) || strings.Join(d.calls, ",") != "configure,resume" {
		t.Fatal("interrupted change was not restored", d.calls)
	}
}
