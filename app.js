const TMDB_BASE = "https://api.themoviedb.org/3";
const IMG_BASE = "https://image.tmdb.org/t/p/w342";
const BACKDROP_BASE = "https://image.tmdb.org/t/p/w300";
const OMDB_BASE = "https://www.omdbapi.com/";

// Seuils du score de qualité (voir enrichQuality) :
// - en dessous de LOW_VOTE_THRESHOLD votes TMDB, le film est jugé "confidentiel"
//   et on va chercher un signal ailleurs (OMDb, puis Wikidata en dernier recours).
const LOW_VOTE_THRESHOLD = 100;
const OMDB_RELIABLE_VOTES = 500;

// Les pays exclusifs sont configurés via la barre rapide de drapeaux

let currentPage = 1;
let isLoadingMore = false;
let hasMorePages = true;
let library = [];
let libraryHandle = null;
let dateBreakpoints = [];
let genreNameMap = {};
let activeQuickCountry = null;
const detailsCache = new Map();
const qualityCache = new Map();
const actorCreditsCache = new Map();

// ---------- petit stockage clé/valeur pour garder le handle de fichier entre sessions ----------
const DB_NAME = "cine-app";
const STORE = "kv";

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, val) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(val, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGet(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ---------- bibliothèque (fichier JSON dans /Ciné) ----------
// loadLibrary() (re)charge la bibliothèque. Appelée au démarrage, et à nouveau
// à chaque clic sur l'onglet "Ma bibliothèque" : ce clic est un vrai geste
// utilisateur, ce qui permet de redemander la permission d'accès au fichier
// (requestPermission) sans passer par le sélecteur de fichier si elle a expiré.
async function loadLibrary(requestGesture) {
  const supported = "showOpenFilePicker" in window;
  document.getElementById("connectFile").hidden = !supported;
  document.getElementById("newFile").hidden = !supported;
  // « Sauvegarder ma sélection » et « Importer » ne servent que de repli aux
  // navigateurs qui ne peuvent pas se connecter au fichier (Firefox, Safari) :
  // ailleurs, chaque ajout est déjà écrit dans le fichier connecté.
  document.getElementById("exportFile").hidden = supported;
  document.querySelector(".import-label").hidden = supported;

  if (supported) {
    if (!libraryHandle) {
      try {
        libraryHandle = await idbGet("libraryHandle");
      } catch (e) {
        libraryHandle = null;
      }
    }
    if (libraryHandle) {
      let perm = await libraryHandle.queryPermission({ mode: "readwrite" });
      if (perm !== "granted" && requestGesture) {
        try {
          perm = await libraryHandle.requestPermission({ mode: "readwrite" });
        } catch (e) {
          // annulé ou refusé : on continue avec le repli ci-dessous
        }
      }
      if (perm === "granted") {
        try {
          await loadLibraryFromHandle();
          await flushPendingToFile();
          setFileStatus("Connecté : " + libraryHandle.name, "ok");
        } catch (e) {
          setFileStatus(`Fichier ${libraryHandle.name} introuvable ou illisible — reconnectez-le`, "error");
        }
        renderLibrary();
        updateLibCount();
        return;
      }
      setFileStatus(`Fichier lié (${libraryHandle.name}) — autorisation à renouveler`, "warn");
    } else {
      setFileStatus("Aucun fichier connecté", "off");
    }
  } else {
    setFileStatus("Ce navigateur ne permet pas de lier un fichier — utilisez Sauvegarder / Importer.", "unsupported");
  }

  // Pas de fichier connecté : la bibliothèque vient du cache local
  // (localStorage), fusionné avec un éventuel cine-liste.json placé à côté de
  // la page (usage local ; ce fichier est dans .gitignore et n'existe pas sur
  // GitHub Pages, où la requête échoue sans conséquence).
  const cached = localStorage.getItem("cineLibraryCache");
  const cachedLibrary = cached ? JSON.parse(cached) : [];
  library = cachedLibrary;
  try {
    const res = await fetch("cine-liste.json", { cache: "no-store" });
    if (res.ok) {
      const fileLibrary = await res.json();
      const deleted = getDeletedKeys();
      const byKey = new Map();
      fileLibrary.forEach((item) => {
        if (!deleted.has(libKey(item))) byKey.set(libKey(item), item);
      });
      cachedLibrary.forEach((item) => {
        const key = item.media_type + ":" + item.id;
        if (!byKey.has(key)) byKey.set(key, item);
      });
      library = [...byKey.values()];
      localStorage.setItem("cineLibraryCache", JSON.stringify(library));
    }
  } catch (e) {
    // fichier absent ou page ouverte en file:// : le cache local suffit
  }
  renderLibrary();
  updateLibCount();
}

async function initLibrary() {
  await loadLibrary(false);
}

async function loadLibraryFromHandle() {
  const previous = library;
  const file = await libraryHandle.getFile();
  const text = await file.text();
  try {
    library = text.trim() ? JSON.parse(text) : [];
  } catch (e) {
    library = [];
  }
  // Suppressions faites pendant qu'aucun fichier n'était lié : elles s'appliquent
  // aussi au fichier (retirées de la liste affichée, puis du fichier à la prochaine écriture).
  const deleted = getDeletedKeys();
  if (deleted.size) library = library.filter((item) => !deleted.has(libKey(item)));
  // Films ajoutés alors que le fichier n'était pas accessible : on les garde
  // (ils seront écrits dans le fichier par flushPendingToFile).
  const pending = getPendingKeys();
  if (pending.size) {
    const inFile = new Set(library.map(libKey));
    let cached = [];
    try {
      cached = JSON.parse(localStorage.getItem("cineLibraryCache") || "[]");
    } catch (e) {}
    const candidates = new Map();
    [...cached, ...previous].forEach((item) => candidates.set(libKey(item), item));
    pending.forEach((key) => {
      if (!inFile.has(key) && !deleted.has(key) && candidates.has(key)) library.push(candidates.get(key));
    });
  }
}

// ---------- films en attente d'écriture dans le fichier ----------
// Un film ajouté pendant que le fichier est inaccessible (non lié, autorisation
// refusée, fichier déplacé) est gardé dans le navigateur et mémorisé ici, pour
// être écrit dans le fichier dès qu'il est (re)connecté.
function getPendingKeys() {
  try {
    return new Set(JSON.parse(localStorage.getItem("cinePending") || "[]"));
  } catch (e) {
    return new Set();
  }
}

function setPendingKeys(keys) {
  localStorage.setItem("cinePending", JSON.stringify([...keys]));
}

// Écrit les films en attente dans le fichier connecté et confirme à l'utilisateur.
async function flushPendingToFile() {
  const pending = getPendingKeys();
  if (!pending.size || !libraryHandle) return;
  const result = await saveLibraryToHandle();
  if (result.ok) {
    localStorage.setItem("cineLibraryCache", JSON.stringify(library));
    toast(`✅ ${pending.size} film(s) en attente enregistré(s) dans ${libraryHandle.name}`, "success");
  }
}

// ---------- suppressions en attente ----------
// Un film supprimé dans l'interface doit aussi disparaître de cine-liste.json.
// Sans fichier lié, on ne peut pas y écrire : la suppression est mémorisée
// ("cineDeleted") et appliquée à la prochaine écriture dans le fichier, au lieu
// de laisser le film revenir à chaque fusion avec le fichier.
function libKey(item) {
  return item.media_type + ":" + item.id;
}

function getDeletedKeys() {
  try {
    return new Set(JSON.parse(localStorage.getItem("cineDeleted") || "[]"));
  } catch (e) {
    return new Set();
  }
}

function setDeletedKeys(keys) {
  localStorage.setItem("cineDeleted", JSON.stringify([...keys]));
}

// Garantit une date d'insertion (added_at) à chaque film avant écriture : les
// entrées qui n'en ont pas (ancien fichier, import) reçoivent la date du jour.
function stampMissingInsertDates() {
  const today = new Date().toISOString();
  library.forEach((item) => {
    if (!item.added_at) item.added_at = today;
  });
}

// Écrit la bibliothèque dans le fichier lié. Le fichier est d'abord relu : il peut
// contenir des films absents de la mémoire (session précédente, autre appareil),
// qui sont conservés — sauf ceux supprimés dans l'interface. Ainsi, une
// bibliothèque incomplète en mémoire n'écrase jamais le fichier.
// Retourne { ok, added, removed } (films ajoutés au fichier / retirés du fichier).
async function saveLibraryToHandle() {
  if (!libraryHandle) return { ok: false, error: "aucun fichier connecté" };
  let perm = "denied";
  try {
    perm = await libraryHandle.queryPermission({ mode: "readwrite" });
    if (perm !== "granted") perm = await libraryHandle.requestPermission({ mode: "readwrite" });
  } catch (e) {
    // pas de geste utilisateur, ou demande refusée
  }
  if (perm !== "granted") {
    setFileStatus(`Fichier lié (${libraryHandle.name}) — autorisation à renouveler`, "warn");
    return { ok: false, error: "autorisation d'écriture refusée" };
  }

  let fileItems = [];
  let text;
  try {
    text = await (await libraryHandle.getFile()).text();
  } catch (e) {
    setFileStatus(`Fichier ${libraryHandle.name} introuvable — reconnectez-le`, "error");
    return { ok: false, error: "fichier introuvable (déplacé ou supprimé ?)" };
  }
  if (text.trim()) {
    try {
      fileItems = JSON.parse(text);
      if (!Array.isArray(fileItems)) throw new Error();
    } catch (e) {
      setFileStatus(`Fichier ${libraryHandle.name} illisible (JSON invalide)`, "error");
      return { ok: false, error: "le fichier est illisible, il n'a pas été modifié" };
    }
  }

  const deleted = getDeletedKeys();
  const merged = new Map();
  let removed = 0;
  fileItems.forEach((item) => {
    if (deleted.has(libKey(item))) removed++;
    else merged.set(libKey(item), item);
  });
  const fileKeys = new Set(fileItems.map(libKey));
  let added = 0;
  library.forEach((item) => {
    const key = libKey(item);
    if (deleted.has(key) || merged.has(key)) return;
    merged.set(key, item);
    if (!fileKeys.has(key)) added++;
  });
  library = [...merged.values()];
  stampMissingInsertDates();

  try {
    const writable = await libraryHandle.createWritable();
    await writable.write(JSON.stringify(library, null, 2));
    await writable.close();
  } catch (e) {
    setFileStatus(`Écriture impossible dans ${libraryHandle.name}`, "error");
    return { ok: false, error: "écriture impossible (" + e.message + ")" };
  }
  setDeletedKeys(new Set());
  setPendingKeys(new Set());
  setFileStatus("Connecté : " + libraryHandle.name, "ok");
  return { ok: true, added, removed };
}

// Enregistre la bibliothèque dans le navigateur et, si un fichier est lié, dans
// le fichier. Retourne le résultat de l'écriture fichier ({ ok: false } sans fichier).
async function persistLibrary() {
  stampMissingInsertDates();
  let result = { ok: false, error: "aucun fichier connecté" };
  if (libraryHandle) result = await saveLibraryToHandle();
  localStorage.setItem("cineLibraryCache", JSON.stringify(library));
  return result;
}

// Avant d'ajouter un film : s'assurer que le fichier est accessible. Le clic sur
// "+" est un geste utilisateur, ce qui permet de redemander l'autorisation
// d'accès si elle a expiré. Retourne "ok", "none" (aucun fichier lié),
// "denied" ou "unsupported".
async function ensureFileConnected() {
  if (!("showOpenFilePicker" in window)) return "unsupported";
  if (!libraryHandle) {
    try {
      libraryHandle = (await idbGet("libraryHandle")) || null;
    } catch (e) {
      libraryHandle = null;
    }
  }
  if (!libraryHandle) return "none";
  let perm = "denied";
  try {
    perm = await libraryHandle.queryPermission({ mode: "readwrite" });
    if (perm !== "granted") perm = await libraryHandle.requestPermission({ mode: "readwrite" });
  } catch (e) {}
  if (perm === "granted") return "ok";
  setFileStatus(`Fichier lié (${libraryHandle.name}) — autorisation à renouveler`, "warn");
  return "denied";
}

async function addToLibrary(item) {
  if (library.some((x) => x.id === item.id && x.media_type === item.media_type)) {
    toast("Déjà dans la bibliothèque");
    return;
  }
  const deleted = getDeletedKeys();
  if (deleted.delete(libKey(item))) setDeletedKeys(deleted);
  const name = item.title || item.original_title || item.original_name || "Film";
  const connection = await ensureFileConnected();
  library.push({ ...item, added_at: new Date().toISOString() });
  let result = null;
  if (connection === "ok") {
    result = await persistLibrary();
  } else {
    // Fichier inaccessible : on garde le film dans le navigateur seulement
    // (sans redemander une seconde fois l'autorisation).
    stampMissingInsertDates();
    localStorage.setItem("cineLibraryCache", JSON.stringify(library));
  }
  if (connection !== "unsupported" && !(result && result.ok)) {
    const pending = getPendingKeys();
    pending.add(libKey(item));
    setPendingKeys(pending);
  }
  renderLibrary();
  updateLibCount();
  refreshLibraryBadges();

  if (result && result.ok) {
    toast(`✅ « ${name} » enregistré dans ${libraryHandle.name}`, "success");
  } else if (connection === "unsupported") {
    toast(`« ${name} » ajouté (enregistré dans ce navigateur uniquement)`);
  } else if (connection === "none") {
    toastError(`⚠️ « ${name} » est gardé dans le navigateur, mais aucun fichier n'est connecté.`, "Choisir le fichier", () => openSettings({ focusFile: true }));
  } else {
    const reason = result ? result.error : "autorisation d'accès au fichier refusée";
    toastError(`⚠️ « ${name} » est gardé dans le navigateur, mais pas dans le fichier : ${reason}.`, "Reconnecter", () => openSettings({ focusFile: true }));
  }
}

async function removeFromLibrary(id, mediaType) {
  const deleted = getDeletedKeys();
  deleted.add(mediaType + ":" + id);
  setDeletedKeys(deleted);
  const pending = getPendingKeys();
  if (pending.delete(mediaType + ":" + id)) setPendingKeys(pending);
  library = library.filter((x) => !(x.id === id && x.media_type === mediaType));
  await persistLibrary();
  renderLibrary();
  updateLibCount();
  refreshLibraryBadges();
}

function isInLibrary(id, mediaType) {
  return library.some((x) => x.id === id && x.media_type === mediaType);
}

// Met à jour le badge "Déjà retenu" des cartes de recherche déjà affichées,
// par exemple quand un film est ajouté/retiré via le bouton "+" plus bas sur
// sa propre carte, ou retiré depuis l'onglet Bibliothèque pendant que les
// résultats de recherche restent visibles en arrière-plan.
function refreshLibraryBadges() {
  document.querySelectorAll("#results .card").forEach((card) => {
    const badge = card.querySelector(".already-in-library-badge");
    if (!badge) return;
    badge.hidden = !isInLibrary(Number(card.dataset.id), card.dataset.mediaType);
  });
}

function renderLibrary() {
  const el = document.getElementById("libraryResults");
  if (!library.length) {
    el.innerHTML = '<p class="empty">Aucun film ou série enregistré pour l\'instant.</p>';
    return;
  }
  el.innerHTML = "";
  library
    .slice()
    .reverse()
    .forEach((item) => {
      const card = renderCard(item, item.media_type, true);
      card.dataset.added = item.added_at || "";
      // Position dans la bibliothèque : départage les films ajoutés à la même
      // date (les entrées anciennes ont toutes été datées du même instant).
      card.dataset.rank = String(library.indexOf(item));
      el.appendChild(card);
    });
  refreshCardVisibility("libraryResults");
}

function updateLibCount() {
  document.getElementById("libCount").textContent = library.length;
}

function updateSearchCount(count) {
  document.getElementById("searchCount").textContent = count;
}

// ---------- cases de période S1/S2 (les 5 dernières années, en cours comprise) ----------
const PERIOD_YEARS = 5;
const PERIOD_START_YEAR = new Date().getFullYear() - (PERIOD_YEARS - 1);

function buildSemesterBreakpoints() {
  const today = new Date();
  const points = [];
  let year = PERIOD_START_YEAR;
  let half = 0;
  while (true) {
    const d = new Date(year, half === 0 ? 0 : 6, 1);
    if (d > today) break;
    points.push(d);
    if (half === 0) { half = 1; } else { half = 0; year++; }
  }
  // Pas de point "aujourd'hui" — on utilise getPeriodEndDate() pour la borne haute
  return points;
}

function formatISODate(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatStartBreakpoint(idx) {
  const d = dateBreakpoints[idx];
  if (!d) return "Aujourd'hui";
  const half = d.getMonth() < 6 ? 1 : 2;
  return `S${half} ${d.getFullYear()}`;
}

function formatEndBreakpoint(idx) {
  if (idx > 0) return formatStartBreakpoint(idx - 1);
  return formatStartBreakpoint(0);
}

// état de la sélection des cases
let periodMinIdx = 0;
let periodMaxIdx = 0;
// Dernière case ou année cliquée sans Shift : point de départ d'un Shift+clic.
let periodAnchor = { min: 0, max: 0 };
// Bouton « ∞ Sans limite » : aucune borne de date.
let periodUnlimited = false;
// Champ « Année… » : { from, to } (années incluses), ou null.
let periodCustom = null;

// Champ « Année… » : une année (1979) ou une plage (1975-1985), appliquée dès
// qu'elle est complète. Vider le champ revient à la période par défaut.
function parseYearInput(text) {
  const m = text.trim().match(/^(\d{4})(?:\s*[-–àa]\s*(\d{4}))?$/);
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  const max = new Date().getFullYear() + 1;
  if (a < 1880 || b < 1880 || a > max || b > max) return null;
  return { from: Math.min(a, b), to: Math.max(a, b) };
}

// Appui long (écran tactile) sur une année ou un semestre : étend la sélection,
// comme Shift+clic à la souris. Le clic qui suit le relâchement est ignoré.
const LONG_PRESS_MS = 500;
let longPressFired = false;

function consumeLongPress() {
  const fired = longPressFired;
  longPressFired = false;
  return fired;
}

function initLongPress(container) {
  let timer = null;
  let start = null;
  const cancel = () => {
    clearTimeout(timer);
    timer = null;
  };
  container.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse") return;
    const target = e.target.closest(".period-cell, .period-year-label[data-first-idx]");
    if (!target) return;
    longPressFired = false;
    start = { x: e.clientX, y: e.clientY };
    cancel();
    timer = setTimeout(() => {
      timer = null;
      longPressFired = true;
      if (navigator.vibrate) navigator.vibrate(15);
      if (target.classList.contains("period-cell")) {
        const idx = Number(target.dataset.idx);
        selectPeriod(idx, idx, true);
      } else {
        selectPeriod(Number(target.dataset.firstIdx), Number(target.dataset.lastIdx), true);
      }
    }, LONG_PRESS_MS);
  });
  container.addEventListener("pointermove", (e) => {
    // un glissement (défilement de la frise) annule l'appui long
    if (timer && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancel();
  });
  container.addEventListener("pointerup", cancel);
  container.addEventListener("pointercancel", cancel);
  // pas de menu contextuel ni de loupe pendant l'appui long
  container.addEventListener("contextmenu", (e) => {
    if (e.target.closest(".period-cell, .period-year-label")) e.preventDefault();
  });
}

function initPeriodControls() {
  initLongPress(document.getElementById("periodCells"));
  const input = document.getElementById("periodYearInput");
  let timer = null;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const text = input.value.trim();
      if (!text) {
        if (!periodCustom) return;
        periodCustom = null;
        setDefaultPeriod();
        renderPeriodCells(false);
        search(1);
        return;
      }
      const range = parseYearInput(text);
      if (!range) return; // saisie incomplète : on attend la suite
      if (periodCustom && periodCustom.from === range.from && periodCustom.to === range.to) return;
      periodCustom = range;
      periodUnlimited = false;
      renderPeriodCells(false);
      search(1);
    }, 300);
  });
  document.getElementById("periodUnlimitedBtn").addEventListener("click", () => {
    selectPeriod(0, Math.max(dateBreakpoints.length - 1, 0), false, true);
  });
}

