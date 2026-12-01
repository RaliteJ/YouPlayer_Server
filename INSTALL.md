# Installer une version de YouPlayer

La distribution utilise des images préconstruites pour Linux AMD64 et ARM64
(Raspberry Pi avec un système 64 bits). Les paquets npm sont déjà installés.
Cette procédure concerne une **première installation**, dans un dossier permanent.

## Prérequis

- Linux AMD64 ou ARM64 avec systemd et Bash. Node.js, npm et Go ne sont pas requis
  sur l’hôte : l’archive contient les exécutables autonomes des deux architectures.
- Les certificats racines du système (`ca-certificates`) pour vérifier HTTPS.
- Soit Podman rootless et `podman-compose`, soit Docker Engine système et le plugin
  `docker compose`, accessibles au compte utilisateur. Docker rootless n’est pas
  pris en charge par cet installateur ; utiliser Podman pour une installation rootless.
- Un accès à GitHub et aux images publiques GHCR pour l’installation et les mises à jour.
- Assez d’espace pour conserver l’ancienne et la nouvelle paire d’images.

Installer avec un compte utilisateur, sans lancer `youplayer` avec sudo. Pour que
le service utilisateur reste actif après déconnexion et redémarrage, activer une
fois sa persistance (cette commande demande les droits administrateur de l’hôte) :

```bash
sudo loginctl enable-linger "$USER"
```

Le compte du service doit conserver son accès au moteur de conteneurs. L’accès au
Docker système donne des droits élevés sur l’hôte ; réserver ce compte à l’exploitation.

## Télécharger et démarrer

Depuis les releases officielles de `RaliteJ/YouPlayer_Server`, télécharger
`youplayer-install.tar.gz` et `SHA256SUMS` d’une même version. Vérifier puis extraire
l’archive dans un dossier vide et permanent :

```bash
sha256sum -c SHA256SUMS
mkdir youplayer
tar -xzf youplayer-install.tar.gz -C youplayer
cd youplayer
./youplayer podman
# Ou, avec Docker Engine système : ./youplayer docker
```

Pour contrôler les dépendances et la disponibilité du moteur **sans installer**,
utiliser `./youplayer check podman` (ou `./youplayer check docker`). L’installation
effectue aussi ce contrôle avant la saisie des identifiants : présence de
`systemctl`, `loginctl`, du moteur choisi et, pour Podman, de `podman-compose`,
compatibilité de l’architecture, accès au moteur, disponibilité de Compose,
session systemd utilisateur et persistance (`linger`). Un outil manquant est
signalé avant tout téléchargement ou démarrage.

L’archive provient de la release officielle par HTTPS. Le checksum détecte une
corruption du téléchargement ; il ne remplace pas la confiance dans cette source.
La clé publique incluse vérifie ensuite le manifeste et les versions suivantes.

L’installateur demande le pseudo et le mot de passe admin, génère les secrets
privés dans `.env`, vérifie la signature, télécharge les images par leur empreinte,
démarre les services et attend leurs sondes de santé. Il installe le service
utilisateur `youplayer-updates.service` et l’active au démarrage. Un `.env` existant
est conservé ; ses permissions doivent être `600`. Une stack, des volumes ou un
service déjà présents sont refusés pour éviter une nouvelle installation sur des données existantes.

Ouvrir **https://ADRESSE_DU_SERVEUR:8443**, se connecter avec le compte admin puis
créer un compte **user** pour la musique. Le certificat initial est autosigné ;
configurer un certificat adapté avant un usage public.

La version et les mises à jour sont dans **Admin → Intégrations → Version du serveur**.
La configuration de la release se modifie dans **Admin → Intégrations → Configuration locale**.
Les valeurs existantes restent masquées : saisir uniquement celles à remplacer, puis
cliquer sur **Enregistrer et appliquer**. Le service hôte conserve `.env` privé,
recrée le backend et vérifie sa santé. En cas d'échec, il rétablit l'ancien fichier
et redémarre avec les anciens réglages. `COMPOSE_PROJECT_NAME` est l'identité fixe
de l'installation. Le pseudo et le mot de passe du premier admin ne changent pas
un compte existant ; utiliser l'onglet **Comptes** pour cela. Changer
`YOUPLAYER_SESSION_SECRET` déconnecte les utilisateurs.
Le service ne consulte pas GitHub au démarrage et n’installe rien spontanément.

