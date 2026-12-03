//go:build youplayer_release_preview

package main

import (
	"encoding/json"
	"fmt"
	"runtime"
	"strings"
)

// Mode de release locale de test (binaire construit avec
// -tags youplayer_release_preview uniquement) : projet et unité dédiés,
// références d'images locales immuables, aucun accès au canal officiel ni
// à GHCR. La production (sans ce tag) ne connaît que les valeurs strictes
// de release_mode.go.

const (
	// project est dédié au test : jamais le projet de la release officielle.
	project = "youplayer-preview"
	// updatesUnit est l'unité systemd de la release de test.
	updatesUnit = "youplayer-preview-updates.service"
	// previewRelease bascule le canal de mise à jour hors ligne.
	previewRelease = true
)

// imageRefValide vérifie une référence d'image du manifeste de test :
// registre local dédié, balise égale à l'identifiant natif de l'image.
func imageRefValide(service, reference string) bool {
	prefix := "localhost/youplayer-preview-" + service + ":"
	if !strings.HasPrefix(reference, prefix) {
		return false
	}
	return digestPattern.MatchString(strings.TrimPrefix(reference, prefix))
}

// releaseImageRepos liste les dépôts que le cycle de vie peut supprimer :
// uniquement les images de test locales, jamais les références GHCR de la
// release officielle.
func releaseImageRepos() []string {
	return []string{"localhost/youplayer-preview-backend", "localhost/youplayer-preview-frontend"}
}

// pullImage ne télécharge rien : les images de test sont déjà chargées par
// l'utilisateur depuis youplayer-images.tar. L'inspect vérifie la plateforme
// et que l'identifiant correspond exactement au tag immuable du manifeste.
func (d *deployment) pullImage(reference string) error {
	v, err := d.engine("image", "inspect", reference)
	if err != nil {
		return fmt.Errorf("Images de test non chargées : extraire youplayer-images.tar puis importer avec le moteur avant d'installer (%s).", code(failure("image-missing")))
	}
	var values []struct {
		Id           string
		Os           string
		Architecture string
	}
	if json.Unmarshal([]byte(v), &values) != nil || len(values) != 1 {
		return failure("platform-mismatch")
	}
	if values[0].Os+"/"+values[0].Architecture != d.config.Platform {
		return failure("platform-mismatch")
	}
	id := strings.TrimPrefix(values[0].Id, "sha256:")
	slash := strings.LastIndex(reference, ":")
	if slash < 0 || id != reference[slash+1:] {
		return failure("platform-mismatch")
	}
	return nil
}

// validateReleasePlatforms applique les règles du manifeste de test :
// uniquement la plateforme native du binaire, références locales immuables.
func validateReleasePlatforms(m manifest) error {
	native := "linux/" + runtime.GOARCH
	if len(m.Platforms) != 1 {
		return failure("invalid-release")
	}
	refs, ok := m.Platforms[native]
	if !ok {
		return failure("incompatible-release")
	}
	if len(refs) != 2 {
		return failure("invalid-release")
	}
	for _, service := range services {
		if !imageRefValide(service, refs[service]) {
			return failure("invalid-release")
		}
	}
	return nil
}
