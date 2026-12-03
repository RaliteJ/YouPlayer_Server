package main

import (
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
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
			err = maintain(root, home, tt.uninstall, run, nil)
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

// purgeFixture prépare un dossier d'installation synthétique avec données,
// état signé et fichiers d'installation à préserver.
func purgeFixture(t *testing.T) (root, home string) {
	t.Helper()
	root, home = t.TempDir(), t.TempDir()
	must(t, writeJSON(filepath.Join(root, ".updates/host/config.json"), configuration{"podman", project, "linux/amd64"}))
	must(t, os.WriteFile(filepath.Join(root, ".env"), []byte("synthetic-private-env"), 0600))
	must(t, prepareDirectories(root))
	must(t, os.WriteFile(filepath.Join(root, "src/playlists/one.json"), []byte("one"), 0600))
	must(t, os.MkdirAll(filepath.Join(root, "src/playlists/sub"), 0700))
	must(t, os.WriteFile(filepath.Join(root, "src/playlists/sub/two.json"), []byte("two"), 0600))
	must(t, os.WriteFile(filepath.Join(root, "src/local_song/song.mp3"), []byte("song"), 0600))
	must(t, os.WriteFile(filepath.Join(root, "external-keep.txt"), []byte("keep"), 0600))
	must(t, os.Symlink(filepath.Join(root, "external-keep.txt"), filepath.Join(root, "src/playlists/keep-link.txt")))
	must(t, os.MkdirAll(filepath.Join(root, "bin"), 0700))
	must(t, os.WriteFile(filepath.Join(root, "bin/host"), []byte("synthetic binary"), 0755))
	must(t, os.WriteFile(filepath.Join(root, "docker-compose.release.yml"), []byte("synthetic compose"), 0600))
	must(t, os.WriteFile(filepath.Join(root, "INSTALL.md"), []byte("synthetic doc"), 0600))
	must(t, os.WriteFile(filepath.Join(root, "foreign.txt"), []byte("foreign file"), 0600))
	pub, priv := keys(t)
	der, err := x509.MarshalPKIXPublicKey(pub)
	must(t, err)
	must(t, os.MkdirAll(filepath.Join(root, "keys"), 0700))
	must(t, os.WriteFile(filepath.Join(root, "keys/release-public-key.pem"), pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}), 0600))
	must(t, writeJSON(filepath.Join(root, "youplayer-release.json"), signed(t, lifecycleManifest("v1.0.0", 1, "a"), priv)))
	return root, home
}

// readLinePipe vérifie la confirmation via un tube : le retour à la ligne
// suffit, sans fin de flux.
func TestReadLinePipe(t *testing.T) {
	pr, pw := io.Pipe()
	defer pr.Close()
	defer pw.Close()
	timer := time.AfterFunc(time.Second, func() { pw.Close() })
	defer timer.Stop()
	go func() { _, _ = pw.Write([]byte("SUPPRIMER\n")) }()
	line, err := readLine(pr, 64)
	if err != nil || line != "SUPPRIMER" {
		t.Fatalf("confirmation refusée à tort: %q %v", line, err)
	}
}