## Exploitation

```bash
systemctl --user status youplayer-updates.service
systemctl --user restart youplayer-updates.service
```

### Arrêter ou désinstaller

Depuis le dossier de l’installation de release, avec le même compte que lors de
l’installation et sans `sudo` :

```bash
./youplayer stop        # arrêt complet, également après redémarrage de l’hôte
./youplayer uninstall   # désinstallation locale sans effacer les données
```

`stop` désactive le service systemd utilisateur, attend son arrêt puis arrête
tous les conteneurs de la release, Redis compris. Les conteneurs et leurs images
restent disponibles. Pour reprendre après `stop`, lancer
`systemctl --user enable --now youplayer-updates.service`.

`uninstall` retire aussi l’unité systemd, les conteneurs, leurs réseaux privés
et les références locales des images YouPlayer (backend et frontend, y compris
les anciennes versions encore répertoriées). Les images partagées comme Redis
ne sont pas supprimées. Le dossier, `.env`, l’état local, les médias et les volumes
(comptes, sessions, certificats) sont conservés. Une première installation ne
réutilise pas automatiquement ces volumes : ne les effacez pas pour contourner
ce contrôle.

Ces commandes utilisent le moteur enregistré par la release et ne lisent pas
`.env`. Elles refusent un autre dossier ou un projet lancé depuis le Compose
de développement. Une installation incomplète sans configuration hôte ou un
ancien pod Podman nécessitent une intervention manuelle ciblée. Les commandes
nécessitent un exécutable de release qui les inclut ; un ancien binaire ne les
reconnaît pas.

### Dépannage

Conserver `.env`, `.updates/host/`, `keys/`, `src/playlists/`, `src/local_song/`, les
scripts de l’installation et les volumes des comptes, sessions et certificats.
Les installations dans `/tmp`, `/var/tmp` et `/run` sont refusées : le service doit
retrouver son exécutable après un redémarrage. Ne pas déplacer le dossier sans
adapter le service systemd. Le backend ne monte
que les demandes et les statuts du service ; il n’a accès ni au socket Docker/Podman,
ni à la configuration privée de l’updater.

Si l’installation échoue après le démarrage, elle conserve les données. Ne pas
supprimer les volumes pour la relancer. Examiner l’état et le diagnostic local
`.updates/host/last-command.log` ; voir [UPDATES.md](UPDATES.md). Ces journaux sont privés.

Pour afficher les étapes du script d'installation sans afficher les identifiants,
lancez `YOUPLAYER_INSTALL_DEBUG=1 ./youplayer podman` (ou remplacez `podman`
par `docker`).

Un dossier neuf sur le même compte ne constitue pas une machine vierge : les
conteneurs, volumes et le service systemd sont communs à ce compte. Le refus
d’installation précise si un fichier d’état ou une unité existe déjà. Examiner
ces ressources avant de reprendre ; ne pas effacer les volumes pour contourner
le refus. Le journal peut être absent si aucune commande externe n’a échoué.

Une ancienne installation avec un service Node conserve ce service. Installer une
nouvelle archive par-dessus n’effectue pas de migration. Conserver son Node tant
que son unité systemd n’a pas été migrée et sa récupération vérifiée.

Avec Podman, les services sont lancés avec `--in-pod false` : le mode utilisateur
`keep-id` du backend est incompatible avec un pod partagé. Si une ancienne archive
échoue avec `--userns and --pod cannot be set together`, appliquer le correctif
aux scripts de l'installation puis recréer les conteneurs concernés hors du pod,
en conservant leurs volumes et leur configuration. Un Redis resté dans l'ancien
pod empêche également la création du backend hors pod.

Les installations existantes depuis Git/Compose nécessitent une migration explicite
conservant leurs montages et volumes. L’installateur ne les convertit pas automatiquement.
Le dépôt Git reste utilisable pour développer et construire manuellement les images ;
`youplayer` attend les fichiers d’une archive de release, notamment son manifeste signé.
