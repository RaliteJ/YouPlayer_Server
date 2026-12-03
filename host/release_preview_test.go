//go:build youplayer_release_preview

package main

import (
	"runtime"
	"strings"
	"testing"
)

// Régressions du mode preview : le manifeste GHCR de la release officielle
// est refusé, les références locales immuables sont acceptées, et le pull ne
// questionne jamais le registre — seulement l'inspect local.
func TestPreviewManifestRefusesGHCR(t *testing.T) {
	pub, priv := keys(t)
	refs := images{}
	for _, s := range services {
		refs[s] = "ghcr.io/ralitej/youplayer-server-" + s + "@sha256:" + strings.Repeat("a", 64)
	}
	m := manifest{3, 1, 1, true, "v0.0.0", strings.Repeat("b", 40), 1, map[string]images{"linux/" + runtime.GOARCH: refs}}
	if _, err := verifyManifest(signed(t, m, priv), pub); code(err) != "invalid-release" {
		t.Fatalf("manifeste GHCR accepté en mode preview : %v", err)
	}
}

func TestPreviewManifestAcceptsNativeLocalRef(t *testing.T) {
	pub, priv := keys(t)
	refs := images{}
	for _, s := range services {
		refs[s] = "localhost/youplayer-preview-" + s + ":" + strings.Repeat("a", 64)
	}
	m := manifest{3, 1, 1, true, "v0.0.0", strings.Repeat("b", 40), 1, map[string]images{"linux/" + runtime.GOARCH: refs}}
	if _, err := verifyManifest(signed(t, m, priv), pub); err != nil {
		t.Fatalf("manifeste de test local refusé : %v", err)
	}
}

func TestPreviewPullInspectsAndComparesIDWithoutRegistry(t *testing.T) {
	imageID := strings.Repeat("c", 64)
	var engineCalls [][]string
	run := func(_ string, args, _ []string) (string, error) {
		engineCalls = append(engineCalls, args)
		if args[0] == "image" && args[1] == "inspect" {
			if len(args) > 3 {
				t.Fatalf("inspect d'une autre plateforme tenté : %v", args)
			}
			return `[{"Id":"sha256:` + imageID + `","Os":"linux","Architecture":"` + runtime.GOARCH + `"}]`, nil
		}
		t.Fatalf("aucun accès registre attendu, appel : %v", args)
		return "", nil
	}
	d := &deployment{root: "/tmp/x", config: configuration{"docker", project, "linux/" + runtime.GOARCH}, run: run}
	if err := d.pullImage("localhost/youplayer-preview-backend:" + imageID); err != nil {
		t.Fatalf("image locale chargée refusée : %v", err)
	}
	if err := d.pullImage("localhost/youplayer-preview-backend:" + strings.Repeat("d", 64)); code(err) != "platform-mismatch" {
		t.Fatalf("identifiant divergent accepté : %v", err)
	}
	for _, args := range engineCalls {
		if args[0] == "pull" {
			t.Fatalf("pull réseau en mode preview : %v", args)
		}
	}
}

func TestPreviewLifecycleNeverRemovesGHCR(t *testing.T) {
	for _, repo := range releaseImageRepos() {
		if strings.Contains(repo, "ghcr.io") {
			t.Fatalf("le mode preview listerait un dépôt GHCR : %s", repo)
		}
	}
}

func TestPreviewConstants(t *testing.T) {
	if project != "youplayer-preview" || updatesUnit != "youplayer-preview-updates.service" {
		t.Fatalf("constantes preview incorrectes : %s %s", project, updatesUnit)
	}
}