// Période par défaut : semestre précédent + semestre en cours.
function setDefaultPeriod() {
  const lastSemIdx = Math.max(dateBreakpoints.length - 1, 0);
  periodMaxIdx = lastSemIdx;
  periodMinIdx = Math.max(lastSemIdx - 1, 0);
  periodAnchor = { min: periodMinIdx, max: periodMaxIdx };
}

// Sélectionne [first, last]. Avec Shift, étend la sélection depuis le dernier
// clic (comme dans un explorateur de fichiers) pour couvrir plusieurs années.
function selectPeriod(first, last, extend, unlimited = false) {
  periodUnlimited = unlimited;
  periodCustom = null;
  document.getElementById("periodYearInput").value = "";
  if (extend) {
    periodMinIdx = Math.min(periodAnchor.min, first);
    periodMaxIdx = Math.max(periodAnchor.max, last);
  } else {
    periodMinIdx = first;
    periodMaxIdx = last;
    periodAnchor = { min: first, max: last };
  }
  renderPeriodCells(false);
  search(1);
}

function initDateRange() {
  dateBreakpoints = buildSemesterBreakpoints();
  if (!initDateRange.done) {
    initPeriodControls();
    initDateRange.done = true;
  }
  // Sélection initiale = semestre précédent + semestre en cours
  setDefaultPeriod();
  renderPeriodCells();
}

function renderPeriodCells(scrollToSelection = true) {
  const container = document.getElementById("periodCells");
  if (!container) return;
  const total = dateBreakpoints.length;

  // Construire des groupes : { year, cells: [{idx, label, isToday}] }
  const groups = [];
  let currentGroup = null;

  dateBreakpoints.forEach((d, i) => {
    const year = d.getFullYear();
    const half = d.getMonth() < 6 ? 1 : 2;
    const label = `S${half}`;

    if (!currentGroup || currentGroup.year !== year) {
      currentGroup = { year, cells: [] };
      groups.push(currentGroup);
    }
    currentGroup.cells.push({ idx: i, label, isToday: false });
  });

  // Générer le HTML par groupe
  let html = "";
  groups.forEach(group => {
    const firstIdx = group.cells[0]?.idx ?? 0;
    const lastIdx  = group.cells[group.cells.length - 1]?.idx ?? 0;

    // L'année est active si au moins une cellule est dans la plage sélectionnée
    const groupHasSelected = !periodCustom && group.cells.some(c => c.idx >= periodMinIdx && c.idx <= periodMaxIdx);
    const yearCls = ["period-year-label", groupHasSelected ? "year-active" : ""].filter(Boolean).join(" ");
    const yearHtml = group.year
      ? `<button type="button" class="${yearCls}" data-first-idx="${firstIdx}" data-last-idx="${lastIdx}" title="${group.year}">${group.year}</button>`
      : `<span class="${yearCls}">—</span>`;

    const cellsHtml = group.cells.map(({ idx, label }) => {
      const isSelected = !periodCustom && idx >= periodMinIdx && idx <= periodMaxIdx;
      const cls = [
        "period-cell",
        isSelected ? "is-selected" : "",
        label === "S1" ? "is-s1" : "is-s2",
      ].filter(Boolean).join(" ");
      return `<button type="button" class="${cls}" data-idx="${idx}" title="${formatStartBreakpoint(idx)}">${label}</button>`;
    }).join("");

    html += `<div class="period-group">${yearHtml}<div class="period-group-cells">${cellsHtml}</div></div>`;
  });

  container.innerHTML = html;
  document.getElementById("periodUnlimitedBtn").classList.toggle("is-selected", periodUnlimited);
  document.getElementById("periodYearInput").classList.toggle("is-selected", Boolean(periodCustom));
  updateOriginDateSummary();

  // Shift+clic : empêcher la sélection du texte de la frise.
  container.onmousedown = (e) => {
    if (e.shiftKey) e.preventDefault();
  };

  // Listener : clic sur une cellule S1/S2 (Shift+clic = plage)
  container.querySelectorAll(".period-cell").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const idx = Number(btn.dataset.idx);
      if (consumeLongPress()) return;
      selectPeriod(idx, idx, e.shiftKey);
    });
  });

  // Listener : clic sur l'année → sélectionne S1 ET S2 (Shift+clic = plage d'années)
  container.querySelectorAll(".period-year-label[data-first-idx]").forEach(lbl => {
    lbl.addEventListener("click", (e) => {
      e.stopPropagation();
      if (consumeLongPress()) return;
      selectPeriod(Number(lbl.dataset.firstIdx), Number(lbl.dataset.lastIdx), e.shiftKey);
    });
  });

  // Scroll vers la sélection (au chargement seulement : après un clic, la
  // frise ne bouge pas, pour enchaîner facilement un Shift+clic)
  const selectedBtn = scrollToSelection && container.querySelector(".period-cell.is-selected");
  if (selectedBtn) {
    setTimeout(() => selectedBtn.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" }), 50);
  }
}

