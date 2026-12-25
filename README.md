# 🎬 Mon Ciné

**Trouvez de bons films et séries, gardez ceux qui vous intéressent.**

Mon Ciné est un site web qui sert à **découvrir** des films et des séries à partir d'une période, d'une note minimale, de pays et de genres, puis à **mettre de côté** ceux que vous voulez voir dans une bibliothèque personnelle. Il n'y a rien à installer : tout se passe dans votre navigateur.

👉 **Site : https://scatondev.github.io/Cine_app_on_git/**

---

## Ce que fait l'application

### Découvrir
- **Films ou séries** : bascule en haut de page.
- **Note minimale** : n'afficher que ce qui est noté au-dessus d'un seuil (aucun seuil par défaut).
- **Pays et dates** : le bouton **🌍** affiche ou masque un bandeau unique qui réunit les drapeaux et la frise des dates. Il est masqué à chaque ouverture ; le bouton rappelle le pays et la période choisis.
- **Période** : une frise des semestres des 5 dernières années, année en cours comprise (par défaut : le semestre précédent et le semestre en cours). Cliquez sur un semestre ou une année ; **Maj (Shift) + clic**, ou un **appui long** sur écran tactile, étend la sélection jusqu'à la case ou l'année cliquée. Le champ **Année ou 1975-1985** filtre sur une année (`1979`) ou une plage (`1975-1985`), dès la saisie. Le bouton **∞ Sans limite** retire toute contrainte de date.
- **Pays d'origine** : une barre de drapeaux (France, Belgique, Royaume-Uni, Japon, Corée du Sud…). Les drapeaux se réordonnent par glisser-déposer.
- **Genres à exclure** : dans ⚙️ Paramètres, excluez ce que vous ne voulez jamais voir (horreur, animation…). Valable pour les films et les séries, et conservé d'une visite à l'autre.
- **Pays à bannir** : dans ⚙️ Paramètres, cherchez un pays dans la liste complète et cliquez dessus pour ne plus voir ses films ni ses séries. Un film est masqué quand tous ses pays de production sont bannis. Une coproduction avec un pays non banni reste visible. La recherche par titre et la bibliothèque ne sont pas concernées. Le choix est conservé d'une visite à l'autre.
- Résultats **classés par date de sortie, du plus récent au plus ancien**, ou **par note** avec le bouton **⭐ Trier par note** (un clic : meilleures notes d'abord ; deux : moins bonnes d'abord ; trois : retour à la date). Le tri vaut aussi pour la bibliothèque. Défilement infini, et un champ pour rechercher par titre.

À chaque ouverture, l'application repart sur **Films**, sans pays, sur le semestre précédent et le semestre en cours. La note minimale et le tri choisis la dernière fois sont conservés.

### Évaluer d'un coup d'œil
Chaque fiche affiche l'affiche, le titre original et traduit, la date de sortie, la note, le synopsis (traduit en français s'il manque), la distribution et un lien vers la **bande-annonce**.

Quand un film a peu de votes sur TMDB, l'application cherche un second avis : la note **IMDb** (si vous avez fourni une clé OMDb), puis les **récompenses et sélections en festival** (Wikidata). Si rien n'est assez fiable, elle l'indique plutôt que d'afficher une note trompeuse.

Un clic sur un **acteur** affiche ses autres films, triables par note ou par date.

### Garder
- Le bouton **+** d'une fiche l'ajoute à votre **bibliothèque** (onglet *Ma bibliothèque*), avec sa date d'ajout.
- Dans la bibliothèque, un menu trie vos films par **date de sortie**, **date d'ajout** ou **note**, dans les deux sens. Le choix est conservé d'une visite à l'autre.
- Dans les résultats de recherche, un badge vert **« Déjà retenu »** signale les films que vous avez déjà mis de côté.

---

## Premiers pas (2 minutes)

💡 Ces explications sont aussi dans l'application : cliquez sur le bouton **?** à droite de ⚙️.

