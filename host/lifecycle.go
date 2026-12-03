package main

import (
	"bufio"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// identify contrôle une installation sans rien modifier : configuration hôte,
// identité de l'unité systemd et conteneurs du projet dans ce dossier.
func identify(root, home string, command runner) (*deployment, bool, os.FileInfo, error) {
	var c configuration
	if err := readJSON(filepath.Join(root, ".updates/host/config.json"), 4096, &c); err != nil {
		return nil, false, nil, fmt.Errorf("Configuration hôte de la release absente ou illisible ; aucune ressource modifiée : %w", err)
	}
	d, err := newDeployment(root, c)
	if err != nil {
		return nil, false, nil, err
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
		return nil, false, nil, err
	}
	if info != nil && !info.Mode().IsRegular() {
		return nil, false, nil, errors.New("L’unité systemd n’est pas un fichier ordinaire ; aucune ressource modifiée.")
	}
	output, err := systemctl("show", "--property=LoadState,WorkingDirectory,FragmentPath", updatesUnit)
	if err != nil {
		return nil, false, nil, err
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
		return nil, false, nil, errors.New("L’unité systemd ne correspond pas à ce dossier ; aucune ressource modifiée.")
	}
	// Refuse a conflicting project before touching systemd, then rescan after the
	// updater has exited because it could have recreated containers in the meantime.
	if _, err = d.releaseContainers(); err != nil {
		return nil, false, nil, err
	}
	return d, hasUnit, info, nil
}

func maintain(root, home string, uninstall bool, command runner, after func() error) error {
	d, hasUnit, info, err := identify(root, home, command)
	if err != nil {
		return err
	}
	systemctl := func(args ...string) (string, error) {
		return d.run("systemctl", append([]string{"--user"}, args...), os.Environ())
	}
	file := updatesUnitFile(home)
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
	// Le callback s'exécute pendant que le verrou est encore tenu : il peut
	// revalider puis supprimer les données sans course ; une erreur ici
	// annule l'annonce mais ne défait pas la désinstallation.
	if after == nil {
		fmt.Println("YouPlayer désinstallé. Dossier, configuration et volumes conservés.")
	} else if err = after(); err != nil {
		return err
	}
	return nil
}

// purge désinstalle complètement l'installation ciblée puis supprime ses
// données : volumes du projet, .env, médias, playlists et état local. La
// confirmation SUPPRIMER est demandée après l'identification, avant toute
// mutation ; un refus, EOF ou une incohérence n'effacent rien.
func purge(root, home string, input io.Reader, command runner) error {
	resolved, err := filepath.EvalSymlinks(root)
	if err != nil || resolved != root || resolved == string(filepath.Separator) {
		return errors.New("Purge refusée : le dossier d'installation est un lien symbolique ou un chemin invalide ; aucune ressource modifiée.")
	}
	if present, err := exists(filepath.Join(root, ".git")); err != nil {
		return err
	} else if present {
		return errors.New("Purge refusée : ce dossier est un clone de développement, pas une archive de release installée.")
	}
	anchor, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	defer anchor.Close()
	selected, err := anchor.Stat(".")
	if err != nil {
		return err
	}
	if err = validatePurgePaths(anchor); err != nil {
		return err
	}
	d, _, _, err := identify(root, home, command)
	if err != nil {
		return err
	}
	// Archive identifiée : clé publique et manifeste signé cohérents.
	key, err := loadKey(root)
	if err != nil {
		return fmt.Errorf("Purge refusée : archive de release non identifiée (utiliser youplayer-install.tar.gz, pas un clone Git) : %w", err)
	}
	var e envelope
	if err = readJSON(filepath.Join(root, "youplayer-release.json"), 64*1024, &e); err != nil {
		return fmt.Errorf("Purge refusée : manifeste de release absent ou illisible : %w", err)
	}
	if _, err = verifyManifest(e, key); err != nil {
		return fmt.Errorf("Purge refusée : manifeste de release non signé par la clé incluse : %w", err)
	}
	volumes := []string{project + "_youplayer_data", project + "_redis_data", project + "_frontend_certs"}
	fmt.Printf("Purge complète de l'installation :\n  dossier : %s\n  projet : %s\n  volumes : %s\n  données : .env, src/playlists, src/local_song, .updates\nTaper exactement SUPPRIMER pour confirmer : ", root, project, strings.Join(volumes, ", "))
	line, err := readLine(input, 64)
	if err != nil {
		return err
	}
	if line != "SUPPRIMER" {
		return errors.New("Confirmation absente ou différente de SUPPRIMER : aucune ressource modifiée.")
	}
	checkTarget := func() error {
		currentRoot, err := os.Lstat(root)
		if err != nil || !os.SameFile(selected, currentRoot) {
			return errors.New("Dossier d’installation modifié pendant la purge ; données conservées.")
		}
		if err := validatePurgePaths(anchor); err != nil {
			return err
		}
		var current configuration
		if err := readJSON(filepath.Join(root, ".updates/host/config.json"), 4096, &current); err != nil || current != d.config {
			return errors.New("Configuration hôte modifiée pendant la purge ; données conservées.")
		}
		return nil
	}
	if err = checkTarget(); err != nil {
		return err
	}
	// Désinstallation ordinaire d'abord : les données ne partent qu'après son
	// succès, pendant que le verrou est encore tenu.
	if err = maintain(root, home, true, command, func() error {
		// Revalidation au moment de la suppression : mêmes contrôles que
		// l'identification, sur des chemins qui peuvent avoir changé.
		if err := checkTarget(); err != nil {
			return err
		}
		out, err := d.engine("volume", "ls", "--format", "{{.Name}}")
		if err != nil {
			return err
		}
		var present []string
		for _, name := range strings.Fields(out) {
			for _, wanted := range volumes {
				if name == wanted {
					present = append(present, name)
					break
				}
			}
		}
		if len(present) != 0 {
			// Noms exacts seulement, jamais --force ni prune : les volumes des
			// autres projets sont ignorés, le moteur refuse un volume encore utilisé.
			if _, err = d.engine(append([]string{"volume", "rm"}, present...)...); err != nil {
				// Les fichiers de données et la configuration restent en place
				// pour retenter la purge après correction.
				return err
			}
		}
		return purgeDataFiles(anchor)
	}); err != nil {
		return err
	}
	fmt.Println("YouPlayer purgé : données supprimées, scripts et fichiers d'installation conservés.")
	return nil
}

// validatePurgePaths vérifie, avant suppression, que les cibles sont bien les
// chemins attendus : dossiers réels (ou absents) pour src/playlists,
// src/local_song, .updates et .updates/host, fichier régulier pour .env.
func validatePurgePaths(root *os.Root) error {
	for _, name := range []string{".updates", ".updates/host", "src", "src/playlists", "src/local_song"} {
		info, err := root.Lstat(name)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return err
		}
		if !info.IsDir() {
			return fmt.Errorf("Chemin inattendu %s : purge annulée.", name)
		}
	}
	info, err := root.Lstat(".env")
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err == nil && !info.Mode().IsRegular() {
		return errors.New(".env n'est pas un fichier ordinaire : purge annulée.")
	}
	return nil
}