// Proxy pour compatibilité avec buildDiscoverUrl
function getPeriodMinIdx() { return periodMinIdx; }
function getPeriodMaxIdx() { return periodMaxIdx; }

// Calcule la date de FIN du semestre pointé par idx
// S1 (début jan) → fin = 30 juin de la même année
// S2 (début juil) → fin = 31 décembre de la même année
// Dernier point (Aujourd'hui) → date du jour
function getPeriodEndDate(idx) {
  if (idx >= dateBreakpoints.length) return new Date();
  const d = dateBreakpoints[idx];
  if (d.getMonth() < 6) {
    return new Date(d.getFullYear(), 5, 30);
  } else {
    return new Date(d.getFullYear(), 11, 31);
  }
}


// ---------- recherche TMDB ----------
async function fetchGenres(mediaType) {
  const res = await fetch(`${TMDB_BASE}/genre/${mediaType}/list?api_key=${TMDB_API_KEY}&language=fr-FR`);
  const data = await res.json();
  return data.genres || [];
}

function getMediaType() {
  return document.querySelector(".segmented").dataset.mediaType;
}

function setMediaType(value) {
  const segmented = document.querySelector(".segmented");
  segmented.dataset.mediaType = value;
  segmented.querySelectorAll(".segmented-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.value === value);
  });
}

// Genres exclus : réglés dans ⚙️ Paramètres, valables pour les films et les
// séries, et conservés d'une visite à l'autre (cineFilters.excludedGenreIds).
let excludedGenres = new Set();
let genresLoaded = false;

async function populateGenres() {
  if (genresLoaded) return;
  const menu = document.getElementById("genreMenu");
  try {
    const [movieGenres, tvGenres] = await Promise.all([
      fetchGenres("movie"),
      fetchGenres("tv").catch(() => []),
    ]);
    const byId = new Map();
    [...tvGenres, ...movieGenres].forEach((g) => byId.set(g.id, g.name));
    genreNameMap = Object.fromEntries(byId);
    const sorted = [...byId.entries()].sort((a, b) => a[1].localeCompare(b[1], "fr"));
    menu.innerHTML = sorted
      .map(
        ([id, name]) => `
        <div class="genre-option" data-id="${id}" data-state="admitted" role="button" tabindex="0">
          <span>${escapeHtml(name)}</span>
          <span class="genre-option-toggle" aria-hidden="true"></span>
        </div>`
      )
      .join("");
    genresLoaded = sorted.length > 0;
  } catch (e) {
    menu.innerHTML = "";
  }
  renderGenreStates();
}

function renderGenreStates() {
  document.querySelectorAll("#genreMenu .genre-option").forEach((el) => {
    el.dataset.state = excludedGenres.has(el.dataset.id) ? "excluded" : "admitted";
  });
}

function getExcludedGenreIds() {
  return [...excludedGenres];
}

function setSelectedGenreIds(excludedIds) {
  excludedGenres = new Set(excludedIds.map(String));
  renderGenreStates();
}



// ---------- pays bannis (⚙️ Paramètres) ----------
// Tous les codes pays ISO 3166-1, plus ceux que TMDB garde pour les pays
// disparus (URSS, Yougoslavie…). Les noms viennent du navigateur.
const COUNTRY_CODES = (
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
  "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
  "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
  "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ " +
  "NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
  "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ " +
  "UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW"
).split(" ");
const FORMER_COUNTRIES = {
  AN: "Antilles néerlandaises",
  BU: "Birmanie (avant 1989)",
  CS: "Serbie-et-Monténégro",
  SU: "Union soviétique (URSS)",
  TP: "Timor oriental (avant 2002)",
  XC: "Tchécoslovaquie",
  XG: "Allemagne de l'Est (RDA)",
  XI: "Irlande du Nord",
  YU: "Yougoslavie",
  ZR: "Zaïre",
};
// Autres façons courantes de chercher un pays (en plus du nom français,
// du nom anglais et du code).
const COUNTRY_ALIASES = {
  AE: "EAU",
  CD: "RDC Zaïre",
  GB: "Angleterre Écosse Pays de Galles Grande-Bretagne UK",
  MM: "Birmanie",
  NL: "Hollande",
  US: "USA Amérique",
};

// « Côte d’Ivoire » se trouve aussi en tapant « cote d'ivoire » ou « cote d ivoire ».
function normalizeCountry(text) {
  return normalizeText(text).replace(/[^a-z0-9]+/g, " ").trim();
}

function buildCountryList() {
  const fr = new Intl.DisplayNames(["fr"], { type: "region" });
  const nameOf = (code) => fr.of(code).replace("R.A.S. chinoise de ", "");
  const en = new Intl.DisplayNames(["en"], { type: "region" });
  const current = COUNTRY_CODES.map((code) => ({
    code,
    name: nameOf(code),
    search: normalizeCountry(`${nameOf(code)} ${en.of(code)} ${COUNTRY_ALIASES[code] || ""}`),
  }));
  const former = Object.entries(FORMER_COUNTRIES).map(([code, name]) => ({
    code,
    name,
    search: normalizeCountry(name),
  }));
  return [...current, ...former].sort((a, b) => a.name.localeCompare(b.name, "fr"));
}

const BANNED_COUNTRIES_KEY = "cineBannedCountries";
let bannedCountries = loadBannedCountries();

function loadBannedCountries() {
  try {
    const saved = JSON.parse(localStorage.getItem(BANNED_COUNTRIES_KEY));
    return new Set(Array.isArray(saved) ? saved : []);
  } catch (e) {
    return new Set();
  }
}

// Un film est écarté si tous ses pays (ceux affichés sur sa fiche) sont bannis :
// une coproduction avec un pays non banni reste visible. TMDB ne sait pas exclure un pays et ne donne les pays d'un film que
// dans sa fiche détaillée : la carte reste masquée en attendant, pour ne pas
// apparaître puis disparaître.
function isCardBanned(card) {
  if (!bannedCountries.size) return false;
  if (!card.dataset.detailsReady) return true;
  return card.dataset.countries.split(",").every((code) => bannedCountries.has(code));
}

// Des pages entières peuvent être masquées par les pays bannis : on charge la
// suite tant que l'écran n'est pas rempli, avec une limite pour ne pas
// parcourir tout le catalogue.
const MAX_EMPTY_PAGES = 5;
let emptyPagesLoaded = 0;
let lastVisibleCount = 0;

function continueAfterBans() {
  const notice = document.getElementById("bannedNotice");
  const cards = [...document.querySelectorAll("#results .card")];
  if (!bannedCountries.size || !cards.length) {
    notice.hidden = true;
    return;
  }
  if (isLoadingMore || cards.some((card) => !card.dataset.detailsReady)) return;

  const visibleCount = cards.filter((card) => card.style.display !== "none").length;
  if (visibleCount !== lastVisibleCount) emptyPagesLoaded = 0;
  lastVisibleCount = visibleCount;

  const sentinel = document.getElementById("scrollSentinel");
  const nearEnd = sentinel.offsetParent !== null && sentinel.getBoundingClientRect().top < window.innerHeight + 400;
  const limitReached = emptyPagesLoaded >= MAX_EMPTY_PAGES;
  if (hasMorePages && nearEnd && !limitReached) {
    notice.hidden = true;
    emptyPagesLoaded++;
    search(currentPage + 1);
    return;
  }
  notice.hidden = !((hasMorePages && limitReached) || (!hasMorePages && !visibleCount));
  document.getElementById("bannedNoticeMore").hidden = !hasMorePages;
}

function buildDiscoverUrl(mediaType, page) {
  const excludedGenreIds = getExcludedGenreIds();
  const noteMin = document.getElementById("noteMin").value;
  const dateField = mediaType === "movie" ? "primary_release_date" : "first_air_date";
  
  const sort = `${sortBy === "note" ? "vote_average" : dateField}.${sortDir}`;

  const params = new URLSearchParams({
    api_key: TMDB_API_KEY,
    language: "fr-FR",
    sort_by: sort,
    page: String(page),
    "vote_count.gte": "20",
    include_adult: "false",
  });
  if (excludedGenreIds.length) params.set("without_genres", excludedGenreIds.join(","));
  if (noteMin) params.set("vote_average.gte", noteMin);

  if (activeQuickCountry) {
    params.set("with_origin_country", activeQuickCountry);
  }

  const minIdx = getPeriodMinIdx();
  const maxIdx = getPeriodMaxIdx();
  if (periodCustom) {
    params.set(`${dateField}.gte`, `${periodCustom.from}-01-01`);
    params.set(`${dateField}.lte`, `${periodCustom.to}-12-31`);
  } else if (dateBreakpoints.length && !periodUnlimited) {
    // borne basse : début du semestre min, toujours posée
    params.set(`${dateField}.gte`, formatISODate(dateBreakpoints[minIdx]));
    // borne haute : fin réelle du semestre max (pas son début)
    const endDate = getPeriodEndDate(maxIdx);
    const today = new Date();
    // On pose la borne haute seulement si ce n'est pas « aujourd'hui »
    if (endDate < today) {
      params.set(`${dateField}.lte`, formatISODate(endDate));
    }
  }

  return `${TMDB_BASE}/discover/${mediaType}?${params.toString()}`;
}

function buildApiUrl(mediaType, page) {
  const query = document.getElementById("titleFilter").value.trim();
  if (query) {
    const params = new URLSearchParams({
      api_key: TMDB_API_KEY,
      language: "fr-FR",
      query: query,
      page: String(page),
      include_adult: "false"
    });
    // Recherche par titre : films ET séries à la fois, quel que soit le choix Films/Séries.
    return `${TMDB_BASE}/search/multi?${params.toString()}`;
  }
  return buildDiscoverUrl(mediaType, page);
}

// Numéro de la dernière recherche lancée : une réponse plus ancienne, arrivée
// en retard (clics rapprochés), est ignorée.
let searchSeq = 0;

async function search(page = 1) {
  const seq = ++searchSeq;
  const mediaType = getMediaType();
  const url = buildApiUrl(mediaType, page);
  const resultsEl = document.getElementById("results");
  const append = page > 1;

  if (!append) {
    resultsEl.innerHTML = '<p class="loading">Recherche…</p>';
    hasMorePages = true;
    emptyPagesLoaded = 0;
    lastVisibleCount = 0;
    document.getElementById("bannedNotice").hidden = true;
  }
  isLoadingMore = true;
  document.getElementById("scrollLoading").hidden = !append;

  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error("Erreur TMDB " + res.status);
    const data = await res.json();
    if (seq !== searchSeq) return;
    currentPage = data.page || page;
    hasMorePages = currentPage < Math.min(data.total_pages || 1, 500);
    if (!append) {
      updateSearchCount(data.total_results || 0);
    }
    renderResults(data.results || [], mediaType, append);
  } catch (err) {
    if (seq !== searchSeq) return;
    if (append) {
      hasMorePages = false;
    } else {
      resultsEl.innerHTML = `<p class="error">Erreur : ${err.message}</p>`;
    }
  } finally {
    if (seq === searchSeq) {
      isLoadingMore = false;
      document.getElementById("scrollLoading").hidden = true;
      continueAfterBans();
    }
  }
}

function renderResults(items, mediaType, append) {
  const resultsEl = document.getElementById("results");
  if (!append) {
    if (!items.length) {
      resultsEl.innerHTML = '<p class="empty">Aucun résultat pour ces critères.</p>';
      return;
    }
    resultsEl.innerHTML = "";
  }
  // La recherche multi renvoie aussi des personnes : seuls les films et séries sont affichés.
  items
    .filter((item) => !item.media_type || item.media_type === "movie" || item.media_type === "tv")
    .forEach((item) => resultsEl.appendChild(renderCard(item, item.media_type || mediaType, false, Boolean(item.media_type))));
  refreshCardVisibility("results");
}