func TestPurge(t *testing.T) {
	for _, tt := range []struct {
		name, input string
		clone, link bool
		failVolume  bool
		wantErr     bool
	}{
		{name: "confirmed purge", input: "SUPPRIMER\n"},
		{name: "refused confirmation", input: "NON\n", wantErr: true},
		{name: "eof", input: "", wantErr: true},
		{name: "eof without newline", input: "SUPPRIMER", wantErr: true},
		{name: "nonexact confirmation", input: "SUPPRIMER\r\r\n", wantErr: true},
		{name: "volume failure keeps data", input: "SUPPRIMER\n", failVolume: true, wantErr: true},
		{name: "clone refused", clone: true, wantErr: true},
		{name: "symlinked data directory refused", input: "SUPPRIMER\n", link: true, wantErr: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			root, home := purgeFixture(t)
			if tt.clone {
				must(t, os.MkdirAll(filepath.Join(root, ".git"), 0700))
			}
			if tt.link {
				target := t.TempDir()
				sentinel := filepath.Join(target, "keep")
				must(t, os.WriteFile(sentinel, []byte("keep"), 0600))
				source := filepath.Join(root, "src/playlists")
				must(t, os.Rename(source, source+".original"))
				must(t, os.Symlink(target, source))
				t.Cleanup(func() {
					if data, err := os.ReadFile(sentinel); err != nil || string(data) != "keep" {
						t.Errorf("symlink target changed: %q, %v", data, err)
					}
				})
			}
			var changes []string
			run := func(p string, args, _ []string) (string, error) {
				line := strings.Join(args, " ")
				if p == "systemctl" {
					switch args[1] {
					case "show":
						return "LoadState=not-found\n", nil
					case "disable", "daemon-reload":
						changes = append(changes, "systemctl "+line)
						return "", nil
					}
				} else if p == "podman" {
					switch {
					case strings.HasPrefix(line, "ps -a -q"):
						return "", nil
					case strings.HasPrefix(line, "network ls"):
						return "", nil
					case strings.HasPrefix(line, "image ls"):
						return "", nil
					case line == "volume ls --format {{.Name}}":
						return strings.Join([]string{
							project + "_youplayer_data", project + "_redis_data", project + "_frontend_certs",
							"youplayer_data", "other-project_youplayer_data"}, "\n"), nil
					case strings.HasPrefix(line, "volume rm"):
						changes = append(changes, "podman "+line)
						if tt.failVolume {
							return "", failure("command-failed")
						}
						return "", nil
					}
				}
				t.Fatalf("unexpected command: %s %s", p, line)
				return "", nil
			}
			err := purge(root, home, strings.NewReader(tt.input), run)
			if (err != nil) != tt.wantErr {
				t.Fatalf("unexpected result: %v", err)
			}
			if tt.wantErr && !tt.failVolume {
				if len(changes) != 0 {
					t.Fatalf("mutated on refusal: %v", changes)
				}
				if _, statErr := os.Stat(filepath.Join(root, ".env")); statErr != nil {
					t.Fatal(".env removed on refusal")
				}
				if _, statErr := os.Stat(filepath.Join(root, ".updates/host/config.json")); statErr != nil {
					t.Fatal("state removed on refusal")
				}
				return
			}
			joined := strings.Join(changes, "\n")
			if tt.wantErr && tt.failVolume {
				if !strings.Contains(joined, "volume rm") {
					t.Fatal("volume removal not attempted:", joined)
				}
				// Données et état conservés pour retenter la purge.
				if _, statErr := os.Stat(filepath.Join(root, ".env")); statErr != nil {
					t.Fatal(".env removed despite volume failure")
				}
				if _, statErr := os.Stat(filepath.Join(root, ".updates/host/config.json")); statErr != nil {
					t.Fatal("state removed despite volume failure")
				}
				return
			}
			// Purge nominale : volumes exacts du projet, jamais les noms
			// étrangers ni legacy, sans force ni prune.
			want := "podman volume rm " + strings.Join([]string{
				project + "_youplayer_data", project + "_redis_data", project + "_frontend_certs"}, " ")
			if joined != want {
				t.Fatalf("commands:\n%s\nwanted:\n%s", joined, want)
			}
			if _, statErr := os.Stat(filepath.Join(root, ".env")); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatal(".env not removed")
			}
			// La cible externe du lien symbolique est préservée.
			kept, readErr := os.ReadFile(filepath.Join(root, "external-keep.txt"))
			if readErr != nil || string(kept) != "keep" {
				t.Fatal("external symlink target not preserved:", readErr)
			}
			for _, name := range []string{"src/playlists/one.json", "src/playlists/sub/two.json", "src/playlists/keep-link.txt", "src/local_song/song.mp3", ".updates"} {
				if _, statErr := os.Lstat(filepath.Join(root, name)); !errors.Is(statErr, os.ErrNotExist) {
					t.Fatalf("%s not removed", name)
				}
			}
			for _, name := range []string{"src/playlists", "src/local_song", "bin/host", "docker-compose.release.yml", "INSTALL.md", "foreign.txt", "keys/release-public-key.pem", "youplayer-release.json"} {
				if _, statErr := os.Stat(filepath.Join(root, name)); statErr != nil {
					t.Fatalf("%s should be preserved: %v", name, statErr)
				}
			}
		})
	}
}

func lifecycleManifest(version string, sequence int64, digit string) manifest {
	m := sample(version, sequence)
	if previewRelease {
		m.Platforms = map[string]images{"linux/" + runtime.GOARCH: {}}
	}
	for _, refs := range m.Platforms {
		for i, service := range services {
			ref := releaseImageRepos()[i]
			if previewRelease {
				refs[service] = ref + ":" + strings.Repeat(digit, 64)
			} else {
				refs[service] = ref + "@sha256:" + strings.Repeat(digit, 64)
			}
		}
	}
	return m
}