// purgeDataFiles supprime uniquement .env, les contenus de src/playlists et
// de src/local_song, puis l'état .updates en dernier : un échec précédent
// laisse la configuration en place pour reprendre. La suppression est ancrée
// (os.Root) : aucun remplacement de lien symbolique ne peut faire sortir la
// suppression de l'arborescence d'installation.
func purgeDataFiles(anchor *os.Root) error {
	src, err := openPurgeDirectory(anchor, "src")
	if err == nil {
		defer src.Close()
		for _, name := range []string{"playlists", "local_song"} {
			if err := purgeDirectoryContents(src, name); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := anchor.Remove(".env"); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	// L'état part en dernier : un échec précédent laisse la configuration
	// en place pour reprendre.
	return purgeTree(anchor, ".updates")
}

func openPurgeDirectory(root *os.Root, name string) (*os.Root, error) {
	info, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("Chemin inattendu %s : purge interrompue.", name)
	}
	dir, err := root.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	opened, err := dir.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		dir.Close()
		return nil, fmt.Errorf("Dossier %s modifié pendant la purge.", name)
	}
	return dir, nil
}

func purgeDirectoryContents(root *os.Root, name string) error {
	subtree, err := openPurgeDirectory(root, name)
	if err != nil {
		return err
	}
	defer subtree.Close()
	dir, err := subtree.Open(".")
	if err != nil {
		return err
	}
	entries, err := dir.ReadDir(-1)
	dir.Close()
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if err := purgeTree(subtree, entry.Name()); err != nil {
			return err
		}
	}
	return nil
}