function normalizeText(text) {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

// Filtre de titre et d'exclusion locale (pays / genres / note / dates).
function refreshCardVisibility(containerId) {
  const container = document.getElementById(containerId);
  if (!container) return;

  const isLibrary = containerId === "libraryResults";
  const titleInputId = isLibrary ? "libraryTitleFilter" : "titleFilter";
  const query = document.getElementById(titleInputId).value.trim().toLowerCase();
  const excludedGenreIds = isLibrary ? [] : getExcludedGenreIds().map(Number);
  
  // Récupération des filtres de note et date
  const noteMin = isLibrary ? 0 : (Number(document.getElementById("noteMin").value) || 0);
  const minIdx = isLibrary ? 0 : getPeriodMinIdx();
  const maxIdx = isLibrary ? 0 : getPeriodMaxIdx();
  
  // Supprimer les en-têtes de section de recherche existants
  container.querySelectorAll(".search-section-header").forEach((h) => h.remove());

  const cards = Array.from(container.querySelectorAll(".card"));
  const retained = [];
  const others = [];

  // Recherche par titre : les filtres (pays, genres, note, période) ne
  // s'appliquent pas, tous les résultats de la recherche sont affichés.
  const ignoreFilters = !isLibrary && Boolean(query);

  const hasActiveFilters = !isLibrary && !ignoreFilters && (
    activeQuickCountry ||
    excludedGenreIds.length > 0 ||
    noteMin > 0 ||
    (dateBreakpoints.length && (minIdx > 0 || maxIdx < dateBreakpoints.length - 1))
  );

  cards.forEach((card) => {
    const title = card.querySelector("h3")?.textContent.toLowerCase() || "";
    
    let matchesTitle = true;
    if (query) {
      const normalizedTitle = normalizeText(title);
      const queryWords = normalizeText(query).split(/\s+/).filter(Boolean);
      matchesTitle = queryWords.every((word) => normalizedTitle.includes(word));
    }
    
    let isExcludedCountry = false;
    if (activeQuickCountry) {
      isExcludedCountry = !cardMatchesQuickCountry(card, activeQuickCountry);
    }
    
    const isBanned = !isLibrary && isCardBanned(card);

    let hasExcludedGenre = false;
    if (!isLibrary && excludedGenreIds.length && card.dataset.genres) {
      const cardGenres = card.dataset.genres.split(",").map(Number);
      hasExcludedGenre = cardGenres.some((id) => excludedGenreIds.includes(id));
    }
    
    // Filtre local de note
    let matchesNote = true;
    if (!isLibrary && noteMin > 0) {
      const cardNote = Number(card.dataset.note) || 0;
      matchesNote = cardNote >= noteMin;
    }
    
    // Filtre local de date
    let matchesDate = true;
    if (periodUnlimited) {
      // « ∞ Sans limite » : aucune contrainte de date
    } else if (periodCustom) {
      const cardDate = card.dataset.date;
      matchesDate = Boolean(cardDate) && cardDate >= `${periodCustom.from}-01-01` && cardDate <= `${periodCustom.to}-12-31`;
    } else if (!isLibrary && dateBreakpoints.length && card.dataset.date) {
      const cardDate = card.dataset.date;
      {
        const minDateStr = formatISODate(dateBreakpoints[minIdx]);
        if (cardDate < minDateStr) matchesDate = false;
      }
      // borne haute = fin réelle du semestre
      const endDate = getPeriodEndDate(maxIdx);
      const today = new Date();
      if (endDate < today) {
        const maxDateStr = formatISODate(endDate);
        if (cardDate > maxDateStr) matchesDate = false;
      }
    } else if (!isLibrary && dateBreakpoints.length && !card.dataset.date) {
      matchesDate = false;
    }

    const passesAllFilters = ignoreFilters || (!isExcludedCountry && !isBanned && !hasExcludedGenre && matchesNote && matchesDate);

    if (matchesTitle) {
      if (passesAllFilters) {
        retained.push(card);
      } else {
        others.push(card);
      }
    } else {
      card.style.display = "none";
    }
  });

  // La bibliothèque a son propre tri (menu #librarySort).
  const [by, dir] = isLibrary ? librarySort.split("-") : [sortBy, sortDir];

  // Une date absente est toujours placée à la fin, quel que soit le sens.
  const compareDates = (a = "", b = "", direction = "desc") => {
    if (a === b) return 0;
    if (!a) return 1;
    if (!b) return -1;
    return direction === "asc" ? a.localeCompare(b) : b.localeCompare(a);
  };

  const sortCards = (cardA, cardB) => {
    if (by === "added") {
      const rankDiff = Number(cardA.dataset.rank) - Number(cardB.dataset.rank);
      return compareDates(cardA.dataset.added, cardB.dataset.added, dir) || (dir === "asc" ? rankDiff : -rankDiff);
    }
    if (by === "note") {
      // Une note absente ou à 0 veut dire « pas encore noté » : toujours à la fin.
      const ratingA = Number(cardA.dataset.note) || 0;
      const ratingB = Number(cardB.dataset.note) || 0;
      if (ratingA !== ratingB) {
        if (!ratingA) return 1;
        if (!ratingB) return -1;
        return dir === "asc" ? ratingA - ratingB : ratingB - ratingA;
      }
    }
    // Tri par date de sortie, ou départage à note égale : le plus récent en premier
    return compareDates(cardA.dataset.date, cardB.dataset.date, by === "date" ? dir : "desc");
  };

  retained.sort(sortCards);
  others.sort(sortCards);

  if (!query || !hasActiveFilters) {
    // Mode normal : afficher les films retenus (qui passent les filtres), masquer les autres
    retained.forEach((card) => {
      card.style.display = "";
      container.appendChild(card);
    });
    others.forEach((card) => {
      card.style.display = "none";
    });
  } else {
    // Mode partitionné : afficher les deux listes avec des en-têtes et triées/regroupées
    retained.forEach((card) => {
      card.style.display = "";
    });
    others.forEach((card) => {
      card.style.display = "";
    });

    if (retained.length > 0) {
      const header = document.createElement("div");
      header.className = "search-section-header";
      header.textContent = `Films retenus (${retained.length})`;
      container.appendChild(header);
      retained.forEach((card) => container.appendChild(card));
    }

    if (others.length > 0) {
      const header = document.createElement("div");
      header.className = "search-section-header";
      header.textContent = `Autres films trouvés sans filtres (${others.length})`;
      container.appendChild(header);
      others.forEach((card) => container.appendChild(card));
    }
  }
}

function renderCard(item, mediaType, inLibrary = false, showType = false) {
  const title = item.title || item.name;
  const originalTitle = item.original_title || item.original_name || title;
  const date = item.release_date || item.first_air_date;
  const year = date ? date.slice(0, 4) : "?";
  const dateLabel = date ? formatDate(date) : "Date inconnue";
  const poster = item.poster_path ? IMG_BASE + item.poster_path : null;
  const backdrop = item.backdrop_path ? BACKDROP_BASE + item.backdrop_path : null;
  const note = typeof item.vote_average === "number" ? item.vote_average.toFixed(1) : "–";
  const genreNames = (item.genre_ids || []).map((id) => genreNameMap[id]).filter(Boolean);

  const alreadyInLibrary = !inLibrary && isInLibrary(item.id, mediaType);

  const card = document.createElement("div");
  card.className = "card";
  card.dataset.id = String(item.id);
  card.dataset.mediaType = mediaType;
  card.dataset.lang = item.original_language || "";
  card.dataset.genres = (item.genre_ids || []).join(",");
  card.dataset.date = date || "";
  card.dataset.note = typeof item.vote_average === "number" ? String(item.vote_average) : "";
  card.dataset.countries = Array.isArray(item.origin_country) ? item.origin_country.join(",") : "";
  card.innerHTML = `
    <div class="card-content">
      <div class="poster-column">
        <div class="poster">${poster ? `<img src="${poster}" alt="${escapeHtml(title)}" loading="lazy">` : '<div class="no-poster">🎬</div>'}</div>
        <a href="#" target="_blank" rel="noopener" class="btn-trailer-link" hidden>
          ▶ Bande-annonce ↗
        </a>
      </div>
      <div class="card-body">
        <div class="card-header">
          <h3>${escapeHtml(originalTitle)}${title && title !== originalTitle ? ` <span class="translated-title">(${escapeHtml(title)})</span>` : ""}</h3>
          <span class="already-in-library-badge" ${alreadyInLibrary ? "" : "hidden"}>
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 12 9 17 20 6"></polyline></svg>
            Déjà retenu
          </span>
        </div>
        <p class="meta">${showType ? `<span class="type-chip">${mediaType === "tv" ? "📺 Série" : "🎬 Film"}</span> ` : ""}${dateLabel} · ⭐ <span class="note-value">${note}</span><span class="country-meta"></span></p>
        <div class="genre-chips">${genreNames.map((n) => `<span class="genre-chip">${escapeHtml(n)}</span>`).join("")}</div>
        <p class="quality" hidden></p>
        <div class="card-main">
          <div class="card-main-text">
            <p class="overview">${escapeHtml(item.overview || "")}</p>
            <button type="button" class="btn-library-main ${inLibrary ? 'state-in-library' : 'state-not-in-library'}" title="${inLibrary ? 'Retirer de ma bibliothèque' : 'Ajouter à ma bibliothèque'}">
              ${inLibrary ? '✔️' : '+'}
            </button>
          </div>
          <div class="side-media">${backdrop ? `<img src="${backdrop}" alt="" loading="lazy">` : ""}</div>
        </div>
        <p class="actors" hidden></p>
      </div>
    </div>
    <div class="actor-band" hidden>
      <div class="actor-band-header">
        <span></span>
        <div class="actor-band-controls">
          <button type="button" class="actor-band-sort-toggle" title="Changer le tri">Tri : Note ⭐</button>
          <button type="button" class="actor-band-close" aria-label="Fermer le bandeau">&times;</button>
        </div>
      </div>
      <div class="actor-band-movies"></div>
    </div>
  `;

  const btnLib = card.querySelector(".btn-library-main");
  if (btnLib) {
    btnLib.addEventListener("click", (e) => {
      e.stopPropagation();
      if (btnLib.classList.contains("state-in-library")) {
        // Remove from library
        removeFromLibrary(item.id, mediaType);
        btnLib.className = "btn-library-main state-not-in-library";
        btnLib.textContent = "+";
        btnLib.title = "Ajouter à ma bibliothèque";
      } else if (btnLib.classList.contains("state-not-in-library")) {
        // Add to library
        addToLibrary({
          id: item.id,
          media_type: mediaType,
          title,
          original_title: item.original_title,
          original_name: item.original_name,
          release_date: date,
          vote_average: item.vote_average,
          poster_path: item.poster_path,
          overview: item.overview || "",
          genre_ids: item.genre_ids,
          original_language: item.original_language,
        });
        
        // Show green success state
        btnLib.className = "btn-library-main state-just-added";
        btnLib.textContent = "✔️";
        
        // Fades to grey checkmark in 1 second
        setTimeout(() => {
          if (btnLib.classList.contains("state-just-added")) {
            btnLib.className = "btn-library-main state-in-library";
            btnLib.title = "Retirer de ma bibliothèque";
          }
        }, 1000);
      }
    });
  }

  const sortBtn = card.querySelector(".actor-band-sort-toggle");
  if (sortBtn) {
    sortBtn.addEventListener("click", () => {
      const band = card.querySelector(".actor-band");
      if (!band) return;
      const currentMode = band.dataset.sortMode || "rating";
      const newMode = currentMode === "rating" ? "date" : "rating";
      band.dataset.sortMode = newMode;
      band.dataset.currentIndex = "10";
      sortBtn.textContent = newMode === "rating" ? "Tri : Note ⭐" : "Tri : Récents 📅";
      const actorId = band.dataset.activeActorId;
      const actorName = band.dataset.activeActorName;
      if (actorId && actorName) {
        renderActorMovies(band, actorId, actorName, newMode);
      }
    });
  }

  const closeBtn = card.querySelector(".actor-band-close");
  if (closeBtn) {
    closeBtn.addEventListener("click", () => {
      const band = card.querySelector(".actor-band");
      if (band) band.hidden = true;
    });
  }

  enrichCard(card, item.id, mediaType, item.overview);
  return card;
}

function formatDate(isoDate) {
  const d = new Date(isoDate);
  if (isNaN(d)) return isoDate;
  return d.toLocaleDateString("fr-FR", { day: "2-digit", month: "long", year: "numeric" });
}

async function getDetails(id, mediaType) {
  const key = mediaType + ":" + id;
  if (detailsCache.has(key)) return detailsCache.get(key);
  const promise = fetch(
    `${TMDB_BASE}/${mediaType}/${id}?api_key=${TMDB_API_KEY}&language=fr-FR&append_to_response=credits,videos,external_ids,images`
  ).then((res) => {
    if (!res.ok) throw new Error("Erreur TMDB " + res.status);
    return res.json();
  });
  detailsCache.set(key, promise);
  return promise;
}

async function getActorCredits(actorId) {
  if (actorCreditsCache.has(actorId)) {
    return actorCreditsCache.get(actorId);
  }
  const url = `${TMDB_BASE}/person/${actorId}/movie_credits?api_key=${TMDB_API_KEY}&language=fr-FR`;
  const promise = fetch(url).then((res) => {
    if (!res.ok) throw new Error("Erreur TMDB " + res.status);
    return res.json();
  });
  actorCreditsCache.set(actorId, promise);
  return promise;
}

async function toggleActorBand(card, actorId, actorName) {
  const band = card.querySelector(".actor-band");
  if (!band) return;

  const isCurrentlyOpen = !band.hidden && band.dataset.activeActorId === actorId;

  // Fermer tous les bandeaux de la page
  document.querySelectorAll(".actor-band").forEach((otherBand) => {
    otherBand.hidden = true;
  });

  // Si le bandeau était déjà ouvert pour cet acteur, le clic l'a fermé (déjà fait ci-dessus)
  if (isCurrentlyOpen) {
    return;
  }

  // Activer et afficher le bandeau pour cet acteur
  band.dataset.activeActorId = actorId;
  band.dataset.activeActorName = actorName;
  band.dataset.currentIndex = "10";
  const sortMode = band.dataset.sortMode || "rating";
  band.dataset.sortMode = sortMode;

  const sortBtn = band.querySelector(".actor-band-sort-toggle");
  if (sortBtn) {
    sortBtn.textContent = sortMode === "rating" ? "Tri : Note ⭐" : "Tri : Récents 📅";
  }

  band.hidden = false;

  const headerText = band.querySelector(".actor-band-header span");
  headerText.innerHTML = `Films de <strong>${escapeHtml(actorName)}</strong>`;

  await renderActorMovies(band, actorId, actorName, sortMode);
}

async function renderActorMovies(band, actorId, actorName, sortMode) {
  const moviesList = band.querySelector(".actor-band-movies");
  const currentIndex = parseInt(band.dataset.currentIndex) || 10;
  
  if (currentIndex <= 10) {
    moviesList.innerHTML = '<p class="loading">Chargement des films…</p>';
  }

  try {
    const data = await getActorCredits(actorId);
    const cast = data.cast || [];

    // Filtrer par premier ou second rôle (order === 0 ou order === 1)
    const filtered = cast.filter((item) => typeof item.order === "number" && item.order <= 1);

    // Trier selon le mode choisi
    if (sortMode === "date") {
      filtered.sort((a, b) => {
        const dateA = a.release_date || "";
        const dateB = b.release_date || "";
        if (!dateA) return 1;
        if (!dateB) return -1;
        return dateB.localeCompare(dateA); // le plus récent en premier
      });
    } else {
      // rating mode (meilleure note en premier)
      filtered.sort((a, b) => {
        const noteA = typeof a.vote_average === "number" ? a.vote_average : -1;
        const noteB = typeof b.vote_average === "number" ? b.vote_average : -1;
        if (noteA !== noteB) {
          return noteB - noteA;
        }
        const dateA = a.release_date || "";
        const dateB = b.release_date || "";
        return dateB.localeCompare(dateA);
      });
    }

    const visibleMovies = filtered.slice(0, currentIndex);

    if (visibleMovies.length === 0) {
      moviesList.innerHTML = '<p class="empty">Aucun film trouvé en premier ou second rôle.</p>';
      return;
    }

    const hasMore = filtered.length > currentIndex;

    let moviesHtml = visibleMovies
      .map((item) => {
        const poster = item.poster_path ? IMG_BASE + item.poster_path : null;
        const title = item.title || item.original_title || "";
        const note = typeof item.vote_average === "number" && item.vote_average > 0 ? item.vote_average.toFixed(1) : "–";
        const year = item.release_date ? item.release_date.slice(0, 4) : "Date inconnue";

        let movieUrl = "";
        if (item.id) {
          movieUrl = `https://www.themoviedb.org/movie/${item.id}`;
        } else if (item.title || item.original_title) {
          movieUrl = `https://www.allocine.fr/recherche/?q=${encodeURIComponent(item.title || item.original_title)}`;
        } else {
          movieUrl = `https://www.imdb.com/find?q=${encodeURIComponent(item.original_title || "")}`;
        }

        return `
          <a href="${movieUrl}" target="_blank" rel="noopener" class="actor-movie-card" title="${escapeHtml(title)} (${escapeHtml(year)})">
            <div class="actor-movie-cover-wrap">
              <div class="actor-movie-rating">⭐ ${note}</div>
              ${
                poster
                  ? `<img src="${poster}" alt="${escapeHtml(title)} (${escapeHtml(year)})" class="actor-movie-poster" loading="lazy">`
                  : `<div class="actor-movie-no-poster">🎬</div>`
              }
            </div>
            <div class="actor-movie-title">
              ${escapeHtml(title)} <span class="actor-movie-year">(${escapeHtml(year)})</span>
            </div>
          </a>
        `;
      })
      .join("");

    if (hasMore) {
      moviesHtml += `
        <button type="button" class="actor-movie-more-btn" title="Afficher les films suivants">
          <span class="more-arrow">▶</span>
        </button>
      `;
    }

    moviesList.innerHTML = moviesHtml;

    if (hasMore) {
      const moreBtn = moviesList.querySelector(".actor-movie-more-btn");
      if (moreBtn) {
        moreBtn.addEventListener("click", () => {
          const nextIndex = currentIndex + 10;
          band.dataset.currentIndex = String(nextIndex);
          renderActorMovies(band, actorId, actorName, sortMode);
        });
      }
    }
  } catch (err) {
    moviesList.innerHTML = `<p class="error">Erreur : ${err.message}</p>`;
  }
}

async function getDetailsEnglish(id, mediaType) {
  const key = mediaType + ":" + id + ":en";
  if (detailsCache.has(key)) return detailsCache.get(key);
  const promise = fetch(
    `${TMDB_BASE}/${mediaType}/${id}?api_key=${TMDB_API_KEY}&language=en-US`
  ).then((res) => {
    if (!res.ok) throw new Error("Erreur TMDB " + res.status);
    return res.json();
  });
  detailsCache.set(key, promise);
  return promise;
}

async function translateToFrench(text) {
  if (!text) return "";
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=fr&dt=t&q=${encodeURIComponent(text)}`;
    const res = await fetch(url);
    if (!res.ok) return text;
    const data = await res.json();
    if (data && data[0]) {
      return data[0].map((item) => item[0]).join("");
    }
    return text;
  } catch (e) {
    return text;
  }
}

async function fetchOmdb(imdbId) {
  const key = "omdb:" + imdbId;
  if (qualityCache.has(key)) return qualityCache.get(key);
  const promise = fetch(`${OMDB_BASE}?i=${imdbId}&apikey=${OMDB_API_KEY}`)
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
  qualityCache.set(key, promise);
  return promise;
}

// Dernier recours quand ni TMDB ni OMDb n'ont assez de votes pour être fiables :
// on cherche un signal indirect de qualité (récompense ou sélection en festival)
// via Wikidata, retrouvé de façon fiable grâce à l'ID IMDb (pas de matching par titre).
async function fetchWikidataAwards(imdbId) {
  const key = "wd:" + imdbId;
  if (qualityCache.has(key)) return qualityCache.get(key);
  const promise = (async () => {
    try {
      const query = `SELECT ?awardLabel WHERE {
        ?film wdt:P345 "${imdbId}".
        { ?film wdt:P166 ?award. } UNION { ?film wdt:P1411 ?award. }
        SERVICE wikibase:label { bd:serviceParam wikibase:language "fr,en". }
      } LIMIT 3`;
      const url = `https://query.wikidata.org/sparql?query=${encodeURIComponent(query)}&format=json`;
      const res = await fetch(url, { headers: { Accept: "application/sparql-results+json" } });
      if (!res.ok) return [];
      const data = await res.json();
      return (data.results?.bindings || []).map((b) => b.awardLabel.value);
    } catch (e) {
      return [];
    }
  })();
  qualityCache.set(key, promise);
  return promise;
}

