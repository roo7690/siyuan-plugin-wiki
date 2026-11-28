# Wiki pour SiYuan

Plugin SiYuan qui transforme vos notes en wiki : il permet de créer et parcourir des versions nommées d’un document, tout en séparant ses attributs partagés de ceux propres à chaque version.

Le plugin enregistre l'identité de version (groupe, nom, active) dans les attributs natifs des documents SiYuan. Les métadonnées des versions sont stockées dans une base d'attributs SiYuan (attribute view) : une ligne de groupe porte les valeurs partagées, et chaque version ne remplit que les colonnes qu'elle redéfinit.

## Fonctionnement

* Une page n’est jamais versionnée automatiquement. Au premier versionnage (menu **Versions** de l’explorateur ou bouton du plugin), on nomme la version actuelle et la version à créer.
* Supprimer une page versionnée (menu de l’explorateur ou de l’éditeur) demande quelles versions supprimer ; les autres restent groupées.
* Les pages qui affichent une base de données ne sont jamais montrées dans l’explorateur de fichiers ni versionnables ; on les ouvre depuis l’explorateur de bases de données.
* Le bouton **Version**, dans la barre supérieure, ouvre la liste des versions du document et permet d’en ouvrir une sans fermer les autres onglets.
* Créer une version demande un nom à l’utilisateur et crée un document SiYuan distinct à partir du document actif. Son contenu et ses attributs propres à la version sont copiés ; les attributs partagés restent communs à toute la famille.
* Chaque version peut avoir son propre nom et une famille possède une seule version active à la fois. L’explorateur n’affiche que la version actuellement éditée ; les autres versions peuvent néanmoins rester ouvertes en même temps. Une petite icône en indice signale les documents versionnés, et leur survol indique les noms des autres versions de la famille.
* **Attributs des versions**, dans le menu **Version**, ouvre l’éditeur du plugin pour modifier le nom de la version, les valeurs partagées (ligne du groupe) et les valeurs propres au document actif (ligne de version, surcharge uniquement). Les colonnes (propriétés) sont définies dans une base d'attributs SiYuan ; le groupe peut utiliser la base par défaut du plugin (pré-configurée avec une colonne `Status`) ou une base existante choisie par son avID. Ouvrir une base n'émet pas de page : elle affiche la vue table dans un onglet.
* Sur une ligne de l'explorateur de fichiers, cliquer sur l'icône de version ouvre le menu des versions (changer de version, en créer une nouvelle, éditer les attributs).
* Les bases de données utilisées par les groupes sont répertoriées dans l'explorateur de bases de données, affiché en dessous de l'explorateur de fichiers.

Les versions sont des documents SiYuan distincts, regroupés par une identité stable de famille. Le plugin ne supprime pas l’historique natif de SiYuan et la création d’une version ne remplace pas le document source. Le filtrage et l’indicateur de l’explorateur sont appliqués par le plugin à l’interface SiYuan.

## Pages PDF (LaTeX)

