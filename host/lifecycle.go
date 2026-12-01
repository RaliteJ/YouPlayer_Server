package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func maintain(root, home string, uninstall bool, command runner) error {
	var c configuration
	if err := readJSON(filepath.Join(root, ".updates/host/config.json"), 4096, &c); err != nil {
		return fmt.Errorf("Configuration hôte de la release absente ou illisible ; aucune ressource modifiée : %w", err)
	}
	d, err := newDeployment(root, c)
	if err != nil {
		return err
	}
	if command != nil {
		d.run = command
	}
	systemctl := func(args ...string) (string, error) {
		return d.run("systemctl", append([]string{"--user"}, args...), os.Environ())
	}
	file := updatesUnitFile(home)
	info, err := os.Lstat(file)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if info != nil && !info.Mode().IsRegular() {
		return errors.New("L’unité systemd n’est pas un fichier ordinaire ; aucune ressource modifiée.")
	}
	output, err := systemctl("show", "--property=LoadState,WorkingDirectory,FragmentPath", updatesUnit)
	if err != nil {
		return err
	}
	unit := map[string]string{}
	for _, line := range strings.Split(output, "\n") {
		if key, value, ok := strings.Cut(line, "="); ok {
			unit[key] = value
		}
	}
	hasUnit := unit["LoadState"] == "loaded" && sameDirectory(unit["WorkingDirectory"], root) &&
		unit["FragmentPath"] == file
	if !hasUnit && (unit["LoadState"] != "not-found" || info != nil) {
		return errors.New("L’unité systemd ne correspond pas à ce dossier ; aucune ressource modifiée.")
	}

	// Refuse a conflicting project before touching systemd, then rescan after the
	// updater has exited because it could have recreated containers in the meantime.
	if _, err = d.releaseContainers(); err != nil {
		return err
	}
	if hasUnit {
		if info == nil {
			// A prior uninstall may have removed the unit before daemon-reload failed.
			if _, err = systemctl("stop", updatesUnit); err != nil {
				return err
			}
			if _, err = systemctl("daemon-reload"); err != nil {
				return err
			}
		} else if _, err = systemctl("disable", "--now", updatesUnit); err != nil {
			return err
		}
	}
	lock, err := lockService(root)
	if err != nil {
		return err
	}
	defer lock.Close()
	containers, err := d.releaseContainers()
	if err != nil {
		return err
	}
	var running, all []string
	for _, ct := range containers {
		all = append(all, ct.ID)
		if ct.State.Running {
			running = append(running, ct.ID)
		}
	}
	if len(running) != 0 {
		if _, err = d.engine(append([]string{"stop"}, running...)...); err != nil {
			return err
		}
	}
	if !uninstall {
		fmt.Println("YouPlayer arrêté. Conteneurs, images et données conservés.")
		return nil
	}
	if len(all) != 0 {
		if _, err = d.engine(append([]string{"rm"}, all...)...); err != nil {
			return err
		}
	}
	if err = d.removeReleaseNetworks(); err != nil {
		return err
	}
	if err = d.removeReleaseImages(); err != nil {
		return err
	}
	if info != nil {
		if err = os.Remove(file); err != nil {
			return err
		}
		if _, err = systemctl("daemon-reload"); err != nil {
			return err
		}
	}
	fmt.Println("YouPlayer désinstallé. Dossier, configuration et volumes conservés.")
	return nil
}

func sameDirectory(path, root string) bool {
	if !filepath.IsAbs(path) {
		return false
	}
	actual, err := filepath.EvalSymlinks(path)
	return err == nil && actual == root
}

func (d *deployment) releaseContainers() ([]container, error) {
	out, err := d.engine("ps", "-a", "-q", "--no-trunc", "--filter", "label="+d.projectLabel()+"="+project)
	if err != nil {
		return nil, err
	}
	ids := strings.Fields(out)
	if len(ids) == 0 {
		return nil, nil
	}
	out, err = d.engine(append([]string{"container", "inspect"}, ids...)...)
	if err != nil {
		return nil, err
	}
	var containers []container
	if json.Unmarshal([]byte(out), &containers) != nil || len(containers) != len(ids) {
		return nil, failure("deployment-changed")
	}
	seen := map[string]bool{}
	for _, id := range ids {
		if !digestPattern.MatchString(id) {
			return nil, failure("deployment-changed")
		}
		seen[id] = true
	}
	for _, ct := range containers {
		labels := ct.Config.Labels
		files := strings.Split(labels["com.docker.compose.project.config_files"], ",")
		if !seen[ct.ID] || labels[d.projectLabel()] != project ||
			!sameDirectory(labels["com.docker.compose.project.working_dir"], d.root) ||
			(files[0] != "docker-compose.release.yml" && files[0] != filepath.Join(d.root, "docker-compose.release.yml")) {
			return nil, errors.New("Des conteneurs du même projet ne correspondent pas à ce dossier de release.")
		}
		if ct.Pod != "" {
			return nil, errors.New("Un ancien pod YouPlayer est présent : vérifier sa composition avant de le retirer manuellement.")
		}
		delete(seen, ct.ID)
	}
	return containers, nil
}

func (d *deployment) removeReleaseNetworks() error {
	out, err := d.engine("network", "ls", "--filter", "label="+d.projectLabel()+"="+project, "--format", "{{.Name}}")
	if err != nil {
		return err
	}
	for _, name := range strings.Fields(out) {
		if name == project+"_private" || name == project+"_sessions" {
			if _, err := d.engine("network", "rm", name); err != nil {
				return err
			}
		}
	}
	return nil
}

func (d *deployment) removeReleaseImages() error {
	out, err := d.engine("image", "ls", "--digests", "--format", "{{.Repository}} {{.Tag}} {{.Digest}}")
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, line := range strings.Split(out, "\n") {
		parts := strings.Fields(line)
		if len(parts) != 3 {
			continue
		}
		repo, tag, digest := parts[0], parts[1], parts[2]
		if repo != "ghcr.io/ralitej/youplayer-server-backend" && repo != "ghcr.io/ralitej/youplayer-server-frontend" {
			continue
		}
		ref := repo + ":" + tag
		if tag == "<none>" {
			if !strings.HasPrefix(digest, "sha256:") || !digestPattern.MatchString(strings.TrimPrefix(digest, "sha256:")) {
				continue
			}
			ref = repo + "@" + digest
		}
		if !seen[ref] {
			if _, err := d.engine("image", "rm", ref); err != nil {
				return err
			}
			seen[ref] = true
		}
	}
	return nil
}
