package main

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

var configName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
var optionalConfigNames = []string{
	"YOUPLAYER_UPLOAD_MAX_BYTES", "YOUPLAYER_SOUNDCLOUD_ENABLED", "YOUPLAYER_SOUNDCLOUD_WEB_SEARCH_ENABLED",
	"YOUPLAYER_SOUNDCLOUD_DOWNLOAD_ENABLED", "YOUPLAYER_SOUNDCLOUD_CLIENT_ID", "YOUPLAYER_SOUNDCLOUD_CLIENT_SECRET",
}

func configKeys(root string) (map[string]bool, error) {
	compose, err := os.ReadFile(filepath.Join(root, "docker-compose.release.yml"))
	if err != nil || !strings.Contains(string(compose), "x-youplayer-config: 1") {
		return nil, failure("incompatible-release")
	}
	data, err := os.ReadFile(filepath.Join(root, ".env"))
	if err != nil {
		return nil, err
	}
	keys := map[string]bool{}
	for _, name := range optionalConfigNames {
		keys[name] = false
	}
	for _, line := range strings.Split(string(data), "\n") {
		name, value, ok := strings.Cut(strings.TrimSpace(line), "=")
		if ok && configName.MatchString(name) && name != "COMPOSE_PROJECT_NAME" {
			keys[name] = strings.Trim(value, "'\" ") != ""
		}
	}
	return keys, nil
}

func replacePrivate(file string, data []byte) error {
	dir := filepath.Dir(file)
	f, err := os.CreateTemp(dir, ".env-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = f.Chmod(0600); err == nil {
		_, err = f.Write(data)
	}
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(f.Name(), file); err != nil {
		return err
	}
	return syncDirectory(dir)
}

func restoreConfigBackup(root string) error {
	backup := filepath.Join(root, ".updates/host/config-backup")
	data, err := os.ReadFile(backup)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err = replacePrivate(filepath.Join(root, ".env"), data); err != nil {
		return err
	}
	return removeDurable(backup)
}

func applyConfig(root string, changes map[string]*string) error {
	file := filepath.Join(root, ".env")
	stat, err := os.Lstat(file)
	if err != nil || !stat.Mode().IsRegular() || stat.Mode().Perm()&0077 != 0 {
		return failure("environment-invalid")
	}
	before, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	if len(before) > 16384 {
		return failure("environment-invalid")
	}
	lines := strings.Split(strings.TrimSuffix(string(before), "\n"), "\n")
	seen := map[string]bool{}
	for i, line := range lines {
		name, _, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok || !configName.MatchString(name) {
			continue
		}
		if seen[name] {
			return failure("environment-invalid")
		}
		seen[name] = true
		if value, changed := changes[name]; changed {
			if name == "COMPOSE_PROJECT_NAME" {
				return failure("invalid-request")
			}
			if value == nil {
				lines[i] = name + "="
			} else {
				lines[i] = name + "=" + *value
			}
		}
	}
	var added []string
	for name, value := range changes {
		if !configName.MatchString(name) || name == "COMPOSE_PROJECT_NAME" || !(strings.HasPrefix(name, "YOUPLAYER_") || strings.HasPrefix(name, "FIRST_TRACK_")) && !seen[name] {
			return failure("invalid-request")
		}
		if value != nil && (len(*value) > 4096 || strings.ContainsAny(*value, "\r\n\x00") || strings.TrimSpace(*value) != *value) {
			return failure("invalid-request")
		}
		if !seen[name] {
			allowed := false
			for _, optional := range optionalConfigNames {
				if name == optional {
					allowed = true
					break
				}
			}
			if !allowed {
				return failure("invalid-request")
			}
			if value == nil {
				added = append(added, name+"=")
			} else {
				added = append(added, name+"="+*value)
			}
		}
	}
	sort.Strings(added)
	lines = append(lines, added...)
	after := []byte(strings.Join(lines, "\n") + "\n")
	if len(after) > 16384 {
		return failure("invalid-request")
	}
	backup := filepath.Join(root, ".updates/host/config-backup")
	if err = privateWrite(backup, before); err != nil {
		return err
	}
	if err = syncDirectory(filepath.Dir(backup)); err != nil {
		return err
	}
	if err = replacePrivate(file, after); err != nil {
		_ = restoreConfigBackup(root)
		return err
	}
	if _, err = composeEnvironment(root, os.Environ()); err != nil {
		_ = restoreConfigBackup(root)
		return err
	}
	return nil
}
