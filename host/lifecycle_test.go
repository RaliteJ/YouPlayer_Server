package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestMaintain(t *testing.T) {
	for _, tt := range []struct {
		name, engine, conflict string
		uninstall, absent      bool
	}{
		{name: "stop", engine: "podman"},
		{name: "uninstall", engine: "docker", uninstall: true},
		{name: "partial install", engine: "podman", absent: true, uninstall: true},
		{name: "foreign unit", engine: "docker", conflict: "unit", uninstall: true},
		{name: "foreign compose", engine: "docker", conflict: "compose", uninstall: true},
		{name: "legacy pod", engine: "podman", conflict: "pod", uninstall: true},
		{name: "systemd failure", engine: "podman", conflict: "systemd", uninstall: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			root, home := t.TempDir(), t.TempDir()
			config := filepath.Join(root, ".updates/host/config.json")
			must(t, writeJSON(config, configuration{tt.engine, project, "linux/amd64"}))
			env := filepath.Join(root, ".env")
			must(t, os.WriteFile(env, []byte("deliberately invalid env"), 0600))
			unit := updatesUnitFile(home)
			if !tt.absent {
				must(t, os.MkdirAll(filepath.Dir(unit), 0700))
				must(t, os.WriteFile(unit, []byte("synthetic unit"), 0600))
			}
			d, err := newDeployment(root, configuration{tt.engine, project, "linux/amd64"})
			must(t, err)
			backend := strings.Repeat("a", 64)
			frontend := strings.Repeat("b", 64)
			redis := strings.Repeat("c", 64)
			oldDigest := "sha256:" + strings.Repeat("d", 64)
			compose := filepath.Join(root, "docker-compose.release.yml")
			if tt.engine == "podman" {
				compose = "docker-compose.release.yml"
			}
			if tt.conflict == "compose" {
				compose = filepath.Join(root, "docker-compose.yml")
			}
			var containers []container
			for _, id := range []string{backend, frontend, redis} {
				var ct container
				ct.ID = id
				ct.Config.Labels = map[string]string{
					d.projectLabel():                          project,
					"com.docker.compose.project.working_dir":  root,
					"com.docker.compose.project.config_files": compose + ",.updates/host/images.json",
				}
				ct.State.Running = id != frontend
				if tt.conflict == "pod" && id == redis {
					ct.Pod = strings.Repeat("e", 64)
				}
				containers = append(containers, ct)
			}
			encoded, err := json.Marshal(containers)
			must(t, err)
			var changes []string
			run := func(p string, args, _ []string) (string, error) {
				line := strings.Join(args, " ")
				if p == "systemctl" {
					switch args[1] {
					case "show":
						if tt.absent {
							return "LoadState=not-found\n", nil
						}
						dir := root
						if tt.conflict == "unit" {
							dir = home
						}
						return "LoadState=loaded\nWorkingDirectory=" + dir + "\nFragmentPath=" + unit + "\n", nil
					case "disable", "daemon-reload":
						changes = append(changes, "systemctl "+line)
						if tt.conflict == "systemd" {
							return "", failure("command-failed")
						}
						return "", nil
					}
				} else if p == tt.engine {
					switch line {
					case "ps -a -q --no-trunc --filter label=" + d.projectLabel() + "=" + project:
						return strings.Join([]string{backend, frontend, redis}, "\n"), nil
					case "container inspect " + strings.Join([]string{backend, frontend, redis}, " "):
						return string(encoded), nil
					case "network ls --filter label=" + d.projectLabel() + "=" + project + " --format {{.Name}}":
						return project + "_private\n" + project + "_sessions\nunrelated\n", nil
					case "image ls --digests --format {{.Repository}} {{.Tag}} {{.Digest}}":
						return "ghcr.io/ralitej/youplayer-server-backend <none> " + oldDigest +
							"\nghcr.io/ralitej/youplayer-server-frontend v1.2.3 <none>" +
							"\ndocker.io/library/redis 7-alpine " + oldDigest +
							"\nghcr.io/ralitej/youplayer-server-backend-unrelated tag <none>\n", nil
					}
					switch args[0] {
					case "stop", "rm", "image", "network":
						changes = append(changes, p+" "+line)
						return "", nil
					}
				}
				t.Fatalf("unexpected command: %s %s", p, line)
				return "", nil
			}
			err = maintain(root, home, tt.uninstall, run)
			if (err != nil) != (tt.conflict != "") {
				t.Fatalf("unexpected result: %v", err)
			}
			var expected []string
			if !tt.absent && (tt.conflict == "" || tt.conflict == "systemd") {
				expected = append(expected, "systemctl --user disable --now "+updatesUnit)
			}
			if tt.conflict == "" {
				expected = append(expected, tt.engine+" stop "+backend+" "+redis)
				if tt.uninstall {
					expected = append(expected,
						tt.engine+" rm "+backend+" "+frontend+" "+redis,
						tt.engine+" network rm "+project+"_private",
						tt.engine+" network rm "+project+"_sessions",
						tt.engine+" image rm ghcr.io/ralitej/youplayer-server-backend@"+oldDigest,
						tt.engine+" image rm ghcr.io/ralitej/youplayer-server-frontend:v1.2.3")
					if !tt.absent {
						expected = append(expected, "systemctl --user daemon-reload")
					}
				}
			}
			if !reflect.DeepEqual(changes, expected) {
				t.Fatalf("commands:\n%v\nwanted:\n%v", changes, expected)
			}
			_, err = os.Stat(unit)
			if tt.absent || tt.uninstall && tt.conflict == "" {
				if !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("unit should be absent: %v", err)
				}
			} else {
				must(t, err)
			}
			_, err = os.Stat(config)
			must(t, err)
			out, err := os.ReadFile(env)
			must(t, err)
			if string(out) != "deliberately invalid env" {
				t.Fatal(".env modified")
			}
		})
	}
}