// reinstallFixture écrit une archive signée, un état installé correspondant
// et les données conservées d'une désinstallation ordinaire. Le dossier est
// créé dans le répertoire courant, hors de /tmp, comme installFixture.
func reinstallFixture(t *testing.T, engine string) (string, string, *engineFixture) {
	t.Helper()
	folder, err := os.MkdirTemp(".", ".installer-")
	must(t, err)
	root, err := filepath.Abs(folder)
	must(t, err)
	t.Cleanup(func() { os.RemoveAll(root) })
	home := t.TempDir()
	pub, priv := keys(t)
	der, err := x509.MarshalPKIXPublicKey(pub)
	must(t, err)
	must(t, os.MkdirAll(filepath.Join(root, "keys"), 0700))
	must(t, os.WriteFile(filepath.Join(root, "keys/release-public-key.pem"), pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}), 0600))
	must(t, writeJSON(filepath.Join(root, "youplayer-release.json"), signed(t, lifecycleManifest("v1.0.0", 1, "a"), priv)))
	must(t, prepareEnvironment(root, "synthetic", "synthetic-password"))
	must(t, prepareDirectories(root))
	must(t, writeJSON(filepath.Join(root, ".updates/host/config.json"), configuration{engine, project, "linux/" + runtime.GOARCH}))
	// État installé : références distinctes de celles de l'archive, pour
	// prouver que la réinstallation utilise le manifeste installé signé.
	installed := lifecycleManifest("v1.1.0", 2, "c")
	must(t, writeJSON(filepath.Join(root, ".updates/host/release-state.json"), installedState{Envelope: signed(t, installed, priv)}))
	f := &engineFixture{refs: installed.Platforms["linux/"+runtime.GOARCH], volumes: project + "_youplayer_data\nother_volume"}
	return root, home, f
}

func TestReinstall(t *testing.T) {
	engine := "docker"
	root, home, f := reinstallFixture(t, engine)
	exe := filepath.Join(root, "bin/youplayer-host-linux-"+runtime.GOARCH)
	stateBefore, err := os.ReadFile(filepath.Join(root, ".updates/host/release-state.json"))
	must(t, err)
	envBefore, err := os.ReadFile(filepath.Join(root, ".env"))
	must(t, err)
	must(t, install(root, home, engine, exe, true, strings.NewReader(""), f.run))
	if _, err := os.Stat(filepath.Join(root, ".updates/host/service.lock")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("check unexpectedly created a service lock", err)
	}
	if previewRelease && !strings.Contains(strings.Join(f.calls, "\n"), "image inspect "+f.refs["backend"]) {
		t.Fatal("preview check did not verify the installed images", f.calls)
	}
	f.calls = nil
	must(t, install(root, home, engine, exe, false, strings.NewReader(""), f.run))
	stateAfter, err := os.ReadFile(filepath.Join(root, ".updates/host/release-state.json"))
	must(t, err)
	if string(stateBefore) != string(stateAfter) {
		t.Fatal("signed state rewritten on reinstall")
	}
	envAfter, err := os.ReadFile(filepath.Join(root, ".env"))
	must(t, err)
	if string(envBefore) != string(envAfter) {
		t.Fatal(".env rewritten on reinstall")
	}
	if _, statErr := os.Stat(filepath.Join(home, ".config/systemd/user/"+updatesUnit)); statErr != nil {
		t.Fatal("unit not installed:", statErr)
	}
	joined := strings.Join(f.calls, "\n")
	if !strings.Contains(joined, " up -d --no-build") || !strings.Contains(joined, "enable --now") {
		t.Fatal(joined)
	}
	// Les images utilisées sont celles du manifeste installé signé, pas les
	// références de l'archive.
	if !strings.Contains(joined, f.refs["backend"]) || strings.Contains(joined, "volume create") {
		t.Fatal("installed manifest refs not used:", joined)
	}
	// Refus : transaction non résolue, conteneurs présents, unité chargée.
	for _, name := range []string{"unresolved transaction", "running containers", "unit already loaded", "missing volume", "insecure env"} {
		t.Run(name, func(t *testing.T) {
			root, home, f := reinstallFixture(t, engine)
			switch name {
			case "unresolved transaction":
				must(t, writeJSON(filepath.Join(root, ".updates/host/transaction.json"), transaction{}))
			case "running containers":
				f.active = true
			case "unit already loaded":
				f.unitLoaded = true
			case "missing volume":
				f.volumes = "other_volume"
			case "insecure env":
				must(t, os.Chmod(filepath.Join(root, ".env"), 0644))
			}
			exe := filepath.Join(root, "bin/youplayer-host-linux-"+runtime.GOARCH)
			err := install(root, home, engine, exe, false, strings.NewReader(""), f.run)
			if err == nil {
				t.Fatal("inconsistent reinstall accepted")
			}
			if strings.Contains(strings.Join(f.calls, "\n"), "pull ") {
				t.Fatal("download before reinstall refusal")
			}
			if _, statErr := os.Stat(filepath.Join(root, ".env")); statErr != nil {
				t.Fatal(".env removed by refused reinstall")
			}
		})
	}
}