* **Nouvelle page PDF (LaTeX)**, dans le menu d’un carnet ou d’une page de l’explorateur, crée une page qui est un seul élément : un éditeur LaTeX à gauche et le PDF compilé à droite. Elle se versionne comme toute page.
* Recompilation automatique après une pause de frappe (ou **Compiler**, Ctrl/Cmd+Entrée). Les erreurs sont listées avec leur ligne ; un clic y mène.
* **Bibliographie** : un formulaire (ou un collage BibTeX) génère `references.bib`. Utiliser `\bibliography{references}` ou `\addbibresource{references.bib}`.
* **Image** : choisie parmi les assets SiYuan, ou envoyée dans les assets ; insérée en `\includegraphics{assets/…}`.
* **Overleaf** (sans abonnement) : *Ouvrir dans Overleaf* crée un nouveau projet Overleaf complet (images et bibliographie comprises) ; *Télécharger le projet* produit le même zip ; *Importer un projet Overleaf* reprend un zip « Download source » (fichiers `\input` intégrés, images ajoutées aux assets, `.bib` fusionnés).
* La compilation passe par un service TeX Live joint par le noyau SiYuan : voir [Installer le service LaTeX](#installer-le-service-latex-docker).

## Installer le service LaTeX (Docker)

Les pages PDF ont besoin d’un service de compilation TeX Live. Il est livré **avec le plugin** sous la forme d’un seul fichier `docker-compose` autonome, `wiki-latex.yml` : il contient la recette de l’image (TeX Live + serveur) et la construit sur place. Aucun dépôt ni registre d’images n’est nécessaire.

C’est le **noyau SiYuan** qui appelle le service (`/api/network/forwardProxy`), pas le navigateur : il suffit que SiYuan le joigne, sans l’exposer sur Internet.

**Récupérer le fichier** : dans SiYuan, **Paramètres → Place de marché → Plugins → Wiki → ⚙ → Installer le service LaTeX → Télécharger le docker-compose**. Il est aussi présent dans le dossier du plugin : `<espace de travail>/data/plugins/siyuan-plugin-wiki/wiki-latex.yml`. Copiez-le sur la machine qui fait tourner Docker.

### Cas 1 : SiYuan tourne dans Docker (recommandé)

Le service rejoint le réseau Docker de SiYuan, sans publier de port.

1. Trouver le réseau du conteneur SiYuan :
   ```sh
   docker ps --format '{{.Names}}' | grep -i siyuan
   docker inspect <conteneur-siyuan> --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}'
   ```
2. Générer un jeton et lancer le service, dans le dossier où se trouve `wiki-latex.yml` :
   ```sh
   export LATEX_TOKEN=$(openssl rand -hex 24)
   echo "$LATEX_TOKEN"   # à recopier dans les réglages du plugin
   SIYUAN_NETWORK=<réseau> docker compose -f wiki-latex.yml up -d --build
   ```
   La première construction télécharge TeX Live complet (environ 5 Go). Pour une image plus légère, mais avec moins de paquets : ajouter `TEXLIVE_TAG=latest-medium` devant la commande. Pour ne pas retaper les variables, on peut les mettre dans un fichier `.env` à côté de `wiki-latex.yml`.
3. Vérifier que SiYuan le voit :
   ```sh
   docker compose -f wiki-latex.yml ps                                  # état « healthy »
   docker exec <conteneur-siyuan> wget -qO- http://latex:8080/health    # {"ok":true}
   ```
4. Dans les réglages du plugin :
   * URL du service LaTeX : `http://latex:8080`
   * Jeton du service : la valeur de `LATEX_TOKEN`
   * **Tester** doit répondre « Le service LaTeX fonctionne ».

Avec Coolify, Portainer ou un autre orchestrateur, vérifier que le nom du réseau reste stable entre deux déploiements de SiYuan ; sinon, relancer l’étape 2 avec le nouveau nom. Le fichier peut aussi être collé tel quel comme « Docker Compose » dans ces outils (variables `LATEX_TOKEN` et `SIYUAN_NETWORK` à définir).

### Cas 2 : SiYuan installé sur la machine (application de bureau)

Dans `wiki-latex.yml`, supprimer les deux sections `networks` et décommenter les lignes `ports` (le service n’écoute alors que sur `127.0.0.1:8090`), puis :

```sh
export LATEX_TOKEN=$(openssl rand -hex 24); echo "$LATEX_TOKEN"
docker compose -f wiki-latex.yml up -d --build
```

Dans les réglages du plugin : URL `http://127.0.0.1:8090` et le jeton affiché.

### Réglages du service

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `LATEX_TOKEN` | (obligatoire) | Jeton partagé avec le plugin |
| `LATEX_TIMEOUT_MS` | `60000` | Durée maximale d’une compilation |
| `LATEX_CONCURRENCY` | `2` | Compilations simultanées (au-delà : « occupé ») |
| `TEXLIVE_TAG` | `latest` | Image TeX Live (`latest`, `latest-medium`, `latest-small`…) |

Le service compile sans `\write18` (aucune commande système), n’écrit que dans le dossier du projet, limite taille, durée et parallélisme, et tourne en utilisateur non-root dans un conteneur en lecture seule.

### Dépannage

| Message dans SiYuan | Cause probable |
| --- | --- |
| Configurez le service LaTeX… | URL vide dans les réglages du plugin |
| Le service LaTeX a refusé le jeton | Jeton différent de `LATEX_TOKEN` |
| `forward request failed` | Service injoignable depuis SiYuan : réseau Docker, nom `latex` ou port |
| `ip address … is prohibited` | SiYuan lancé en mode sans échec, ou adresse link-local |
| Le service LaTeX est occupé | Plus de `LATEX_CONCURRENCY` compilations en cours ; nouvel essai automatique |
| Compilation timed out | Document trop long : augmenter `LATEX_TIMEOUT_MS` |
| `File 'xxx.sty' not found` | Paquet absent de l’image : utiliser `TEXLIVE_TAG=latest` |

Mise à jour du service : après une mise à jour du plugin, retélécharger `wiki-latex.yml` et relancer `docker compose -f wiki-latex.yml up -d --build`.

## Développement

Prérequis : Node.js 24+ et pnpm.

```sh
pnpm install
pnpm dev
pnpm test
pnpm build
```

Le build de production génère le plugin dans `dist/` et `package.zip`.

## Dépôt GitHub et place de marché

Les sources sont publiées dans le dépôt public `roo7690/siyuan-plugin-wiki` par la CLI GitHub (`gh auth login` une fois), depuis un clone temporaire : aucun dépôt Git n’est créé dans ce dossier.

```sh
make update-repo MSG="…"         # met à jour le dépôt GitHub avec les sources actuelles, sans release
make release                     # mise à jour du dépôt + release v<version> avec package.zip
make propose BAZAAR_CONFIRM=1    # PR vers siyuan-note/bazaar (attestations : scripts/bazaar-pr.md)
```

## Déploiement dans un conteneur SiYuan

Depuis la racine du dépôt, pousser le build dans le répertoire des plugins du conteneur :

```sh
docker context create siyuan-prod --docker "host=ssh://<utilisateur>@<serveur>"
make push SIYUAN_CONTAINER=<nom-ou-id> DOCKER_CONTEXT=siyuan-prod
```

Le contexte SSH se crée une seule fois; la cible construit localement le plugin puis le copie via le contexte Docker distant. Omettre `DOCKER_CONTEXT` utilise le contexte Docker courant. L’espace de travail SiYuan est supposé être `/siyuan/workspace`; pour un autre chemin, préciser `SIYUAN_WORKSPACE=/chemin/workspace`.