// Complète la note TMDB quand elle repose sur trop peu de votes pour être fiable.
// Priorité : OMDb (IMDb/RT/Metacritic agrégés) si suffisamment voté sur IMDb,
// sinon signal indirect Wikidata (récompense/sélection), sinon on l'assume : pas
// de donnée fiable disponible plutôt qu'un chiffre fabriqué.
async function enrichQuality(card, data) {
  const qualityEl = card.querySelector(".quality");
  if (!qualityEl) return;

  const voteCount = data.vote_count || 0;
  const voteAverage = data.vote_average || 0;



  if (voteCount >= LOW_VOTE_THRESHOLD) return; // déjà assez fiable via TMDB

  const imdbId = data.external_ids && data.external_ids.imdb_id;
  if (!imdbId) {
    qualityEl.textContent = "ℹ️ Pas assez de données pour évaluer la qualité";
    qualityEl.className = "quality quality-unknown";
    qualityEl.hidden = false;
    return;
  }

  const omdb = await fetchOmdb(imdbId);
  if (omdb && omdb.Response === "True" && omdb.imdbVotes && omdb.imdbVotes !== "N/A") {
    const votes = parseInt(omdb.imdbVotes.replace(/,/g, ""), 10) || 0;
    if (votes >= OMDB_RELIABLE_VOTES) {
      const parts = [`IMDb ${omdb.imdbRating}/10 (${omdb.imdbVotes} votes)`];
      const rt = (omdb.Ratings || []).find((r) => r.Source === "Rotten Tomatoes");
      if (rt) parts.push(`RT ${rt.Value}`);
      if (omdb.Metascore && omdb.Metascore !== "N/A") parts.push(`Metacritic ${omdb.Metascore}/100`);
      qualityEl.textContent = "🎯 " + parts.join(" · ");
      qualityEl.className = "quality quality-reliable";
      qualityEl.hidden = false;
      return;
    }
  }

  const awards = await fetchWikidataAwards(imdbId);
  if (awards.length) {
    qualityEl.textContent = "🏆 " + awards.join(", ");
    qualityEl.className = "quality quality-indirect";
    qualityEl.hidden = false;
    return;
  }

  qualityEl.textContent = "ℹ️ Pas assez de données pour évaluer la qualité";
  qualityEl.className = "quality quality-unknown";
  qualityEl.hidden = false;
}

// Les pays de la carte sont connus (ou introuvables) : on peut décider de
// l'afficher ou non.
function markDetailsReady(card) {
  card.dataset.detailsReady = "1";
  refreshCardVisibility(card.closest("#results") ? "results" : "libraryResults");
  if (card.closest("#results")) continueAfterBans();
}

