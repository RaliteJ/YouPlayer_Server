//go:build !youplayer_release_preview

package main

import (
	"encoding/json"
	"strings"
)

// Mode de release officiel : valeurs et références de production strictes.
// Le build par défaut (sans tag) conserve exactement le comportement historique.

const (
	// project est le nom de projet Compose et d'audit de la release officielle.
	project = "youplayer-server"
	// updatesUnit est l'unité systemd utilisateur du service de mise à jour.
	updatesUnit = "youplayer-updates.service"
	// previewRelease reste false : le canal GitHub officiel reste actif.
	previewRelease = false
)

// imageRefValide vérifie une référence d'image du manifeste : uniquement le
// registre officiel, immuable par digest.
func imageRefValide(service, reference string) bool {
	prefix := "ghcr.io/ralitej/youplayer-server-" + service + "@sha256:"
	if !strings.HasPrefix(reference, prefix) {
		return false
	}
	return digestPattern.MatchString(strings.TrimPrefix(reference, prefix))
}

// releaseImageRepos liste les dépôts d'images que le cycle de vie peut
// supprimer — uniquement les dépôts officiels.
func releaseImageRepos() []string {
	return []string{"ghcr.io/ralitej/youplayer-server-backend", "ghcr.io/ralitej/youplayer-server-frontend"}
}

// pullImage télécharge chaque référence depuis le registre et vérifie la
// plateforme — comportement de production inchangé.
func (d *deployment) pullImage(reference string) error {
	if _, err := d.engine("pull", reference); err != nil {
		return err
	}
	v, err := d.engine("image", "inspect", reference)
	if err != nil {
		return err
	}
	var values []struct{ Os, Architecture string }
	if json.Unmarshal([]byte(v), &values) != nil || len(values) != 1 || values[0].Os+"/"+values[0].Architecture != d.config.Platform {
		return failure("platform-mismatch")
	}
	return nil
}

// latestOfficiel reste le canal GitHub officiel : aucun accès en preview.
// validateReleasePlatforms applique les règles du manifeste officiel :
// exactement les deux plateformes supportées, références ghcr immuables.
func validateReleasePlatforms(m manifest) error {
	if len(m.Platforms) != 2 {
		return failure("invalid-release")
	}
	for _, platform := range []string{"linux/amd64", "linux/arm64"} {
		refs := m.Platforms[platform]
		if len(refs) != 2 {
			return failure("invalid-release")
		}
		for _, service := range services {
			if !imageRefValide(service, refs[service]) {
				return failure("invalid-release")
			}
		}
	}
	return nil
}