func purgeTree(root *os.Root, name string) error {
	info, err := root.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.IsDir() {
		if err := purgeDirectoryContents(root, name); err != nil {
			return err
		}
	}
	return root.Remove(name)
}

// readLine lit une seule ligne bornée : exige un retour à la ligne (EOF avant
// le LF, ou ligne trop longue, = refus sans ambiguïté).
func readLine(input io.Reader, limit int) (string, error) {
	reader := bufio.NewReaderSize(input, limit+1)
	line, err := reader.ReadSlice('\n')
	if errors.Is(err, bufio.ErrBufferFull) || len(line) > limit+1 {
		return "", errors.New("Confirmation trop longue : aucune ressource modifiée.")
	}
	if err != nil {
		return "", errors.New("Confirmation incomplète (fin de flux avant le retour à la ligne) : aucune ressource modifiée.")
	}
	return strings.TrimSuffix(string(line[:len(line)-1]), "\r"), nil
}

// verifyReinstall contrôle une réinstallation dans un dossier déjà configuré :
// restauration résolue, état signé par la même clé, .env privé conservé,
// service désinstallé (unité absente et non chargée). Le manifeste installé
// signé fait foi : ses images sont réutilisées même si l'archive diffère.
func verifyReinstall(root string, key ed25519.PublicKey, unitFile string, d *deployment) (manifest, error) {
	for _, name := range []string{"transaction.json", "config-backup"} {
		present, err := exists(filepath.Join(root, ".updates/host", name))
		if err != nil {
			return manifest{}, err
		}
		if present {
			return manifest{}, fmt.Errorf("Réinstallation refusée : une restauration %s est en attente dans .updates/host ; la terminer d'abord.", name)
		}
	}
	var state installedState
	if err := readJSON(filepath.Join(root, ".updates/host/release-state.json"), 128*1024, &state); err != nil {
		return manifest{}, fmt.Errorf("Réinstallation refusée : état signé de l'installation absente ou illisible dans .updates/host : %w", err)
	}
	installed, err := verifyManifest(state.Envelope, key)
	if err != nil {
		return manifest{}, fmt.Errorf("Réinstallation refusée : l'état signé ne correspond pas à la clé de cette archive : %w", err)
	}
	if _, err = composeEnvironment(root, os.Environ()); err != nil {
		return manifest{}, fmt.Errorf("Réinstallation refusée : .env privé invalide : %w", err)
	}
	present, err := projectContainers(d)
	if err != nil {
		return manifest{}, err
	}
	if present {
		return manifest{}, errors.New("Réinstallation refusée : des conteneurs YouPlayer existent déjà ; utiliser ./youplayer stop ou uninstall.")
	}
	if output, err := d.run("systemctl", []string{"--user", "show", "--property=LoadState", updatesUnit}, os.Environ()); err != nil {
		return manifest{}, err
	} else if strings.TrimSpace(output) != "LoadState=not-found" {
		return manifest{}, errors.New("Réinstallation refusée : le service est encore installé dans systemd ; utiliser ./youplayer stop ou uninstall.")
	}
	present, err = exists(unitFile)
	if err != nil {
		return manifest{}, err
	}
	if present {
		return manifest{}, fmt.Errorf("Réinstallation refusée : %s existe déjà ; l'installation est encore en place (./youplayer stop ou uninstall).", unitFile)
	}
	// Le volume des données doit être conservé : sans lui, la réinstallation
	// repartirait silencieusement sans comptes ni médias.
	present, err = d.volumeExists(project + "_youplayer_data")
	if err != nil {
		return manifest{}, err
	}
	if !present {
		return manifest{}, errors.New("Réinstallation refusée : le volume " + project + "_youplayer_data est absent ; utiliser ./youplayer uninstall --purge puis réinstaller.")
	}
	return installed, nil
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
	// Les dépôts amovibles dépendent du mode : preview ne retire jamais les
	// références GHCR de la release officielle.
	wanted := map[string]bool{}
	for _, repo := range releaseImageRepos() {
		wanted[repo] = true
	}
	seen := map[string]bool{}
	for _, line := range strings.Split(out, "\n") {
		parts := strings.Fields(line)
		if len(parts) != 3 {
			continue
		}
		repo, tag, digest := parts[0], parts[1], parts[2]
		if !wanted[repo] {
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