async function enrichCard(card, id, mediaType, existingOverview) {
  try {
    const data = await getDetails(id, mediaType);

    // Met à jour la date, la note et les pays avec les détails plus complets
    if (data.release_date || data.first_air_date) {
      card.dataset.date = data.release_date || data.first_air_date;
    }
    if (typeof data.vote_average === "number") {
      card.dataset.note = String(data.vote_average);
      // La note affichée doit toujours correspondre à celle utilisée pour le
      // tri (dataset.note) : sinon le classement paraît faux à l'oeil, même
      // s'il est en réalité correct — l'endpoint détail (utilisé ici) peut
      // légèrement différer de l'endpoint recherche/discover (figé au rendu
      // initial de la carte).
      const noteEl = card.querySelector(".note-value");
      if (noteEl) noteEl.textContent = data.vote_average.toFixed(1);
    }
    if (data.production_countries && data.production_countries.length) {
      card.dataset.countries = data.production_countries.map((c) => c.iso_3166_1).join(",");
    } else if (data.origin_country && data.origin_country.length) {
      card.dataset.countries = data.origin_country.join(",");
    }
    markDetailsReady(card);

    // Affiche le pays de production avec son drapeau (SVG de flagcdn.com)
    let countryText = "";
    if (data.production_countries && data.production_countries.length) {
      countryText = data.production_countries.map((c) => {
        const flagHtml = getFlagImg(c.iso_3166_1);
        return flagHtml ? `${flagHtml}${escapeHtml(c.name)}` : escapeHtml(c.name);
      }).join(", ");
    } else if (data.origin_country && data.origin_country.length) {
      const countryNames = {
        "US": "États-Unis",
        "FR": "France",
        "BE": "Belgique",
        "GB": "Royaume-Uni",
        "JP": "Japon",
        "KR": "Corée du Sud",
        "IN": "Inde",
        "ES": "Espagne",
        "IT": "Italie",
        "DE": "Allemagne",
        "CA": "Canada",
        "AU": "Australie",
      };
      countryText = data.origin_country.map((code) => {
        const flagHtml = getFlagImg(code);
        const name = countryNames[code] || code;
        return flagHtml ? `${flagHtml}${escapeHtml(name)}` : escapeHtml(name);
      }).join(", ");
    }
    if (countryText) {
      const countryEl = card.querySelector(".country-meta");
      if (countryEl) {
        countryEl.innerHTML = " · " + countryText;
      }
    }

    // Mise à jour du titre original / traduit si absent (rétrocompatibilité bibliothèque)
    const origTitle = data.original_title || data.original_name;
    const transTitle = data.title || data.name;
    if (origTitle) {
      const h3 = card.querySelector(".card-header h3");
      if (h3) {
        let newTitleHTML = escapeHtml(origTitle);
        if (transTitle && transTitle !== origTitle) {
          newTitleHTML += ` <span class="translated-title">(${escapeHtml(transTitle)})</span>`;
        }
        h3.innerHTML = newTitleHTML;
      }
    }

    let overview = existingOverview || data.overview;
    let isTranslated = false;
    if (!overview) {
      try {
        const dataEn = await getDetailsEnglish(id, mediaType);
        if (dataEn && dataEn.overview) {
          overview = await translateToFrench(dataEn.overview);
          isTranslated = true;
        }
      } catch (e) {
        // pas grave
      }
    }
    if (overview) {
      const overviewEl = card.querySelector(".overview");
      if (overviewEl) {
        overviewEl.textContent = overview;
        if (isTranslated) {
          overviewEl.title = "Traduit automatiquement de l'anglais";
          overviewEl.style.fontStyle = "italic";
        }
      }
    }

    const chipsEl = card.querySelector(".genre-chips");
    if (data.genres && data.genres.length) {
      card.dataset.genres = data.genres.map((g) => g.id).join(",");
      if (chipsEl && !chipsEl.children.length) {
        chipsEl.innerHTML = data.genres
          .map((g) => `<span class="genre-chip">${escapeHtml(g.name)}</span>`)
          .join("");
      }
      refreshCardVisibility(card.closest("#results") ? "results" : "libraryResults");
    }

    if (!card.dataset.lang && data.original_language) {
      card.dataset.lang = data.original_language;
      refreshCardVisibility(card.closest("#results") ? "results" : "libraryResults");
    }

    const cast = (data.credits && data.credits.cast) || [];
    if (cast.length) {
      const actorsEl = card.querySelector(".actors");
      if (actorsEl) {
        actorsEl.innerHTML = "Avec : " + cast.slice(0, 4).map((c) => {
          if (c.id) {
            return `<a href="#" class="actor-link" data-actor-id="${c.id}" data-actor-name="${escapeHtml(c.name)}">${escapeHtml(c.name)}</a>`;
          } else {
            const fallbackUrl = c.name ? `https://www.allocine.fr/recherche/?q=${encodeURIComponent(c.name)}` : "#";
            return `<a href="${fallbackUrl}" target="_blank" rel="noopener" class="actor-link">${escapeHtml(c.name)}</a>`;
          }
        }).join(", ");

        actorsEl.querySelectorAll(".actor-link[data-actor-id]").forEach((link) => {
          link.addEventListener("click", (e) => {
            e.preventDefault();
            toggleActorBand(card, link.dataset.actorId, link.dataset.actorName);
          });
        });
        actorsEl.hidden = false;
      }
    }

    // Configure the trailer link under the cover
    const trailerLink = card.querySelector(".btn-trailer-link");
    if (trailerLink) {
      const videos = (data.videos && data.videos.results) || [];
      const youtubeVideos = videos.filter((v) => v.site === "YouTube");
      const candidates = [
        ...youtubeVideos.filter((v) => v.type === "Trailer"),
        ...youtubeVideos.filter((v) => v.type === "Teaser"),
        ...youtubeVideos.filter((v) => v.type !== "Trailer" && v.type !== "Teaser"),
      ];
      
      let trailerUrl = "";
      if (candidates.length) {
        trailerUrl = `https://www.youtube.com/watch?v=${candidates[0].key}`;
      } else {
        const imdbId = data.imdb_id || (data.external_ids && data.external_ids.imdb_id);
        if (imdbId) {
          trailerUrl = `https://www.imdb.com/title/${imdbId}/`;
        }
      }
      
      if (trailerUrl) {
        trailerLink.href = trailerUrl;
        trailerLink.hidden = false;
      } else {
        trailerLink.hidden = true;
      }
    }

    const sideMedia = card.querySelector(".side-media");
    if (sideMedia) {
      sideMedia.innerHTML = "";
      
      const backdrops = [];
      if (data.images && data.images.backdrops && data.images.backdrops.length > 0) {
        data.images.backdrops.slice(0, 3).forEach(img => {
          if (img.file_path) backdrops.push(img.file_path);
        });
      }
      
      if (backdrops.length < 3 && data.backdrop_path && !backdrops.includes(data.backdrop_path)) {
        backdrops.unshift(data.backdrop_path);
      }
      
      if (backdrops.length > 0) {
        const uniqueBackdrops = [...new Set(backdrops)].slice(0, 3);
        sideMedia.innerHTML = uniqueBackdrops
          .map(path => `<img src="${BACKDROP_BASE}${path}" alt="" loading="lazy">`)
          .join("");
      }
    }

    await enrichQuality(card, data);
  } catch (e) {
    // pas grave si l'enrichissement (acteurs/bande-annonce) échoue
    if (!card.dataset.detailsReady) markDetailsReady(card);
  }
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str || "";
  return div.innerHTML;
}

function getFlagImg(countryCode) {
  if (typeof countryCode !== "string" || countryCode.length !== 2) return "";
  const code = countryCode.toLowerCase();
  const c1 = code.charCodeAt(0);
  const c2 = code.charCodeAt(1);
  // S'assurer que ce sont bien des lettres a-z pour des URLs valides
  if (c1 < 97 || c1 > 122 || c2 < 97 || c2 > 122) return "";
  return `<img src="https://flagcdn.com/${code}.svg" class="country-flag" alt="" style="width: 1.1rem; height: auto; vertical-align: middle; margin-right: 0.25rem; border-radius: 2px; box-shadow: 0 1px 2px rgba(0,0,0,0.3); display: inline-block;">`;
}

// ---------- UI générale ----------
// kind : "" (neutre), "success" (vert) ou "error" (rouge, reste affiché).
function toast(msg, kind = "") {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = "show" + (kind ? " toast-" + kind : "");
  clearTimeout(toast._t);
  if (kind !== "error") toast._t = setTimeout(() => el.classList.remove("show"), kind === "success" ? 3500 : 2500);
}

// Message d'erreur qui reste affiché jusqu'à ce que l'utilisateur le ferme ou
// clique sur l'action proposée.
function toastError(msg, actionLabel, action) {
  toast(msg, "error");
  const el = document.getElementById("toast");
  if (actionLabel) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-action";
    btn.textContent = actionLabel;
    btn.addEventListener("click", () => {
      el.classList.remove("show");
      action();
    });
    el.appendChild(btn);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "toast-close";
  close.setAttribute("aria-label", "Fermer");
  close.textContent = "×";
  close.addEventListener("click", () => el.classList.remove("show"));
  el.appendChild(close);
}

// État du fichier de la bibliothèque, affiché à trois endroits : la barre des
// onglets (toujours visible), l'onglet bibliothèque et les paramètres.
// state : "ok", "warn" (autorisation à renouveler), "error", "off" (aucun fichier)
// ou "unsupported" (navigateur sans accès aux fichiers).
let fileState = "off";
const FILE_STATE_ICON = { ok: "🟢", warn: "🟠", error: "🔴", off: "🔴", unsupported: "⚪" };

function setFileStatus(msg, state = fileState) {
  fileState = state;
  const icon = FILE_STATE_ICON[state] || "";
  const status = document.getElementById("fileStatus");
  status.textContent = icon + " " + msg;
  status.className = "file-status-line state-" + state;
  const settingsStatus = document.getElementById("settingsFileStatus");
  if (settingsStatus) {
    settingsStatus.textContent = icon + " " + msg;
    settingsStatus.className = "file-status-line state-" + state;
  }
  const indicator = document.getElementById("fileIndicator");
  if (indicator) {
    const name = libraryHandle ? libraryHandle.name : "";
    indicator.textContent =
      state === "ok" ? `🟢 ${name}` :
      state === "warn" ? `🟠 ${name} — Reconnecter` :
      state === "error" ? "🔴 Fichier inaccessible — Reconnecter" :
      state === "unsupported" ? "⚪ Navigateur uniquement" :
      "🔴 Non connecté";
    indicator.title = msg;
    indicator.className = "file-indicator state-" + state;
  }
  updateFileBanner();
}

// Bandeau de premier lancement : proposer de créer (ou connecter) un fichier
// cine-liste.json tant qu'aucun fichier n'est lié. Un clic est nécessaire :
// les sélecteurs de fichier du navigateur exigent un geste de l'utilisateur.
function updateFileBanner() {
  const banner = document.getElementById("fileBanner");
  let dismissed = false;
  try {
    dismissed = localStorage.getItem("cine_file_banner_dismissed") === "1";
  } catch (e) {}
  banner.hidden = !("showOpenFilePicker" in window) || Boolean(libraryHandle) || dismissed;
}

document.getElementById("bannerNewFile").addEventListener("click", () => document.getElementById("newFile").click());
document.getElementById("bannerConnectFile").addEventListener("click", () => document.getElementById("connectFile").click());
document.getElementById("bannerDismiss").addEventListener("click", () => {
  try {
    localStorage.setItem("cine_file_banner_dismissed", "1");
  } catch (e) {}
  updateFileBanner();
});

// Indicateur de la barre des onglets : un clic renouvelle l'autorisation si elle
// a expiré, sinon ouvre les paramètres sur la section du fichier.
document.getElementById("fileIndicator").addEventListener("click", async () => {
  if (fileState === "warn" && libraryHandle) {
    await loadLibrary(true);
    if (fileState === "ok") toast("✅ Connecté à " + libraryHandle.name, "success");
    return;
  }
  openSettings({ focusFile: true });
});

// Les onglets restent collés juste sous le bandeau des filtres (lui-même fixe) :
// leur position dépend de la hauteur de ce bandeau, qui varie avec la largeur.
const filtersBarEl = document.getElementById("filtersBar");
new ResizeObserver(() => {
  document.documentElement.style.setProperty("--filters-h", filtersBarEl.offsetHeight + "px");
}).observe(filtersBarEl);

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById(tab.dataset.tab + "Tab").classList.add("active");
    if (tab.dataset.tab === "library") {
      loadLibrary(true);
    }
  });
});

document.getElementById("filters").addEventListener("submit", (e) => {
  e.preventDefault();
  search(1);
});
function loadFilters() {
  try {
    return JSON.parse(localStorage.getItem("cineFilters")) || null;
  } catch (e) {
    return null;
  }
}

// Tri des résultats : par date (le plus récent d'abord) par défaut, ou par note.
// Le bouton « Note » fait défiler : meilleures notes, moins bonnes, retour à la date.
let sortBy = "date";
let sortDir = "desc";

function setSort(by, dir) {
  sortBy = by === "note" ? "note" : "date";
  sortDir = sortBy === "note" && dir === "asc" ? "asc" : "desc";
  const btn = document.getElementById("sortNoteBtn");
  const active = sortBy === "note";
  btn.classList.toggle("active", active);
  btn.setAttribute("aria-pressed", String(active));
  btn.textContent = !active ? "⭐ Trier par note" : sortDir === "desc" ? "⭐ Note ↓" : "⭐ Note ↑";
  btn.title = !active
    ? "Classer par note, les meilleures d'abord"
    : sortDir === "desc"
      ? "Meilleures notes d'abord. Cliquer pour les moins bonnes d'abord"
      : "Moins bonnes notes d'abord. Cliquer pour revenir au tri par date";
}

// Tri de la bibliothèque : « critère-sens ». Le menu ne change que la
// bibliothèque ; le bouton « Note » s'applique aussi à elle, puis lui rend son
// dernier tri par date.
const LIBRARY_SORTS = ["date-desc", "date-asc", "added-desc", "added-asc", "note-desc", "note-asc"];
let librarySort = "date-desc";
let libraryDateSort = "date-desc";

function setLibrarySort(value) {
  librarySort = LIBRARY_SORTS.includes(value) ? value : "date-desc";
  if (!librarySort.startsWith("note")) libraryDateSort = librarySort;
  document.getElementById("librarySort").value = librarySort;
}