### 1. Obtenir une clé TMDB (gratuite, obligatoire)
Les données viennent de [The Movie Database](https://www.themoviedb.org/). Il faut votre propre clé :
1. Créez un compte gratuit sur https://www.themoviedb.org/signup
2. Allez dans **Paramètres → API** (https://www.themoviedb.org/settings/api) et demandez une clé (usage personnel).
3. Copiez la valeur **« Clé d'API »** (une longue suite de 32 caractères).

### 2. (Facultatif) Obtenir une clé OMDb
Elle sert à ajouter la note IMDb des films peu votés. Demandez-la sur https://www.omdbapi.com/apikey.aspx (offre gratuite : 1 000 requêtes par jour, confirmation par e-mail). Sans elle, l'application fonctionne, avec un peu moins de précision sur les films confidentiels.

### 3. Ouvrir le site et saisir les clés
1. Ouvrez https://scatondev.github.io/Cine_app_on_git/
2. Au premier lancement, la fenêtre **⚙️ Paramètres** s'ouvre toute seule : collez votre clé TMDB (et la clé OMDb si vous en avez une), puis **Enregistrer**.
3. La page se recharge et les films s'affichent.

Vos clés sont **enregistrées uniquement dans votre navigateur** et masquées à l'écran (cochez *Afficher les clés* pour vérifier une saisie). Vous pouvez les changer à tout moment avec le bouton ⚙️. Elles ne sont envoyées qu'à TMDB et OMDb, jamais à un autre serveur.

### 4. Créer votre fichier de bibliothèque
Sous **Chrome** ou **Edge**, un bandeau propose de créer un fichier `cine-liste.json` :
- **🆕 Créer un fichier vide** : choisissez un dossier de votre ordinateur. C'est la bonne option pour un premier usage.
- **📁 Connecter un fichier existant** : si vous avez déjà un `cine-liste.json`.
- **Plus tard** : vous pourrez le faire depuis l'onglet *Ma bibliothèque*.

Vous pouvez aussi le faire à tout moment dans **⚙️ Paramètres → Fichier de la bibliothèque** (le navigateur n'autorise pas la saisie d'un chemin : on choisit le fichier dans la fenêtre qui s'ouvre).

Une fois le fichier lié, chaque film ajouté y est enregistré automatiquement, et un message vert confirme l'enregistrement. Si le fichier est inaccessible (autorisation expirée, fichier déplacé ou abîmé), le film est gardé dans le navigateur, un message rouge le signale avec un bouton **Reconnecter**, et il sera écrit dans le fichier dès la reconnexion.

Un voyant à droite des onglets indique en permanence l'état du fichier : 🟢 connecté, 🟠 autorisation à renouveler (un clic suffit), 🔴 non connecté ou inaccessible. Les onglets *Films* et *Ma bibliothèque* restent visibles en haut pendant le défilement.

---

## Vos données et leur sauvegarde

Il n'y a **pas de compte ni de serveur** : tout reste chez vous.

| Quoi | Où c'est stocké |
|---|---|
| Clés API, filtres, pays bannis, ordre des drapeaux | Dans le navigateur (`localStorage`) |
| Bibliothèque | Dans le navigateur, et dans votre fichier `cine-liste.json` s'il est connecté |

Boutons de l'onglet *Ma bibliothèque* :
- **📁 Connecter** : lier un `cine-liste.json` existant (ses films s'affichent).
- **🆕 Nouveau fichier** : créer un nouveau fichier à l'endroit choisi ; les films déjà présents dans le navigateur y sont versés, puis il devient le fichier connecté.

Sous Firefox et Safari, qui ne peuvent pas se lier à un fichier, ces deux boutons sont remplacés par **💾 Sauvegarder ma sélection** (téléchargement du fichier) et **⬆ Importer**.

⚠️ **Les données du navigateur sont propres à chaque appareil et chaque navigateur.** Pour retrouver votre bibliothèque ailleurs (ou si vous videz les données du navigateur), gardez votre fichier `cine-liste.json` et reconnectez-le ou importez-le.

**Navigateurs** : Chrome et Edge (ordinateur et Android) pour la liaison directe avec un fichier. Sous Firefox et Safari, tout fonctionne, mais la bibliothèque se sauvegarde par téléchargement et se recharge par import.

---

## Bon à savoir

- **Quotas** : TMDB n'a pas de plafond gênant en usage normal. OMDb est limité à 1 000 requêtes par jour sur l'offre gratuite ; un défilement très long sur des films confidentiels peut l'épuiser. L'application continue alors de fonctionner sans la note IMDb.
- **Rien ne s'affiche ?** Vérifiez la clé TMDB dans ⚙️ (une clé invalide donne une erreur 401).
- **Vie privée** : les affiches viennent de TMDB, les drapeaux de flagcdn, les bandes-annonces sont des liens YouTube. Aucune statistique ni cookie de suivi.

---

## Pour les développeurs

Application statique (HTML, CSS, JavaScript sans framework ni étape de compilation).

| Fichier | Rôle |
|---|---|
| `index.html` | Structure de la page |
| `app.js` | Logique : recherche TMDB, enrichissement des notes, bibliothèque |
| `config.js` | Lecture et enregistrement des clés (`localStorage`) |
| `style.css` | Styles |

**Tester en local** : `python -m http.server 8000`, puis http://localhost:8000/ (il faut un serveur : l'ouverture directe du fichier en `file://` est bloquée par le navigateur pour certaines fonctions). Un `cine-liste.json` placé à côté de `index.html` est lu au démarrage ; il est ignoré par git.

**Publier votre propre copie** : forkez ou clonez le dépôt, puis *Settings → Pages → Deploy from a branch → `main` / `(root)`*. Aucune clé n'est à configurer : chaque visiteur saisit la sienne.