// Enregistre un réglage dans le navigateur. Un échec (stockage plein ou bloqué)
// est signalé, au lieu de laisser croire que le choix est conservé.
function saveSetting(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    toastError("⚠️ Réglage non enregistré : le stockage du navigateur est plein ou bloqué.");
    return;
  }
  requestDurableStorage();
}

// Demande au navigateur de ne pas effacer les données du site quand il manque
// de place. Une seule fois par visite : Firefox pose la question à l'utilisateur.
let durableStorageAsked = false;
async function requestDurableStorage() {
  if (durableStorageAsked || !navigator.storage?.persist) return;
  durableStorageAsked = true;
  try {
    if (!(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch (e) {}
}

// Seuls les genres exclus, la note minimale et les tris sont repris à
// l'ouverture suivante. Films/Séries, pays et période repartent toujours de
// leurs valeurs par défaut (voir init()). On n'écrit que ce qui vient de
// changer : le reste a pu être modifié dans un autre onglet.
function saveFilters(changes) {
  saveSetting("cineFilters", { ...loadFilters(), ...changes });
}

function restoreFilters() {
  const saved = loadFilters() || {};
  setSort(saved.sortBy, saved.sortDir);
  setLibrarySort(saved.librarySort || `${sortBy}-${sortDir}`);
  setSelectedGenreIds(Array.isArray(saved.excludedGenreIds) ? saved.excludedGenreIds : []);
  document.getElementById("noteMin").value = saved.noteMin || "";
}

// Genres exclus ou pays bannis modifiés dans un autre onglet : on les reprend
// ici, pour que cet onglet ne réécrive pas l'ancienne liste par-dessus.
window.addEventListener("storage", (e) => {
  if (e.key === "cineFilters") {
    setSelectedGenreIds(loadFilters()?.excludedGenreIds || []);
  } else if (e.key === BANNED_COUNTRIES_KEY) {
    bannedCountries = loadBannedCountries();
    renderBannedCountries();
  } else {
    return;
  }
  refreshCardVisibility("results");
  continueAfterBans();
});

document.querySelectorAll("[data-media-type] .segmented-btn").forEach((btn) =>
  btn.addEventListener("click", async () => {
    if (btn.classList.contains("active")) return;
    setMediaType(btn.dataset.value);
    await populateGenres();
    search(1);
  })
);

document.getElementById("sortNoteBtn").addEventListener("click", () => {
  if (sortBy !== "note") setSort("note", "desc");
  else if (sortDir === "desc") setSort("note", "asc");
  else setSort("date", "desc");
  setLibrarySort(sortBy === "note" ? `note-${sortDir}` : libraryDateSort);
  saveFilters({ sortBy, sortDir, librarySort });
  search(1);
  refreshCardVisibility("libraryResults");
});

document.getElementById("librarySort").addEventListener("change", (e) => {
  setLibrarySort(e.target.value);
  saveFilters({ librarySort });
  refreshCardVisibility("libraryResults");
});

document.querySelectorAll(".quick-country-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const code = btn.dataset.code;
    if (activeQuickCountry === code) {
      activeQuickCountry = null;
    } else {
      activeQuickCountry = code;
    }
    updateQuickCountriesUI();
    search(1);
    refreshCardVisibility("libraryResults");
  });
});

function updateQuickCountriesUI() {
  document.querySelectorAll(".quick-country-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.code === activeQuickCountry);
  });
  updateOriginDateSummary();
}

// ---------- bandeau « Pays et dates » (masqué à chaque ouverture) ----------
function formatSelectedPeriod() {
  if (periodUnlimited) return "Toutes les dates";
  if (periodCustom) {
    const { from, to } = periodCustom;
    return from === to ? String(from) : `${from}-${to}`;
  }
  const first = dateBreakpoints[periodMinIdx];
  const last = dateBreakpoints[periodMaxIdx];
  if (!first || !last) return "";
  // Années entières : « 2026 » ou « 2024-2026 » plutôt que « S1 2026 – S2 2026 »
  if (first.getMonth() < 6 && last.getMonth() >= 6) {
    const from = first.getFullYear();
    const to = last.getFullYear();
    return from === to ? String(from) : `${from}-${to}`;
  }
  const start = formatStartBreakpoint(periodMinIdx);
  return periodMinIdx === periodMaxIdx ? start : `${start} – ${formatStartBreakpoint(periodMaxIdx)}`;
}

// Le bouton rappelle les choix en cours, visibles même bandeau masqué.
function updateOriginDateSummary() {
  const countryBtn = document.querySelector(".quick-country-btn.active");
  const country = countryBtn ? countryBtn.querySelector("span").textContent : "Tous pays";
  const period = formatSelectedPeriod();
  document.getElementById("originDateSummary").textContent = period ? `${country} · ${period}` : country;
  document.getElementById("originDateBtn").classList.toggle("active", Boolean(countryBtn));
}

document.getElementById("originDateBtn").addEventListener("click", (e) => {
  const panel = document.getElementById("originDatePanel");
  panel.hidden = !panel.hidden;
  e.currentTarget.setAttribute("aria-expanded", String(!panel.hidden));
  // La frise n'a pas pu défiler jusqu'à la sélection tant qu'elle était masquée.
  if (!panel.hidden) renderPeriodCells();
});

function cardMatchesQuickCountry(card, activeCountryCode) {
  if (card.dataset.countries) {
    const countries = card.dataset.countries.split(",").filter(Boolean);
    if (countries.length > 0) {
      return countries.includes(activeCountryCode);
    }
  }
  // Repli sur le code langue originale uniquement si les détails de pays ne sont pas encore chargés
  const lang = card.dataset.lang;
  const langMap = {
    "FR": ["fr"],
    "BE": ["fr", "nl"],
    "GB": ["en"],
    "ES": ["es"],
    "IT": ["it"],
    "DE": ["de"],
    "US": ["en"],
    "CN": ["zh", "cn"],
    "JP": ["ja"],
    "KR": ["ko"],
    "CA": ["en", "fr"],
    "DK": ["da"],
    "SE": ["sv"],
    "IN": ["hi", "ta", "te", "pa", "bn", "ml", "mr", "kn", "gu", "or", "as"],
    "AU": ["en"],
    "BR": ["pt"]
  };
  const allowedLangs = langMap[activeCountryCode] || [];
  return allowedLangs.includes(lang);
}
// Liste des genres dans ⚙️ Paramètres : un clic exclut ou réautorise le genre,
// appliqué tout de suite aux résultats et mémorisé.
function toggleGenreOption(option) {
  const id = option.dataset.id;
  if (excludedGenres.has(id)) excludedGenres.delete(id);
  else excludedGenres.add(id);
  renderGenreStates();
  saveFilters({ excludedGenreIds: getExcludedGenreIds() });
  search(1);
  refreshCardVisibility("libraryResults");
}
const genreMenu = document.getElementById("genreMenu");
genreMenu.addEventListener("click", (e) => {
  const option = e.target.closest(".genre-option");
  if (option) toggleGenreOption(option);
});
genreMenu.addEventListener("keydown", (e) => {
  const option = e.target.closest(".genre-option");
  if (option && (e.key === "Enter" || e.key === " ")) {
    e.preventDefault();
    toggleGenreOption(option);
  }
});

// Liste des pays dans ⚙️ Paramètres : même principe que les genres, avec un
// champ de recherche et le rappel des pays bannis au-dessus de la liste.
let renderBannedCountries = () => {};
(function initBannedCountries() {
  const countries = buildCountryList();
  const list = document.getElementById("countryList");
  const input = document.getElementById("countrySearch");
  const chips = document.getElementById("bannedChips");
  const flag = (code) => (FORMER_COUNTRIES[code] ? "" : getFlagImg(code).replace("<img ", '<img loading="lazy" '));

  list.innerHTML = countries
    .map(
      ({ code, name }) => `
      <div class="genre-option" data-code="${code}" role="button" tabindex="0">
        <span>${flag(code)}${escapeHtml(name)}</span>
        <span class="genre-option-toggle" aria-hidden="true"></span>
      </div>`
    )
    .join("");
  const options = [...list.querySelectorAll(".genre-option")];

  function render() {
    options.forEach((el) => {
      const banned = bannedCountries.has(el.dataset.code);
      el.dataset.state = banned ? "excluded" : "admitted";
      el.setAttribute("aria-pressed", String(banned));
    });
    const banned = countries.filter((c) => bannedCountries.has(c.code));
    chips.hidden = !banned.length;
    chips.innerHTML =
      banned
        .map(
          ({ code, name }) =>
            `<button type="button" class="banned-chip" data-code="${code}" title="Réautoriser">${escapeHtml(name)} ✕</button>`
        )
        .join("") +
      (banned.length > 1 ? '<button type="button" class="banned-chip banned-clear" data-clear>Tout réautoriser</button>' : "");
    // Le drapeau d'un pays banni n'a plus d'utilité dans la barre rapide.
    document.querySelectorAll(".quick-country-btn").forEach((btn) => {
      btn.hidden = bannedCountries.has(btn.dataset.code);
    });
  }

  function apply(next) {
    bannedCountries = next;
    saveSetting(BANNED_COUNTRIES_KEY, [...next]);
    render();
    if (!TMDB_API_KEY) return;
    if (activeQuickCountry && next.has(activeQuickCountry)) {
      activeQuickCountry = null;
      updateQuickCountriesUI();
      refreshCardVisibility("libraryResults");
      search(1);
      return;
    }
    emptyPagesLoaded = 0;
    refreshCardVisibility("results");
    continueAfterBans();
  }

  function toggle(code) {
    const next = new Set(bannedCountries);
    if (!next.delete(code)) next.add(code);
    apply(next);
  }

  function filterList() {
    const query = normalizeCountry(input.value);
    let found = 0;
    options.forEach((el, i) => {
      const { code, search: text } = countries[i];
      const match = text.includes(query) || code.toLowerCase() === query;
      el.hidden = !match;
      if (match) found++;
    });
    document.getElementById("countryNoMatch").hidden = found > 0;
    list.scrollTop = 0;
  }

  input.addEventListener("input", filterList);
  list.addEventListener("click", (e) => {
    const option = e.target.closest(".genre-option");
    if (option) toggle(option.dataset.code);
  });
  list.addEventListener("keydown", (e) => {
    const option = e.target.closest(".genre-option");
    if (option && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      toggle(option.dataset.code);
    }
  });
  chips.addEventListener("click", (e) => {
    const chip = e.target.closest(".banned-chip");
    if (!chip) return;
    if ("clear" in chip.dataset) apply(new Set());
    else toggle(chip.dataset.code);
  });
  document.getElementById("bannedNoticeMore").addEventListener("click", () => {
    emptyPagesLoaded = 0;
    continueAfterBans();
  });
  renderBannedCountries = render;
  render();
})();

document.getElementById("noteMin").addEventListener("change", (e) => {
  saveFilters({ noteMin: e.target.value });
  search(1);
});
// Les listeners de période sont gérés directement dans renderPeriodCells()

let titleSearchTimeout = null;
document.getElementById("titleFilter").addEventListener("input", () => {
  clearTimeout(titleSearchTimeout);
  titleSearchTimeout = setTimeout(() => {
    search(1);
  }, 400);
});
document.getElementById("libraryTitleFilter").addEventListener("input", () =>
  refreshCardVisibility("libraryResults")
);
new IntersectionObserver(
  (entries) => {
    if (bannedCountries.size) {
      if (entries[0].isIntersecting) continueAfterBans();
    } else if (entries[0].isIntersecting && hasMorePages && !isLoadingMore) {
      search(currentPage + 1);
    }
  },
  { rootMargin: "400px" }
).observe(document.getElementById("scrollSentinel"));

// Connecter un fichier existant (bibliothèque, paramètres, bandeau).
// Confirme la connexion à l'utilisateur ; retourne true si elle a réussi.
async function connectExistingFile() {
  let handle;
  try {
    [handle] = await window.showOpenFilePicker({
      types: [{ description: "Bibliothèque Ciné", accept: { "application/json": [".json"] } }],
    });
  } catch (err) {
    if (err.name !== "AbortError") toastError("Erreur : " + err.message);
    return false;
  }
  try {
    const perm = await handle.requestPermission({ mode: "readwrite" });
    if (perm !== "granted") {
      toastError("⚠️ Autorisation d'écriture refusée : le fichier n'est pas connecté.");
      return false;
    }
    const text = await (await handle.getFile()).text();
    if (text.trim()) {
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error("format inattendu");
    }
  } catch (err) {
    toastError(`⚠️ ${handle.name} n'est pas un fichier de bibliothèque valide : il n'a pas été connecté.`);
    return false;
  }
  libraryHandle = handle;
  await idbSet("libraryHandle", handle);
  await loadLibraryFromHandle();
  const hadPending = getPendingKeys().size > 0;
  await flushPendingToFile();
  setFileStatus("Connecté : " + handle.name, "ok");
  renderLibrary();
  updateLibCount();
  refreshLibraryBadges();
  if (!hadPending) toast(`✅ Connecté à ${handle.name} (${library.length} film(s))`, "success");
  return true;
}

// Créer un nouveau fichier et y verser la bibliothèque actuelle.
async function createNewFile() {
  let handle;
  try {
    handle = await window.showSaveFilePicker({
      suggestedName: "cine-liste.json",
      types: [{ description: "Bibliothèque Ciné", accept: { "application/json": [".json"] } }],
    });
  } catch (err) {
    if (err.name !== "AbortError") toastError("Erreur : " + err.message);
    return false;
  }
  libraryHandle = handle;
  await idbSet("libraryHandle", handle);
  const result = await saveLibraryToHandle();
  renderLibrary();
  updateLibCount();
  if (!result.ok) {
    toastError(`⚠️ Impossible de créer ${handle.name} : ${result.error}.`);
    return false;
  }
  localStorage.setItem("cineLibraryCache", JSON.stringify(library));
  toast(`✅ Nouveau fichier ${handle.name} créé et connecté (${library.length} film(s))`, "success");
  return true;
}

document.getElementById("connectFile").addEventListener("click", connectExistingFile);
document.getElementById("newFile").addEventListener("click", createNewFile);

// "Sauvegarder ma sélection" : verse les films du navigateur dans cine-liste.json
// SANS écraser ce que le fichier contient déjà (fusion par media_type + id).
// Le fichier est choisi une fois (existant ou nouveau), puis reste connecté.
// Sans File System Access API (Firefox, Safari) : repli par téléchargement.
document.getElementById("exportFile").addEventListener("click", async () => {
  if (!("showSaveFilePicker" in window)) {
    const blob = new Blob([JSON.stringify(library, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "cine-liste.json";
    a.click();
    URL.revokeObjectURL(url);
    return;
  }

  try {
    if (!libraryHandle) {
      libraryHandle = await window.showSaveFilePicker({
        suggestedName: "cine-liste.json",
        types: [{ description: "Bibliothèque Ciné", accept: { "application/json": [".json"] } }],
      });
      await idbSet("libraryHandle", libraryHandle);
    }
    const result = await saveLibraryToHandle();
    if (!result.ok) {
      toastError(`⚠️ Sauvegarde impossible : ${result.error}.`, "Reconnecter", () => openSettings({ focusFile: true }));
      return;
    }
    localStorage.setItem("cineLibraryCache", JSON.stringify(library));
    renderLibrary();
    updateLibCount();
    refreshLibraryBadges();
    const parts = [];
    if (result.added) parts.push(`${result.added} film(s) ajouté(s)`);
    if (result.removed) parts.push(`${result.removed} film(s) retiré(s)`);
    toast("✅ " + (parts.length ? parts.join(", ") : "Aucun changement") + " dans " + libraryHandle.name, "success");
  } catch (err) {
    if (err.name !== "AbortError") toast("Erreur : " + err.message);
  }
});

document.getElementById("importFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const imported = JSON.parse(text);
    if (!Array.isArray(imported)) throw new Error("format inattendu");
    // L'import remplace la bibliothèque : ce qui n'est plus dans la liste doit
    // aussi disparaître du fichier lié.
    const importedKeys = new Set(imported.map(libKey));
    const deleted = new Set([...getDeletedKeys()].filter((key) => !importedKeys.has(key)));
    library.forEach((item) => {
      if (!importedKeys.has(libKey(item))) deleted.add(libKey(item));
    });
    setDeletedKeys(deleted);
    library = imported;
    await persistLibrary();
    renderLibrary();
    updateLibCount();
    toast("Bibliothèque importée");
  } catch (err) {
    toast("Fichier invalide");
  }
  e.target.value = "";
});

// ---------- Gestion Drag & Drop pour l'ordre des pays ----------
function restoreCountryOrder() {
  const container = document.getElementById("quickCountriesBar");
  if (!container) return;
  const savedOrder = localStorage.getItem("quickCountriesOrder");
  if (!savedOrder) return;
  try {
    const codes = JSON.parse(savedOrder);
    if (Array.isArray(codes)) {
      const btns = Array.from(container.querySelectorAll(".quick-country-btn"));
      const btnMap = new Map(btns.map((btn) => [btn.dataset.code, btn]));
      codes.forEach((code) => {
        const btn = btnMap.get(code);
        if (btn) {
          container.appendChild(btn);
          btnMap.delete(code);
        }
      });
      // Rajoute les éventuels boutons non enregistrés (au cas où)
      btnMap.forEach((btn) => {
        container.appendChild(btn);
      });
    }
  } catch (e) {
    console.error("Erreur lors de la restauration de l'ordre des pays :", e);
  }
}

function saveCountryOrder() {
  const container = document.getElementById("quickCountriesBar");
  if (!container) return;
  const codes = [...container.querySelectorAll(".quick-country-btn")].map((btn) => btn.dataset.code);
  localStorage.setItem("quickCountriesOrder", JSON.stringify(codes));
}

let draggedItem = null;

function initDragAndDrop() {
  const container = document.getElementById("quickCountriesBar");
  if (!container) return;
  const items = container.querySelectorAll(".quick-country-btn");
  
  items.forEach((item) => {
    item.setAttribute("draggable", "true");
    
    item.addEventListener("dragstart", (e) => {
      draggedItem = item;
      item.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", item.dataset.code);
    });
    
    item.addEventListener("dragend", () => {
      draggedItem = null;
      item.classList.remove("dragging");
      saveCountryOrder();
    });
    
    item.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      
      const rect = item.getBoundingClientRect();
      const next = (e.clientX - rect.left) > (rect.width / 2);
      
      if (item !== draggedItem) {
        container.insertBefore(draggedItem, next ? item.nextSibling : item);
      }
    });
  });
}

// ---------- init ----------
(async function init() {
  await loadEnv();
  // Avant tout chargement réseau : un clic pendant l'attente ne doit pas
  // partir de réglages vides (et les enregistrer à la place des vrais).
  restoreFilters();
  if (!TMDB_API_KEY) {
    // Premier lancement sans clé : la fenêtre des paramètres s'ouvre, et la
    // page se recharge d'elle-même une fois la clé enregistrée.
    initSettings();
    return;
  }
  // À chaque ouverture : Films, aucun pays, semestre précédent + semestre en
  // cours. Genres exclus, note minimale et tri reprennent le dernier choix ;
  // au tout premier lancement, aucun filtre (ni note, ni genre exclu).
  setMediaType("movie");
  restoreCountryOrder();
  initDragAndDrop();
  await populateGenres();
  initDateRange();
  activeQuickCountry = null;
  updateQuickCountriesUI();
  
  await initLibrary();
  initSettings();
  search(1);
})();

// Ouvre la fenêtre des paramètres (définie dans initSettings).
let openSettings = () => {};

function initSettings() {
  const settingsBtn = document.getElementById("settingsBtn");
  const settingsModal = document.getElementById("settingsModal");
  const closeSettingsBtn = document.getElementById("closeSettingsBtn");
  const saveSettingsBtn = document.getElementById("saveSettingsBtn");
  const tmdbKeyInput = document.getElementById("tmdbKeyInput");
  const omdbKeyInput = document.getElementById("omdbKeyInput");
  const apiKeyNotice = document.getElementById("apiKeyNotice");

  if (!settingsBtn || !settingsModal) return;

  openSettings = function ({ focusFile = false } = {}) {
    tmdbKeyInput.value = TMDB_API_KEY;
    omdbKeyInput.value = OMDB_API_KEY;
    showKeysToggle.checked = false;
    tmdbKeyInput.type = omdbKeyInput.type = "password";
    apiKeyNotice.hidden = Boolean(TMDB_API_KEY);
    settingsModal.hidden = false;
    const fileSection = settingsModal.querySelector(".setting-file");
    fileSection.classList.toggle("highlight", focusFile);
    if (focusFile) fileSection.scrollIntoView({ block: "nearest" });
  };

  // Section "Fichier de la bibliothèque"
  const fileSupported = "showOpenFilePicker" in window;
  document.getElementById("settingsConnectFile").hidden = !fileSupported;
  document.getElementById("settingsNewFile").hidden = !fileSupported;
  document.getElementById("settingsConnectFile").addEventListener("click", connectExistingFile);
  document.getElementById("settingsNewFile").addEventListener("click", createNewFile);

  // Sans clé TMDB l'application ne peut rien afficher : la fenêtre s'ouvre
  // d'elle-même et ne peut pas être fermée tant qu'une clé n'est pas saisie.
  function closeSettings() {
    if (!TMDB_API_KEY) return;
    settingsModal.hidden = true;
  }

  // Les clés sont masquées par défaut ; la case permet de vérifier une saisie.
  const showKeysToggle = document.getElementById("showKeysToggle");
  showKeysToggle.addEventListener("change", () => {
    const type = showKeysToggle.checked ? "text" : "password";
    tmdbKeyInput.type = type;
    omdbKeyInput.type = type;
  });

  settingsBtn.addEventListener("click", () => openSettings());
  closeSettingsBtn.addEventListener("click", closeSettings);

  // Fermer en cliquant à l'extérieur de la modale
  settingsModal.addEventListener("click", (e) => {
    if (e.target === settingsModal) closeSettings();
  });

  if (!TMDB_API_KEY) openSettings();

  // Enregistrer
  saveSettingsBtn.addEventListener("click", () => {
    const newTmdb = tmdbKeyInput.value.trim();
    if (!newTmdb) {
      toast("La clé TMDB est obligatoire");
      return;
    }
    const keysChanged = newTmdb !== TMDB_API_KEY || omdbKeyInput.value.trim() !== OMDB_API_KEY;
    saveApiKeys(newTmdb, omdbKeyInput.value);

    // Les cartes déjà affichées ont été chargées avec l'ancienne clé.
    if (keysChanged) {
      location.reload();
      return;
    }
    settingsModal.hidden = true;
    toast("Paramètres enregistrés !");
  });
}

// ---------- Aide (bouton « ? ») ----------
// Indépendante du reste : elle fonctionne même sans clé TMDB, et peut s'ouvrir
// par-dessus les paramètres (lien « Comment l'obtenir ? »).
(function initHelp() {
  const helpBtn = document.getElementById("helpBtn");
  const helpModal = document.getElementById("helpModal");
  if (!helpBtn || !helpModal) return;
  const helpBody = helpModal.querySelector(".help-body");
  const createRow = document.getElementById("helpCreateFileRow");

  function goTo(sectionId) {
    const target = sectionId && document.getElementById(sectionId);
    if (target) target.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  function openHelp(sectionId) {
    // Le raccourci « Créer mon fichier » n'a de sens que si le navigateur sait
    // écrire dans un fichier, que l'app est prête et qu'aucun fichier n'est lié.
    createRow.hidden = !("showSaveFilePicker" in window) || !TMDB_API_KEY || Boolean(libraryHandle);
    helpModal.hidden = false;
    helpBody.scrollTop = 0;
    if (sectionId) goTo(sectionId);
  }

  function closeHelp() {
    helpModal.hidden = true;
  }

  helpBtn.addEventListener("click", () => openHelp());
  document.getElementById("closeHelpBtn").addEventListener("click", closeHelp);
  document.getElementById("helpOkBtn").addEventListener("click", closeHelp);
  helpModal.addEventListener("click", (e) => {
    if (e.target === helpModal) closeHelp();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !helpModal.hidden) closeHelp();
  });

  // Sommaire : défilement dans la fenêtre, sans toucher à l'adresse de la page.
  helpModal.querySelectorAll(".help-toc a").forEach((a) => {
    a.addEventListener("click", (e) => {
      e.preventDefault();
      goTo(a.getAttribute("href").slice(1));
    });
  });

  document.querySelectorAll("[data-open-help]").forEach((el) => {
    el.addEventListener("click", () => openHelp(el.dataset.openHelp));
  });

  document.getElementById("helpCreateFileBtn").addEventListener("click", async () => {
    if (await createNewFile()) {
      createRow.hidden = true;
      closeHelp();
    }
  });
})();
