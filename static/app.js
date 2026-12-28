"use strict";
(() => {
const $ = (s) => document.querySelector(s);
const PAGE = 60;
const SPRITE_FRAMES = 10;

const els = {
  search: $("#search"), sort: $("#sort"), grid: $("#grid"), sentinel: $("#sentinel"), empty: $("#empty"),
  status: $("#statusLine"), tagList: $("#tagList"), tagFilter: $("#tagFilter"), tagOptions: $("#tagOptions"),
  untaggedBtn: $("#untaggedBtn"), untaggedCount: $("#untaggedCount"), sidebar: $("#sidebar"),
  player: $("#player"), video: $("#video"), tcBar: $("#tcBar"),
  pTitle: $("#pTitle"), pFolder: $("#pFolder"), pMeta: $("#pMeta"), pTags: $("#pTags"), tagForm: $("#tagForm"),
  tagInput: $("#tagInput"), pDownload: $("#pDownload"),
  folderList: $("#folderList"), folderFilter: $("#folderFilter"),
  bulkBar: $("#bulkBar"), bulkCount: $("#bulkCount"), bulkTag: $("#bulkTag"), toast: $("#toast"),
};

const state = {
  q: "", sort: "added", seed: newSeed(), offset: 0, total: 0, items: [], byId: new Map(),
  loading: false, done: false, gen: 0,
  selecting: false, selected: new Set(), lastClicked: null,
  tags: [], untagged: 0,
  folders: [], expanded: new Set(store0("expanded", [])), tab: store0("tab", "tags"),
  cur: null, mode: "direct", tcOffset: 0, seekTarget: null, loop: false,
  status: null, knownCount: null,
};

function store0(k, d) { try { const v = localStorage.getItem("vidshelf." + k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } }
function newSeed() { return Math.floor(Math.random() * 3.9e9) + 1e6; }

// ---------- helpers ----------
async function api(path, opts = {}) {
  const init = { method: opts.method || "GET", headers: {} };
  if (opts.body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(opts.body); }
  const r = await fetch(path, init);
  let data = null;
  try { data = await r.json(); } catch (_) { /* empty */ }
  if (r.status === 401) { location.reload(); return new Promise(() => {}); }  // session ended: show login page
  if (!r.ok) throw new Error((data && data.error) || r.statusText);
  return data;
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function fmtDur(s) {
  if (s == null || !isFinite(s)) return "";
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}
function fmtSize(b) {
  if (!b) return "";
  const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(b < 10 && i ? 1 : 0)} ${u[i]}`;
}
const fmtDate = (t) => (t ? new Date(t * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "");
let toastTimer;
function toast(msg, ms = 3000) {
  els.toast.textContent = msg; els.toast.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (els.toast.hidden = true), ms);
}
const store = {
  get(k, d) { try { const v = localStorage.getItem("vidshelf." + k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem("vidshelf." + k, JSON.stringify(v)); } catch (_) { /* ignore */ } },
};
const baseName = (n) => n.replace(/(.)\.[^.\s]+$/, "$1");   // title without the file extension
const splitTags = (s) => s.split(",").map((t) => t.trim()).filter(Boolean);
const quoteTok = (t) => (/\s/.test(t) ? `"${t}"` : t);

// ---------- search tokens ----------
function tokens(q) { return (q.match(/-?(?:[^\s"]+:)?"[^"]*"|\S+/g) || []); }
function tokTag(t) {
  const neg = t.startsWith("-"); const s = neg ? t.slice(1) : t;
  const m = s.match(/^(?:#|tag:)(.+)$/i);
  return m ? { neg, name: m[1].replace(/^"|"$/g, "").toLowerCase() } : null;
}
function toggleTagInQuery(name, exclude) {
  let toks = tokens(state.q);
  const had = toks.find((t) => { const x = tokTag(t); return x && x.name === name; });
  toks = toks.filter((t) => { const x = tokTag(t); return !(x && x.name === name); });
  const hadSame = had && tokTag(had).neg === !!exclude;
  if (!hadSame) toks.push((exclude ? "-#" : "#") + name);
  setQuery(toks.join(" "));
}
function setQuery(q) {
  els.search.value = q; state.q = q.trim(); reset(); renderTags(); if (state.folders.length) renderFolders();
}

// ---------- hash state ----------
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  return { q: p.get("q") || "", sort: p.get("sort") || store.get("sort", "added"), v: p.get("v"), page: p.get("page") };
}
function writeHash() {
  const p = new URLSearchParams();
  if (state.q) p.set("q", state.q);
  if (state.sort !== "added") p.set("sort", state.sort);
  if (state.cur) p.set("v", state.cur.id);
  if (acct.open) p.set("page", "account");
  const h = p.toString();
  if (location.hash.slice(1) !== h) history.replaceState(null, "", h ? "#" + h : location.pathname);
}

// ---------- grid ----------
function reset() {
  state.gen++; state.offset = 0; state.items = []; state.byId.clear(); state.done = false; state.loading = false;
  if (state.sort === "random") state.seed = newSeed();
  els.grid.innerHTML = ""; els.empty.hidden = true;
  writeHash(); loadMore(); updateFilters();
}

async function loadMore() {
  if (state.loading || state.done) return;
  state.loading = true;
  const gen = state.gen;
  const params = new URLSearchParams({ q: state.q, sort: state.sort, offset: state.offset, limit: PAGE, seed: state.seed });
  try {
    const res = await api("/api/videos?" + params);
    if (gen !== state.gen) return;
    state.total = res.total;
    for (const v of res.items) { state.items.push(v); state.byId.set(v.id, v); }
    state.offset += res.items.length;
    if (res.items.length < PAGE) state.done = true;
    const frag = document.createDocumentFragment();
    res.items.forEach((v) => frag.appendChild(cardEl(v)));
    els.grid.appendChild(frag);
    renderStatus(); renderEmpty();
  } catch (e) {
    toast("Could not load videos: " + e.message);
    state.done = true;
  } finally {
    if (gen === state.gen) state.loading = false;
  }
  if (gen === state.gen && !state.done && nearBottom()) loadMore();
}
function nearBottom() { return els.sentinel.getBoundingClientRect().top < window.innerHeight + 1200; }
new IntersectionObserver((e) => { if (e[0].isIntersecting) loadMore(); }, { rootMargin: "1200px" }).observe(els.sentinel);

function renderEmpty() {
  if (state.items.length) { els.empty.hidden = true; return; }
  const st = state.status;
  let html;
  if (state.q) html = `<h3>Nothing matches “${esc(state.q)}”</h3><p>Try fewer words, or <a href="#" class="link-btn" id="clearQ">clear the search</a>.</p>`;
  else if (st && st.scanning) html = `<h3>Scanning your folders…</h3><p>Videos will show up here in a moment.</p>`;
  else html = `<h3>No videos yet</h3><p>VidShelf is watching: ${esc((st && st.roots || []).join(", "))}</p>`;
  els.empty.innerHTML = html; els.empty.hidden = false;
  const c = $("#clearQ"); if (c) c.onclick = (e) => { e.preventDefault(); setQuery(""); };
}

function cardInner(v) {
  const thumb = v.thumb
    ? `<img loading="lazy" decoding="async" src="${v.thumb}" alt="">`
    : `<div class="ph">${v.state === 2 ? "No preview" : '<span class="spin"></span>'}</div>`;
  return `<div class="thumb">${thumb}<div class="scrub"></div><div class="scrub-bar"></div>
      ${v.duration ? `<span class="dur">${fmtDur(v.duration)}</span>` : ""}
      ${v.views ? "" : '<span class="newdot" title="Not watched yet"></span>'}<span class="check">✓</span></div>
    <div class="cinfo"><div class="cname" title="${esc(v.rel)}">${esc(baseName(v.name))}</div>
      ${v.tags.length ? `<div class="ctags">${v.tags.map((t) => `<span class="chip">${esc(t)}</span>`).join("")}</div>` : ""}</div>`;
}
function cardEl(v) {
  const el = document.createElement("div");
  el.className = "card" + (state.selected.has(v.id) ? " selected" : "");
  el.dataset.id = v.id;
  el.innerHTML = cardInner(v);
  return el;
}
function refreshCard(v) {
  document.querySelectorAll(`.card[data-id="${v.id}"]`).forEach((el) => { el.innerHTML = cardInner(v); });   // grid and "Up next"
}

// clicks
els.grid.addEventListener("click", (e) => {
  if (Date.now() < ctx.mute) return;   // finger lifted after a long press
  const card = e.target.closest(".card"); if (!card) return;
  const id = +card.dataset.id;
  if (state.selecting || e.ctrlKey || e.metaKey || e.shiftKey) {
    if (!state.selecting) setSelecting(true);
    if (e.shiftKey && state.lastClicked != null) selectRange(state.lastClicked, id);
    else toggleSelect(id);
    state.lastClicked = id;
    return;
  }
  openPlayer(id);
});
const cardAreas = [els.grid, $("#upNext")];
// hover scrub through sprite
cardAreas.forEach((area) => area.addEventListener("mousemove", (e) => {
  if (document.body.classList.contains("marquee")) return;
  const thumb = e.target.closest(".thumb"); if (!thumb) return;
  const card = thumb.parentElement; const v = state.byId.get(+card.dataset.id);
  if (!v || !v.sprite) return;
  const r = thumb.getBoundingClientRect();
  const f = Math.min(0.999, Math.max(0, (e.clientX - r.left) / r.width));
  const idx = Math.floor(f * SPRITE_FRAMES);
  const s = thumb.querySelector(".scrub");
  if (!s.style.backgroundImage) { s.style.backgroundImage = `url("${v.sprite}")`; s.style.backgroundSize = `${SPRITE_FRAMES * 100}% 100%`; }
  s.style.backgroundPosition = `${(idx / (SPRITE_FRAMES - 1)) * 100}% 0`;
  thumb.querySelector(".scrub-bar").style.width = `${f * 100}%`;
  card.classList.add("scrubbing");
}));
cardAreas.forEach((area) => area.addEventListener("mouseout", (e) => {
  const card = e.target.closest(".card");
  if (card && !card.contains(e.relatedTarget)) card.classList.remove("scrubbing");
}));

// ---------- selection / bulk tagging ----------
function setSelecting(on) {
  state.selecting = on;
  document.body.classList.toggle("selecting", on);
  $("#selectBtn").classList.toggle("on", on);
  if (!on) { state.selected.clear(); els.grid.querySelectorAll(".card.selected").forEach((c) => c.classList.remove("selected")); }
  renderBulk();
}
function toggleSelect(id, force) {
  const on = force ?? !state.selected.has(id);
  on ? state.selected.add(id) : state.selected.delete(id);
  const el = els.grid.querySelector(`.card[data-id="${id}"]`); if (el) el.classList.toggle("selected", on);
  renderBulk();
}
function selectRange(a, b) {
  const ids = state.items.map((v) => v.id);
  let i = ids.indexOf(a), j = ids.indexOf(b);
  if (i < 0 || j < 0) return toggleSelect(b);
  if (i > j) [i, j] = [j, i];
  for (let k = i; k <= j; k++) toggleSelect(ids[k], true);
}
function renderBulk() {
  els.bulkBar.hidden = !state.selecting;
  const n = state.selected.size;
  els.bulkCount.textContent = `${n} selected`;
}
async function bulk(kind) {
  const tags = splitTags(els.bulkTag.value);
  if (!tags.length) { els.bulkTag.focus(); return toast("Type a tag first"); }
  if (!state.selected.size) return toast("Select some videos first");
  try {
    const res = await api("/api/bulk/tags", { method: "POST", body: { ids: [...state.selected], [kind]: tags } });
    for (const [id, t] of Object.entries(res.items)) { const v = state.byId.get(+id); if (v) { v.tags = t; refreshCard(v); } }
    toast(`${kind === "add" ? "Tagged" : "Untagged"} ${state.selected.size} video${state.selected.size === 1 ? "" : "s"}`);
    els.bulkTag.value = "";
    loadTags();
  } catch (e) { toast(e.message); }
}
$("#selectBtn").onclick = () => setSelecting(!state.selecting);
$("#bulkAdd").onclick = () => bulk("add");
$("#bulkRemove").onclick = () => bulk("remove");
$("#bulkAll").onclick = () => state.items.forEach((v) => toggleSelect(v.id, true));
$("#bulkNone").onclick = () => [...state.selected].forEach((id) => toggleSelect(id, false));
$("#bulkDone").onclick = () => setSelecting(false);
els.bulkTag.addEventListener("keydown", (e) => { if (e.key === "Enter") bulk("add"); });

// ---------- tags sidebar ----------
async function loadTags() {
  try {
    const res = await api("/api/tags");
    state.tags = res.tags; state.untagged = res.untagged;
    renderTags();
    els.tagOptions.innerHTML = res.tags.map((t) => `<option value="${esc(t.name)}">`).join("");
  } catch (e) { /* ignore */ }
}
function renderTags() {
  const f = els.tagFilter.value.trim().toLowerCase();
  const active = new Map();
  tokens(state.q).forEach((t) => { const x = tokTag(t); if (x) active.set(x.name, x.neg); });
  els.untaggedCount.textContent = state.untagged || "";
  els.untaggedBtn.classList.toggle("active", /(^|\s)is:untagged(\s|$)/.test(state.q));
  const list = state.tags.filter((t) => !f || t.name.includes(f));
  els.tagList.innerHTML = list.length
    ? list.map((t) => {
      const cls = active.has(t.name) ? (active.get(t.name) ? " excluded" : " active") : "";
      return `<li><button class="tagrow${cls}" data-tag="${esc(t.name)}"><span class="tname">${esc(t.name)}</span>
        <span class="count">${t.count}</span></button><button class="fmore" data-tag="${esc(t.name)}" title="More" aria-label="More for ${esc(t.name)}" aria-haspopup="menu">⋯</button></li>`;
    }).join("")
    : `<li class="side-hint">${state.tags.length ? "No tags match" : "No tags yet. Open a video and add some."}</li>`;
}
els.tagList.addEventListener("click", (e) => {
  const more = e.target.closest(".fmore");
  if (more) {
    if (Date.now() < ctx.mute) return;
    const r = more.getBoundingClientRect();
    return openMenu(r.left, r.bottom + 4, tagMenu(more.dataset.tag));
  }
  const row = e.target.closest(".tagrow"); if (!row) return;
  toggleTagInQuery(row.dataset.tag, e.shiftKey || e.altKey);
  closeSidebarMobile();
});
els.tagList.addEventListener("contextmenu", (e) => {
  const li = e.target.closest("li"), row = li && li.querySelector(".tagrow"); if (!row || e.shiftKey) return;
  e.preventDefault(); openMenu(e.clientX, e.clientY, tagMenu(row.dataset.tag));
});
function tagMenu(name) {
  const only = (tok) => () => { setQuery(tokens(state.q).filter((t) => !tokTag(t)).concat(tok).join(" ")); closeSidebarMobile(); };
  return [
    { label: "Show only this tag", run: only("#" + name) },
    { label: "Hide videos with this tag", run: only("-#" + name) },
    "-",
    { label: "Rename…", run: () => askRenameTag(name) },
    { label: "Delete tag…", danger: true, run: () => askDeleteTag(name) },
  ];
}
els.untaggedBtn.onclick = () => {
  const toks = tokens(state.q);
  const has = toks.includes("is:untagged");
  setQuery((has ? toks.filter((t) => t !== "is:untagged") : toks.filter((t) => !tokTag(t) || tokTag(t).neg).concat("is:untagged")).join(" "));
  closeSidebarMobile();
};
els.tagFilter.addEventListener("input", renderTags);
$("#sidebarToggle").onclick = () => { document.body.classList.toggle("side-open"); $("#backdrop").hidden = !document.body.classList.contains("side-open"); };
$("#backdrop").onclick = closeSidebarMobile;
function closeSidebarMobile() { document.body.classList.remove("side-open"); $("#backdrop").hidden = true; }

// ---------- sidebar tabs ----------
function setTab(tab) {
  state.tab = tab; store.set("tab", tab);
  document.querySelectorAll(".side-tab").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  $("#tabTags").hidden = tab !== "tags";
  $("#tabFolders").hidden = tab !== "folders";
  if (tab === "folders") loadFolders();
}
document.querySelectorAll(".side-tab").forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));

// ---------- folders ----------
async function loadFolders() {
  try {
    const res = await api("/api/folders");
    state.folders = res.folders;
    renderFolders();
  } catch (e) { toast("Could not load folders: " + e.message); }
}
const isUnder = (p, parent) => p !== parent && p.startsWith(parent.endsWith("/") ? parent : parent + "/");
function currentFolderTok() {
  const t = tokens(state.q).find((x) => /^(folder|in):/i.test(x));
  return t ? t.split(":").slice(1).join(":").replace(/^"|"$/g, "").replace(/^\/+|\/+$/g, "") : null;
}
function renderFolders() {
  const fs = state.folders;
  const f = els.folderFilter.value.trim().toLowerCase();
  const hasKids = new Set();
  fs.forEach((x, i) => { const n = fs[i + 1]; if (n && isUnder(n.path, x.path)) hasKids.add(x.path); });
  let visible;
  if (f) {
    // matching folders plus their ancestors, everything expanded
    const keep = new Set();
    fs.forEach((x) => {
      if (x.rel.toLowerCase().includes(f) || x.name.toLowerCase().includes(f)) {
        keep.add(x.path);
        fs.forEach((a) => { if (isUnder(x.path, a.path)) keep.add(a.path); });
      }
    });
    visible = fs.filter((x) => keep.has(x.path));
  } else {
    // hide anything below a collapsed folder (roots start expanded)
    const isOpen = (x) => x.depth === 0 ? !state.expanded.has("-" + x.path) : state.expanded.has(x.path);
    const closed = fs.filter((x) => hasKids.has(x.path) && !isOpen(x)).map((x) => x.path);
    visible = fs.filter((x) => !closed.some((c) => isUnder(x.path, c)));
    visible.forEach((x) => (x._open = isOpen(x)));
  }
  const cur = currentFolderTok();
  els.folderList.innerHTML = visible.length ? visible.map((x) => {
    const on = !x.hidden && !x.parent_hidden;
    const open = f ? true : x._open;
    const cls = ["frow", on ? "" : "off", x.depth === 0 ? "root" : "", cur != null && cur === x.rel && x.rel ? "current" : ""].join(" ");
    return `<li class="${cls}" style="--d:${x.depth}" data-path="${esc(x.path)}">
      <button class="caret ${hasKids.has(x.path) ? "" : "leaf"} ${open ? "open" : ""}" title="Expand / collapse">▶</button>
      <input type="checkbox" ${on ? "checked" : ""} ${x.parent_hidden ? 'disabled title="A parent folder is hidden"' : 'title="Show / hide this folder"'}>
      <button class="fname" title="${esc(x.rel || x.path)}">${esc(x.name)}</button>
      <span class="count">${x.count.toLocaleString()}</span><button class="fmore" title="More" aria-label="More for ${esc(x.name)}" aria-haspopup="menu">⋯</button></li>`;
  }).join("") : `<li class="side-hint">${fs.length ? "No folders match" : "No folders found yet"}</li>`;
  $("#foldersAll").hidden = !fs.some((x) => x.hidden);
}
els.folderList.addEventListener("click", (e) => {
  const li = e.target.closest(".frow"); if (!li) return;
  const x = state.folders.find((y) => y.path === li.dataset.path); if (!x) return;
  if (e.target.classList.contains("caret")) {
    const key = x.depth === 0 ? "-" + x.path : x.path;   // roots are open by default
    state.expanded.has(key) ? state.expanded.delete(key) : state.expanded.add(key);
    store.set("expanded", [...state.expanded]);
    renderFolders();
  } else if (e.target.classList.contains("fmore")) {
    if (Date.now() < ctx.mute) return;
    const r = e.target.getBoundingClientRect();
    openMenu(r.left, r.bottom + 4, folderMenu(x));
  } else if (e.target.classList.contains("fname")) {
    const toks = tokens(state.q).filter((t) => !/^(folder|in):/i.test(t));
    if (x.rel && currentFolderTok() !== x.rel) toks.push("folder:" + quoteTok(x.rel));
    setQuery(toks.join(" "));
    renderFolders();
    closeSidebarMobile();
  }
});
els.folderList.addEventListener("contextmenu", (e) => {
  const li = e.target.closest(".frow"); if (!li || e.shiftKey) return;
  e.preventDefault();
  const x = state.folders.find((y) => y.path === li.dataset.path);
  if (x) openMenu(e.clientX, e.clientY, folderMenu(x));
});
function folderMenu(x) {
  const on = !x.hidden && !x.parent_hidden;
  return [
    x.rel && { label: "Show only this folder", run: () => { setQuery(tokens(state.q).filter((t) => !/^(folder|in):/i.test(t)).concat("folder:" + quoteTok(x.rel)).join(" ")); closeSidebarMobile(); } },
    !x.parent_hidden && { label: on ? "Hide its videos" : "Show its videos", run: () => setFolderHidden({ path: x.path, hidden: on }) },
    { label: "Upload here…", run: () => { closeSidebarMobile(); up.want = x.path; openUpload(); } },
    "-",
    { label: "Rename…", run: () => (x.fixed ? toast("This folder's name comes from docker-compose.yml. Change the part after /media/ there.", 7000) : askRenameFolder(x)) },
  ].filter(Boolean);
}
els.folderList.addEventListener("change", async (e) => {
  if (e.target.type !== "checkbox") return;
  const li = e.target.closest(".frow");
  await setFolderHidden({ path: li.dataset.path, hidden: !e.target.checked });
});
async function setFolderHidden(body) {
  try {
    await api("/api/folders/hidden", { method: "POST", body });
    await loadFolders();
    state.knownCount = null;  // visible count changes on purpose; don't flag "library changed"
    reset(); loadTags(); pollStatus();
  } catch (err) { toast(err.message); loadFolders(); }
}
$("#foldersAll").onclick = () => setFolderHidden({ hidden: [] });
els.folderFilter.addEventListener("input", renderFolders);

// ---------- status ----------
function renderStatus() {
  $("#filterClose").textContent = `Show ${state.total.toLocaleString()} video${state.total === 1 ? "" : "s"}`;
  const st = state.status;
  const parts = [];
  parts.push(`<span><b>${state.total.toLocaleString()}</b> ${state.q ? "matching" : "videos"}${state.q && st ? ` of ${st.videos.toLocaleString()}` : ""}</span>`);
  if (st && !state.q) {
    if (st.seconds) parts.push(`<span>${st.seconds >= 36000 ? Math.round(st.seconds / 3600).toLocaleString() + " h" : fmtDur(st.seconds)} total</span>`);
    if (st.bytes) parts.push(`<span>${fmtSize(st.bytes)}</span>`);
  }
  if (st && st.hidden) parts.push(`<button class="link-btn" id="hiddenInfo" title="Manage in the Folders tab">${st.hidden.toLocaleString()} hidden in ${st.hidden_folders} folder${st.hidden_folders === 1 ? "" : "s"}</button>`);
  if (st && st.scanning) parts.push(`<span class="work"><span class="spin sm"></span>Scanning folders…</span>`);
  if (st && st.pending) parts.push(`<span class="work"><span class="spin sm"></span>Making thumbnails: ${st.pending.toLocaleString()} left</span>`);
  if (st && state.knownCount != null && st.videos !== state.knownCount && !st.scanning)
    parts.push(`<button class="link-btn" id="refreshBtn">Library changed, refresh</button>`);
  els.status.innerHTML = parts.join("");
  const rb = $("#refreshBtn"); if (rb) rb.onclick = () => { state.knownCount = st.videos; reset(); loadTags(); if (state.tab === "folders") loadFolders(); };
  const hi = $("#hiddenInfo"); if (hi) hi.onclick = () => { setTab("folders"); if (innerWidth <= 900) { document.body.classList.add("side-open"); $("#backdrop").hidden = false; } };
  $("#rescanBtn").classList.toggle("spinning", !!(st && st.scanning));
}
let statusTimer;
async function pollStatus() {
  clearTimeout(statusTimer);
  try {
    const prev = state.status;
    const st = await api("/api/status");
    state.status = st;
    if (state.knownCount == null && !st.scanning) state.knownCount = st.videos;
    // First scan just finished and we're showing nothing: load automatically.
    if (prev && prev.scanning && !st.scanning && (state.items.length === 0 || state.knownCount === 0)) {
      state.knownCount = st.videos; reset(); loadTags();
    }
    if (prev && prev.pending !== st.pending) refreshPendingThumbs();
    renderStatus();
    if (!state.items.length) renderEmpty();
  } catch (_) { /* server restarting? */ }
  const busy = state.status && (state.status.scanning || state.status.pending);
  statusTimer = setTimeout(pollStatus, busy ? 3000 : 30000);
}
async function refreshPendingThumbs() {
  const ids = state.items.filter((v) => !v.thumb && v.state !== 2).map((v) => v.id).slice(0, 500);
  if (!ids.length) return;
  try {
    const res = await api("/api/thumbs?ids=" + ids.join(","));
    for (const n of res.items) {
      const v = state.byId.get(n.id); if (!v) continue;
      Object.assign(v, n); refreshCard(v);
    }
  } catch (_) { /* ignore */ }
}
$("#rescanBtn").onclick = async () => {
  try {
    const r = await api("/api/rescan", { method: "POST" });
    toast(r.started ? "Rescanning folders…" : "A scan is already running");
    setTimeout(pollStatus, 500);
  } catch (e) { toast(e.message); }
};

// ---------- player ----------
async function openPlayer(id) {
  let v;
  try { v = await api("/api/videos/" + id); } catch (e) { return toast(e.message); }
  closeAccount();
  // a history entry of its own, so the browser's back button leads to the grid
  if (!state.cur && els.player.hidden && !openPlayer.first) history.pushState(null, "", location.href);
  openPlayer.first = false;
  state.cur = v;
  els.player.hidden = false;
  document.body.style.overflow = "hidden"; document.body.classList.add("watching");
  $("#watchCol").style.setProperty("--ar", v.width && v.height ? (v.width / v.height).toFixed(4) : "1.7778");
  els.player.scrollTop = 0; els.player.focus({ preventScroll: true });
  renderPlayerInfo(); renderUpNext(); mediaInfo();
  startPlayback(v.play, 0);
  writeHash();
  api(`/api/videos/${id}/view`, { method: "POST" }).then(() => {
    const it = state.byId.get(id); if (it && !it.views) { it.views = 1; refreshCard(it); }
  }).catch(() => {});
}
function closePlayer() {
  els.video.pause();
  clearTimeout(osc.seekTimer); state.seekTarget = null;
  els.video.removeAttribute("src"); els.video.load();
  els.player.hidden = true;
  document.body.style.overflow = ""; document.body.classList.remove("watching");
  upNext.replaceChildren();
  state.cur = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  writeHash();
}
function absTime() { if (state.seekTarget != null) return state.seekTarget; return state.mode === "transcode" ? state.tcOffset + (els.video.currentTime || 0) : (els.video.currentTime || 0); }

function startPlayback(mode, t, paused, from) {
  osc.token = null;
  const v = state.cur; if (!v) return;
  const vid = els.video;
  state.mode = mode; state.seekTarget = null; clearTimeout(osc.seekTimer);
  vid.onerror = null; vid.onloadedmetadata = null;
  if (mode === "direct") {
    els.tcBar.hidden = true;
    vid.src = v.media;
    vid.onloadedmetadata = () => {
      // Some browsers "play" unsupported video as audio only.
      if (v.width && vid.videoWidth === 0 && v.vcodec) return fallback();
      if (t) vid.currentTime = t;
    };
    vid.onerror = fallback;
  } else {
    els.tcBar.hidden = false;
    state.tcOffset = t || 0;
    if (!t) vid.src = `${v.stream}?t=0`;
    else {
      // ask where it can really start, so the time shown is right
      const token = osc.token = {}; state.seekTarget = t; osc.seekPaused = !!paused;
      vid.removeAttribute("src"); vid.load(); spin(true);
      api(`/api/videos/${v.id}/seekpoint?t=${t.toFixed(3)}&from=${(from || 0).toFixed(3)}`)
        .catch(() => ({ start: t, query: `t=${t.toFixed(3)}&encode=1` })).then((r) => {
          if (osc.token !== token || state.cur !== v || state.mode !== "transcode") return;
          state.tcOffset = r.start; state.seekTarget = null;
          vid.src = `${v.stream}?${r.query}`;
          vid.defaultPlaybackRate = vid.playbackRate = osc.speed;
          if (!osc.seekPaused) vid.play().catch(() => {});
          paintOsc();
        });
    }
    vid.onerror = () => { if (state.cur === v && state.mode === "transcode" && vid.getAttribute("src")) toast("Playback failed for this file"); };
  }
  vid.loop = mode === "direct" && state.loop;
  vid.defaultPlaybackRate = vid.playbackRate = osc.speed;
  if (!paused && vid.getAttribute("src")) vid.play().catch(() => {});
  paintOsc();
  function fallback() {
    if (state.cur !== v || state.mode !== "direct") return;
    toast("Your browser can't play this file directly, converting it live…");
    startPlayback("transcode", vid.currentTime || 0);
  }
}
const lengthOf = () => (state.cur && state.cur.duration) || (state.mode === "direct" && isFinite(els.video.duration) ? els.video.duration : 0) || 0;
function seekTo(t) {
  const vid = els.video, len = lengthOf();
  if (!state.cur) return;
  t = Math.max(0, len ? Math.min(t, len - (state.mode === "direct" ? 0.05 : 1)) : t);
  if (state.mode === "direct") { vid.currentTime = t; return paintOsc(); }
  // Converted videos restart on the server at the new position. Wait a moment,
  // so several quick key presses turn into one restart.
  if (state.seekTarget == null) osc.seekFrom = absTime();
  const paused = state.seekTarget != null ? osc.seekPaused : vid.paused && !vid.ended;
  osc.seekPaused = paused; state.seekTarget = t; paintOsc();
  clearTimeout(osc.seekTimer);
  osc.seekTimer = setTimeout(() => startPlayback("transcode", t, osc.seekPaused, osc.seekFrom), 250);
}
function seekBy(d) {
  seekTo(absTime() + d);
  osc.skip = Date.now() < osc.skipUntil && Math.sign(osc.skip) === Math.sign(d) ? osc.skip + d : d;
  osc.skipUntil = Date.now() + 800;
  flash(`${osc.skip > 0 ? "+" : "−"}${Math.abs(osc.skip)} s`, d > 0 ? "right" : "left");
}

// ---------- on-screen controls ----------
const osc = {
  pv: $("#pv"), bar: $("#osc"), seek: $("#oscSeek"), pos: $("#oscPos"), buf: $("#oscBuf"), hov: $("#oscHover"), knob: $("#oscKnob"),
  tip: $("#oscTip"), shot: $("#oscShot"), tipTime: $("#oscTipTime"), time: $("#oscTime"), vol: $("#oscVol"), spin: $("#oscSpin"), flash: $("#oscFlash"),
  speed: 1, drag: null, resume: false, idle: 0, raf: 0, spinTimer: 0, seekTimer: 0, seekPaused: false, skip: 0, skipUntil: 0, left: store.get("timeLeft", false),
};
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3];
const svg = (d, fill) => `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="${d}" ${fill ? 'fill="currentColor"' : 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'}/></svg>`;
const ICON = {
  play: svg("M8 5.2v13.6a.8.8 0 0 0 1.2.7l10.6-6.8a.8.8 0 0 0 0-1.4L9.2 4.5a.8.8 0 0 0-1.2.7z", 1), pause: svg("M7 5h3.4v14H7zM13.6 5H17v14h-3.4z", 1),
  replay: svg("M4 12a8 8 0 1 0 2.6-5.9M4 4v4.5h4.5"),
  prev: svg("M18.5 6v12l-9-6zM6 6h2v12H6z", 1), next: svg("M5.5 6v12l9-6zM16 6h2v12h-2z", 1),
  vol2: svg("M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11"), vol1: svg("M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9a4.2 4.2 0 0 1 0 6"),
  vol0: svg("M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM16 9.5l5 5M21 9.5l-5 5"),
  fs: svg("M4 9V5h5M15 5h5v4M20 15v4h-5M9 19H4v-4"), unfs: svg("M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5"), pip: svg("M4 5h16v14H4zM12.5 12H17v4h-4.5z"),
};
$("#oscPrev").innerHTML = ICON.prev; $("#oscNext").innerHTML = ICON.next; $("#oscPip").innerHTML = ICON.pip;
const setIcon = (el, name) => { if (el.dataset.icon !== name) { el.dataset.icon = name; el.innerHTML = ICON[name]; } };
$("#oscPip").hidden = !document.pictureInPictureEnabled;

function paintOsc() {
  const v = state.cur, vid = els.video; if (!v) return;
  const len = lengthOf(), t = osc.drag != null ? osc.drag : absTime(), pct = len ? Math.min(100, (t / len) * 100) : 0;
  osc.pos.style.width = pct + "%"; osc.knob.style.left = pct + "%";
  const off = state.mode === "transcode" ? state.tcOffset : 0;
  let end = 0;
  for (let i = 0; i < vid.buffered.length; i++) if (vid.buffered.start(i) <= vid.currentTime + 0.5) end = Math.max(end, vid.buffered.end(i));
  osc.buf.style.width = len ? Math.min(100, ((off + end) / len) * 100) + "%" : "0";
  const text = osc.left && len ? `−${fmtDur(len - t)} / ${fmtDur(len)}` : `${fmtDur(t)}${len ? " / " + fmtDur(len) : ""}`;
  if (osc.time.textContent !== text) {
    osc.time.textContent = text;
    osc.seek.setAttribute("aria-valuemax", Math.round(len)); osc.seek.setAttribute("aria-valuenow", Math.round(t)); osc.seek.setAttribute("aria-valuetext", `${fmtDur(t)} of ${fmtDur(len)}`);
  }
  const icon = vid.ended && state.seekTarget == null ? "replay" : vid.paused ? "play" : "pause";
  setIcon($("#oscPlay"), icon); setIcon($("#oscBig"), icon);
  setIcon($("#oscMute"), vid.muted || !vid.volume ? "vol0" : vid.volume < 0.5 ? "vol1" : "vol2");
  if (document.activeElement !== osc.vol) osc.vol.value = vid.muted ? 0 : vid.volume;
  osc.vol.style.setProperty("--v", (vid.muted ? 0 : vid.volume) * 100 + "%");
  setIcon($("#oscFs"), document.fullscreenElement ? "unfs" : "fs");
  $("#oscSpeed").textContent = osc.speed + "×";
  $("#oscTitle").textContent = baseName(v.name);
}
function tickOsc() { paintOsc(); if (state.cur && !els.video.paused) osc.raf = requestAnimationFrame(tickOsc); }
["play", "pause", "ended", "timeupdate", "progress", "volumechange", "loadedmetadata", "seeked", "ratechange"].forEach((n) => els.video.addEventListener(n, paintOsc));
els.video.addEventListener("play", () => { cancelAnimationFrame(osc.raf); tickOsc(); wakeOsc(); });
["pause", "ended"].forEach((n) => els.video.addEventListener(n, wakeOsc));
els.video.addEventListener("ended", () => { if (state.loop && state.mode === "transcode") startPlayback("transcode", 0); });

// The controls hide after a moment while a video is playing.
function wakeOsc() {
  osc.pv.classList.add("osc-show"); clearTimeout(osc.idle);
  osc.idle = setTimeout(hideOsc, 2600);
}
function hideOsc() {
  const busy = els.video.paused || osc.drag != null || osc.bar.querySelector(":focus-visible") || (!ctx.el.hidden && state.cur);
  if (busy) { clearTimeout(osc.idle); osc.idle = setTimeout(hideOsc, 1000); return; }
  osc.pv.classList.remove("osc-show");
}
osc.pv.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") wakeOsc(); });
osc.pv.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse" && osc.drag == null) { clearTimeout(osc.idle); osc.idle = setTimeout(hideOsc, 500); } });
osc.bar.addEventListener("focusin", wakeOsc);
osc.bar.addEventListener("click", wakeOsc);
// a mouse click shouldn't leave the focus on a button, or the space bar would press it again
els.player.addEventListener("mousedown", (e) => { if (e.target.closest("button")) e.preventDefault(); });

function flash(text, side) {
  osc.flash.className = "osc-flash"; void osc.flash.offsetWidth;   // restart the animation
  osc.flash.innerHTML = ICON[text] || esc(text);
  osc.flash.className = `osc-flash go ${side || ""}`;
}
function togglePlay() {
  const vid = els.video;
  if (state.seekTarget != null) { osc.seekPaused = !osc.seekPaused; return seekTo(state.seekTarget); }
  if (vid.ended) { seekTo(0); if (state.mode === "direct") vid.play().catch(() => {}); return; }
  if (vid.paused) { vid.play().catch(() => {}); flash("play"); } else { vid.pause(); flash("pause"); }
}
function toggleLoop() { state.loop = !state.loop; els.video.loop = state.loop && state.mode === "direct"; flash(state.loop ? "Loop on" : "Loop off"); }
function togglePip() {
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  else els.video.requestPictureInPicture().catch(() => toast("Not available for this video yet"));
}
function changeVolume(d) {
  const vid = els.video, was = vid.muted ? 0 : vid.volume;
  vid.volume = Math.max(0, Math.min(1, Math.round((was + d) * 100) / 100)); vid.muted = false;
  flash(`Volume ${Math.round(vid.volume * 100)}%`);
}
function setSpeed(s) { osc.speed = s; els.video.defaultPlaybackRate = els.video.playbackRate = s; flash(`${s}×`); paintOsc(); }
function changeSpeed(d) { setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, SPEEDS.indexOf(osc.speed) + d))]); }
function frameStep(d) {
  if (state.mode !== "direct") return flash("Not while converting");
  els.video.pause(); seekTo(els.video.currentTime + d / 30);
}
function toggleFs() {
  if (document.fullscreenElement) return document.exitFullscreen();
  if (osc.pv.requestFullscreen) {
    osc.pv.requestFullscreen().then(() => {
      const v = state.cur;   // phones: turn the screen to match the video
      if (v && v.width && screen.orientation && screen.orientation.lock) screen.orientation.lock(v.width >= v.height ? "landscape" : "portrait").catch(() => {});
    }).catch(() => {});
  } else if (els.video.webkitEnterFullscreen) els.video.webkitEnterFullscreen();   // iPhone: Apple's own controls
}
document.addEventListener("fullscreenchange", () => {
  // only what's inside the fullscreen element can be seen
  const home = document.fullscreenElement === osc.pv ? osc.pv : document.body;
  home.append(ctx.el, els.toast); closeMenu(); paintOsc(); wakeOsc();
});
$("#oscPlay").onclick = $("#oscBig").onclick = togglePlay;
$("#oscPrev").onclick = () => step(-1);
$("#oscNext").onclick = () => step(1);
$("#oscMute").onclick = () => { const vid = els.video; if (!vid.volume) { vid.volume = 0.5; vid.muted = false; } else vid.muted = !vid.muted; };
$("#oscPip").onclick = togglePip;
$("#oscFs").onclick = toggleFs;
osc.time.onclick = () => { osc.left = !osc.left; store.set("timeLeft", osc.left); paintOsc(); };
$("#oscSpeed").onclick = () => {
  if (Date.now() < ctx.mute) return;
  const r = $("#oscSpeed").getBoundingClientRect();
  openMenu(0, 0, SPEEDS.slice().reverse().map((s) => ({ label: s === 1 ? "Normal" : s + "×", on: s === osc.speed, run: () => setSpeed(s) })));
  const m = ctx.el.getBoundingClientRect();
  ctx.el.style.left = Math.max(8, Math.min(r.left + r.width / 2 - m.width / 2, innerWidth - m.width - 8)) + "px";
  ctx.el.style.top = Math.max(8, r.top - m.height - 14) + "px";
};
// volume, remembered in this browser
osc.vol.addEventListener("input", () => { els.video.volume = +osc.vol.value; els.video.muted = false; });
osc.vol.addEventListener("change", () => osc.vol.blur());   // give the arrow keys back to seeking
els.video.volume = Math.max(0, Math.min(1, +store.get("volume", 1))); els.video.muted = !!store.get("muted", false);
els.video.addEventListener("volumechange", () => { store.set("volume", els.video.volume); store.set("muted", els.video.muted); });
osc.pv.addEventListener("wheel", (e) => { if (document.fullscreenElement) { e.preventDefault(); wakeOsc(); changeVolume(e.deltaY < 0 ? 0.05 : -0.05); } }, { passive: false });

// timeline
function seekPoint(e) {
  const r = osc.seek.getBoundingClientRect(), f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  const v = state.cur, t = f * lengthOf();
  osc.hov.style.width = f * 100 + "%";
  osc.tipTime.textContent = fmtDur(t);
  osc.shot.hidden = !(v && v.sprite);
  if (v && v.sprite) {
    osc.shot.style.backgroundImage = `url("${v.sprite}")`;
    osc.shot.style.backgroundPosition = `${(Math.min(SPRITE_FRAMES - 1, Math.floor(f * SPRITE_FRAMES)) / (SPRITE_FRAMES - 1)) * 100}% 0`;
  }
  osc.tip.hidden = !lengthOf();
  const w = osc.tip.offsetWidth / 2;
  osc.tip.style.left = Math.max(w, Math.min(r.width - w, f * r.width)) + "px";
  return t;
}
function dropSeek(e, go) {
  if (osc.drag == null) return;
  const t = osc.drag; osc.drag = null; osc.pv.classList.remove("osc-drag");
  if (go) { seekTo(t); if (osc.resume && state.mode === "direct") els.video.play().catch(() => {}); }
  if (e.pointerType !== "mouse") { osc.tip.hidden = true; osc.hov.style.width = 0; }
  paintOsc(); wakeOsc();
}
osc.seek.addEventListener("pointerdown", (e) => {
  if (e.button || !lengthOf()) return;
  e.preventDefault(); osc.seek.setPointerCapture(e.pointerId);
  osc.drag = seekPoint(e); osc.resume = !els.video.paused; osc.pv.classList.add("osc-drag");
  if (state.mode === "direct") { els.video.pause(); els.video.currentTime = osc.drag; }
  paintOsc();
});
osc.seek.addEventListener("pointermove", (e) => {
  const t = seekPoint(e);
  if (osc.drag == null) return;
  osc.drag = t;
  if (state.mode === "direct" && !els.video.seeking) els.video.currentTime = t;   // show the picture while dragging
  paintOsc();
});
osc.seek.addEventListener("pointerup", (e) => dropSeek(e, true));
osc.seek.addEventListener("pointercancel", (e) => dropSeek(e, true));
osc.seek.addEventListener("pointerleave", () => { if (osc.drag == null) { osc.tip.hidden = true; osc.hov.style.width = 0; } });

// clicks and taps on the picture
let lastTap = { t: 0, side: 0 }, touchPic = false;
els.video.addEventListener("pointerdown", (e) => { touchPic = e.pointerType !== "mouse"; });
els.video.addEventListener("click", (e) => {
  if (Date.now() < ctx.mute) return;
  if (!touchPic) return togglePlay();
  // touch: one tap shows or hides the controls, two on a side skip 10 seconds
  const r = els.video.getBoundingClientRect(), f = (e.clientX - r.left) / r.width, side = f < 0.35 ? -1 : f > 0.65 ? 1 : 0, now = Date.now();
  if (side && side === lastTap.side && now - lastTap.t < 350) { lastTap = { t: now, side }; return seekBy(side * 10); }
  lastTap = { t: now, side };
  if (osc.pv.classList.contains("osc-show") && !els.video.paused) osc.pv.classList.remove("osc-show"); else wakeOsc();
});
els.video.addEventListener("dblclick", () => { if (!touchPic) toggleFs(); });

// loading spinner, only when it takes noticeably long
function spin(on) {
  clearTimeout(osc.spinTimer);
  if (on) osc.spinTimer = setTimeout(() => { osc.spin.hidden = false; }, 350); else osc.spin.hidden = true;
}
["loadstart", "waiting", "seeking"].forEach((n) => els.video.addEventListener(n, () => { if (state.cur) spin(true); }));
["playing", "canplay", "seeked", "error", "emptied"].forEach((n) => els.video.addEventListener(n, () => spin(false)));

// title and buttons on the lock screen, media keys
function mediaInfo() {
  if (!("mediaSession" in navigator) || !window.MediaMetadata) return;
  const v = state.cur;
  navigator.mediaSession.metadata = new MediaMetadata({ title: baseName(v.name), artist: v.folder || "VidShelf", artwork: v.thumb ? [{ src: v.thumb, sizes: "480x270", type: "image/jpeg" }] : [] });
  const on = { previoustrack: () => step(-1), nexttrack: () => step(1), seekbackward: () => seekBy(-10), seekforward: () => seekBy(10), seekto: (d) => seekTo(d.seekTime) };
  for (const [k, f] of Object.entries(on)) { try { navigator.mediaSession.setActionHandler(k, f); } catch (_) { /* not supported */ } }
}

function renderPlayerInfo() {
  const v = state.cur;
  els.pTitle.textContent = baseName(v.name); els.pTitle.title = v.name;
  els.pFolder.textContent = "📁 " + (v.folder ? v.folder.split("/").join(" / ") : "(top folder)");
  els.pFolder.onclick = (e) => { e.preventDefault(); if (!v.folder) return; closePlayer(); setQuery(`folder:${quoteTok(v.folder)}`); };
  const rows = [
    ["Length", fmtDur(v.duration)],
    ["Format", (v.name.match(/\.([^.]+)$/) || ["", ""])[1].toUpperCase()],
    ["Resolution", v.width ? `${v.width}×${v.height}` : ""],
    ["Video", v.vcodec ? v.vcodec.toUpperCase() + (v.pix_fmt && /10/.test(v.pix_fmt) ? " 10-bit" : "") : ""],
    ["Audio", v.acodec ? v.acodec.toUpperCase() : "none"],
    ["Size", fmtSize(v.size) + (v.bitrate ? ` · ${(v.bitrate / 1e6).toFixed(1)} Mb/s` : "")],
    ["Added", fmtDate(v.added)],
  ].filter((r) => r[1]);
  els.pMeta.innerHTML = rows.map(([k, val]) => `<div><dt>${k}</dt><dd>${esc(val)}</dd></div>`).join("");
  $("#pStats").textContent = `${v.views ? `Watched ${v.views} time${v.views === 1 ? "" : "s"}` : "First time watching"}  ·  ${fmtDate(v.mtime)}`;
  els.pDownload.href = v.media + "?dl=1";
  renderPlayerTags();
}
function renderPlayerTags() {
  const v = state.cur;
  els.pTags.innerHTML = v.tags.length
    ? v.tags.map((t) => `<span class="ptag"><button class="tl" data-tag="${esc(t)}" title="Show all with this tag">${esc(t)}</button><button class="x" data-tag="${esc(t)}" title="Remove">×</button></span>`).join("")
    : `<span class="none">No tags yet</span>`;
}
function syncTags(id, tags) {
  if (state.cur && state.cur.id === id) { state.cur.tags = tags; renderPlayerTags(); }
  const it = state.byId.get(id); if (it) { it.tags = tags; refreshCard(it); }
  loadTags();
}
els.pTags.addEventListener("click", async (e) => {
  const b = e.target.closest("button"); if (!b) return;
  const v = state.cur, tag = b.dataset.tag;
  if (b.classList.contains("x")) {
    try { const r = await api(`/api/videos/${v.id}/tags?tag=${encodeURIComponent(tag)}`, { method: "DELETE" }); syncTags(v.id, r.tags); }
    catch (err) { toast(err.message); }
  } else { closePlayer(); setQuery("#" + tag); }
});
els.tagForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const tags = splitTags(els.tagInput.value); if (!tags.length) return;
  const v = state.cur;
  try {
    const r = await api(`/api/videos/${v.id}/tags`, { method: "POST", body: { tags } });
    els.tagInput.value = ""; syncTags(v.id, r.tags);
  } catch (err) { toast(err.message); }
});
$("#pClose").onclick = closePlayer;
// the header stays usable: anything that changes the grid leads back to it
const toGrid = () => { closeAccount(); if (state.cur) closePlayer(); };
els.search.addEventListener("input", toGrid);
els.sort.addEventListener("change", toGrid);
["#brand", "#sidebarToggle", "#filterBtn", "#selectBtn"].forEach((s) => $(s).addEventListener("click", toGrid));
$("#pPrev").onclick = () => step(-1);
$("#pNext").onclick = () => step(1);
$("#pRandom").onclick = () => playRandom();
async function frameAsThumb() {
  const v = state.cur; if (!v) return;
  try {
    const r = await api(`/api/videos/${v.id}/thumb`, { method: "POST", body: { t: absTime() } });
    const it = state.byId.get(v.id); if (it) { it.thumb = r.thumb; it.state = 1; refreshCard(it); }
    toast("Thumbnail updated");
  } catch (err) { toast(err.message); }
}
$("#pMore").onclick = () => {
  if (Date.now() < ctx.mute) return;   // this click just closed the menu
  const r = $("#pMore").getBoundingClientRect();
  openMenu(r.right - 220, r.bottom + 6, playerMenu(state.cur).slice(1));   // without Play/Pause
};

// "Up next": what follows in the current search and order
const upNext = $("#upNext");
async function renderUpNext() {
  const id = state.cur.id, at = () => state.items.findIndex((x) => x.id === id);
  const want = 12;
  for (let k = 0; k < 50 && state.loading; k++) await sleep(100);   // opened from a link: wait for the list
  if (at() >= 0 && state.items.length - at() - 1 < want && !state.done) await loadMore();
  if (!state.cur || state.cur.id !== id) return;
  // at the end of the list, carry on from the start
  const i = at(), list = state.items.slice(i + 1).concat(state.items.slice(0, Math.max(0, i))).slice(0, want);
  upNext.replaceChildren(...list.map(cardEl));
  upNext.querySelectorAll(".selected").forEach((c) => c.classList.remove("selected"));
  $("#upNextBox").hidden = !list.length;
}
upNext.addEventListener("click", (e) => {
  const card = e.target.closest(".card");
  if (card && Date.now() >= ctx.mute) openPlayer(+card.dataset.id);
});

async function step(d) {
  if (!state.cur) return;
  let i = state.items.findIndex((x) => x.id === state.cur.id);
  if (i < 0) return;
  if (d > 0 && i + 1 >= state.items.length && !state.done) { await loadMore(); }
  const n = state.items[i + d];
  if (n) openPlayer(n.id); else toast(d > 0 ? "That was the last one" : "That was the first one");
}
async function playRandom() {
  const p = new URLSearchParams({ q: state.q });
  if (state.cur) p.set("exclude", state.cur.id);
  try { const r = await api("/api/random?" + p); openPlayer(r.id); }
  catch (e) { toast(e.message === "nothing matches" ? "Nothing to pick from" : e.message); }
}
$("#shuffleBtn").onclick = playRandom;

// ---------- account ----------
const acct = { btn: $("#accountBtn"), page: $("#account"), big: $("#avatarBig"), file: $("#avatarFile"), open: false };
let auth = null;
const PERSON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="8" r="4" stroke="currentColor" stroke-width="2" fill="none"/><path d="M4 21c0-4 3.6-6 8-6s8 2 8 6" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg>';
function paintAccount() {
  const on = !!(auth && auth.login_enabled);
  // the picture, else the first letter of the name
  const face = on && auth.avatar ? `<img src="${esc(auth.avatar)}" alt="">` : on && auth.user ? esc([...auth.user][0].toUpperCase()) : PERSON;
  acct.btn.innerHTML = acct.big.innerHTML = face;
  [acct.btn, acct.big].forEach((b) => b.classList.toggle("letter", on && !auth.avatar));
  $("#acctProfile").hidden = $("#acctOut").hidden = !on;
  $("#userForm").hidden = $("#passForm").hidden = !on || auth.managed;
  $("#acctManaged").hidden = !on || !auth.managed;
  $("#avatarRemove").hidden = !on || !auth.avatar;
  $("#avatarPick").textContent = on && auth.avatar ? "Change picture" : "Upload picture";
  if (on) { $("#accountName").textContent = auth.user; acct.btn.title = `Account (${auth.user})`; $("#passForm").user.value = auth.user; }
  $("#themeName").textContent = (Object.values(THEMES).flat().find(([id]) => id === themeNow()) || ["", ""])[1];
}
function resetAccountForms() {
  ["#userForm", "#passForm"].forEach((s) => { $(s).reset(); $(s).querySelector(".login-err").hidden = true; });
  if (auth && auth.user) { $("#userForm").user.value = auth.user; $("#passForm").user.value = auth.user; }
}
function openAccount(fromHistory) {
  if (acct.open) return;
  if (!fromHistory) history.pushState(null, "", location.href);
  acct.open = true; acct.page.hidden = false;
  if (state.cur) els.video.pause();
  document.body.style.overflow = "hidden"; document.body.classList.add("paged");
  paintAccount(); resetAccountForms();
  acct.page.scrollTop = 0; acct.page.focus({ preventScroll: true });
  writeHash();
}
function closeAccount() {
  if (!acct.open) return;
  acct.open = false; acct.page.hidden = true;
  document.body.classList.remove("paged");
  if (!state.cur) document.body.style.overflow = "";
  resetAccountForms(); writeHash();
}
api("/api/auth").then((a) => { auth = a; paintAccount(); if (acct.open) resetAccountForms(); }).catch(() => {});
acct.btn.onclick = () => (acct.open ? closeAccount() : openAccount());
$("#acctClose").onclick = closeAccount;
$("#logoutBtn").onclick = async () => {
  try { await api("/api/logout", { method: "POST" }); closeAccount(); location.reload(); } catch (e) { toast(e.message); }
};
async function saveLogin(form, body, msg) {
  const err = form.querySelector(".login-err"), btn = form.querySelector("button");
  err.hidden = true; btn.disabled = true;
  try {
    const r = await api("/api/account", { method: "POST", body });
    auth.user = r.user; paintAccount(); resetAccountForms();
    toast(msg + ". Your other devices were logged out.", 5000);
  } catch (e) { err.textContent = e.message; err.hidden = false; }
  btn.disabled = false;
}
$("#userForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target, user = f.user.value.trim();
  if (user === auth.user) { const err = f.querySelector(".login-err"); err.textContent = "That's already your username"; err.hidden = false; return; }
  saveLogin(f, { user, current: f.current.value }, "Username changed");
});
$("#passForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target;
  if (f.password.value !== f.repeat.value) { const err = f.querySelector(".login-err"); err.textContent = "The new passwords don't match"; err.hidden = false; return; }
  saveLogin(f, { user: auth.user, current: f.current.value, password: f.password.value }, "Password changed");
});
// picture: cropped to a square and shrunk here, so any size of photo works
acct.big.onclick = $("#avatarPick").onclick = () => acct.file.click();
acct.file.onchange = async () => {
  const file = acct.file.files[0]; acct.file.value = "";
  if (!file) return;
  let img;
  try { img = await createImageBitmap(file); } catch (_) { return toast("Your browser can't read that picture. Try a JPG or PNG.", 5000); }
  const c = document.createElement("canvas"), side = Math.min(img.width, img.height), g = c.getContext("2d");
  c.width = c.height = 256; g.imageSmoothingQuality = "high";
  g.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 256, 256);
  const blob = await new Promise((ok) => c.toBlob(ok, "image/png"));
  try {
    const r = await fetch("/api/account/avatar", { method: "POST", headers: { "Content-Type": "image/png" }, body: blob });
    if (r.status === 401) return location.reload();
    const d = await r.json();
    if (!r.ok) throw new Error(d.error);
    auth.avatar = d.avatar; paintAccount(); toast("Picture saved");
  } catch (e) { toast(e.message || "Upload failed"); }
};
$("#avatarRemove").onclick = async () => {
  try { await api("/api/account/avatar", { method: "DELETE" }); auth.avatar = null; paintAccount(); } catch (e) { toast(e.message); }
};

// ---------- right-click menu ----------
// Shift + right-click still opens the browser's own menu.
const ctx = { el: $("#ctxMenu"), items: [], mute: 0, press: 0 };
const mediaUrl = (v) => `/media/${v.id}/${encodeURIComponent(v.name)}`;
const videoLink = (v) => `${location.origin}${location.pathname}#v=${v.id}`;
const folderOf = (v) => v.rel.split("/").slice(0, -1).join("/");
async function download(list) {
  if (list.length > 1) toast(`Downloading ${list.length} videos. Your browser may ask for permission first.`, 5000);
  for (const v of list) {
    const a = document.createElement("a");
    a.href = mediaUrl(v) + "?dl=1"; a.download = v.name;
    document.body.appendChild(a); a.click(); a.remove();
    if (list.length > 1) await sleep(600);
  }
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch (_) {   // the clipboard API only exists on HTTPS
    const t = document.createElement("textarea");
    t.value = text; t.style.cssText = "position:fixed;opacity:0"; document.body.appendChild(t); t.select();
    const ok = document.execCommand("copy"); t.remove();
    if (!ok) return toast("Couldn't copy the link");
  }
  toast("Link copied");
}
async function setWatched(list, watched) {
  try {
    await api("/api/bulk/watched", { method: "POST", body: { ids: list.map((v) => v.id), watched } });
    list.forEach((v) => { v.views = watched ? Math.max(1, v.views) : 0; refreshCard(v); });
    updateFilters();
  } catch (e) { toast(e.message); }
}
function tagVideos(list) {
  if (state.cur) closePlayer();
  if (!state.selecting) setSelecting(true);
  list.forEach((v) => toggleSelect(v.id, true));
  els.bulkTag.focus();
}
function cardMenu(v) {
  const many = state.selecting && state.selected.has(v.id) && state.selected.size > 1;
  if (many) {
    const list = state.items.filter((x) => state.selected.has(x.id)), n = list.length;
    return [
      { head: `${n} videos selected` },
      { label: `Download ${n} videos`, run: () => download(list) },
      { label: "Add or remove tags…", run: () => tagVideos(list) },
      "-",
      { label: "Mark as watched", run: () => setWatched(list, true) },
      { label: "Mark as not watched", run: () => setWatched(list, false) },
      "-",
      { label: "Clear selection", run: () => setSelecting(false) },
      "-",
      { label: `Delete ${n} videos…`, danger: true, run: () => askDelete(list) },
    ];
  }
  const folder = folderOf(v);
  return [
    { label: "Play", run: () => openPlayer(v.id) },
    { label: "Open in new tab", run: () => window.open(videoLink(v), "_blank") },
    "-",
    { label: "Download", run: () => download([v]) },
    { label: "Copy link", run: () => copyText(videoLink(v)) },
    "-",
    { label: "Add or remove tags…", run: () => tagVideos([v]) },
    v.views ? { label: "Mark as not watched", run: () => setWatched([v], false) } : { label: "Mark as watched", run: () => setWatched([v], true) },
    { label: state.selected.has(v.id) ? "Deselect" : "Select", run: () => { if (state.cur) closePlayer(); if (!state.selecting) setSelecting(true); toggleSelect(v.id); state.lastClicked = v.id; } },
    folder && "-",
    folder && { label: "Show this folder", run: () => { if (state.cur) closePlayer(); setQuery(`folder:${quoteTok(folder)}`); } },
    "-",
    { label: "Rename…", run: () => askRename(v) },
    { label: "Delete…", danger: true, run: () => askDelete([v]) },
  ].filter(Boolean);
}
function playerMenu(v) {
  const vid = els.video;
  return [
    { label: vid.paused ? "Play" : "Pause", run: togglePlay },
    { label: "Loop", on: state.loop, run: toggleLoop },
    document.pictureInPictureEnabled && { label: "Picture in picture", run: togglePip },
    "-",
    { label: "Download", run: () => download([v]) },
    { label: "Copy link", run: () => copyText(videoLink(v)) },
    { label: "Use frame as thumbnail", run: frameAsThumb },
    state.mode === "direct"
      ? { label: "Not playing right? Convert live", run: () => startPlayback("transcode", absTime()) }
      : { label: "Try playing without converting", run: () => startPlayback("direct", absTime()) },
    "-",
    { label: "Rename…", run: () => askRename(v) },
    { label: "Delete…", danger: true, run: () => askDelete([v]) },
  ].filter(Boolean);
}
function openMenu(x, y, items) {
  ctx.items = items;
  ctx.el.innerHTML = items.map((m, i) => m === "-" ? "<hr>" : m.head ? `<div class="ctx-head">${esc(m.head)}</div>`
    : `<button role="${m.on === undefined ? "menuitem" : "menuitemcheckbox"}"${m.on === undefined ? "" : ` aria-checked="${m.on}"`}${m.danger ? ' class="danger"' : ""} data-i="${i}">${esc(m.label)}${m.on ? "<i>✓</i>" : ""}</button>`).join("");
  ctx.el.hidden = false;
  const r = ctx.el.getBoundingClientRect();
  ctx.el.style.left = Math.max(8, Math.min(x, innerWidth - r.width - 8)) + "px";
  ctx.el.style.top = Math.max(8, Math.min(y, innerHeight - r.height - 8)) + "px";
}
function closeMenu() { ctx.el.hidden = true; }
ctx.el.addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b || Date.now() < ctx.mute) return;
  closeMenu(); ctx.items[+b.dataset.i].run();
});
ctx.el.addEventListener("contextmenu", (e) => e.preventDefault());
cardAreas.forEach((area) => area.addEventListener("contextmenu", (e) => {
  const card = e.target.closest(".card"); if (!card || e.shiftKey) return;
  e.preventDefault(); clearTimeout(ctx.press);
  const v = state.byId.get(+card.dataset.id);
  if (v && ctx.el.hidden) openMenu(e.clientX, e.clientY, cardMenu(v));
}));
els.video.addEventListener("contextmenu", (e) => {
  if (e.shiftKey || !state.cur) return;
  e.preventDefault(); openMenu(e.clientX, e.clientY, playerMenu(state.cur));
});
// iPhones don't send a contextmenu event for a long press
cardAreas.forEach((area) => {
area.addEventListener("touchstart", (e) => {
  clearTimeout(ctx.press);
  const card = e.target.closest(".card"); if (!card || e.touches.length > 1) return;
  const { clientX: x, clientY: y } = e.touches[0];
  ctx.press = setTimeout(() => {
    const v = state.byId.get(+card.dataset.id);
    if (v && ctx.el.hidden) { openMenu(x, y, cardMenu(v)); ctx.held = true; }
  }, 550);
}, { passive: true });
["touchmove", "touchcancel"].forEach((t) => area.addEventListener(t, () => clearTimeout(ctx.press), { passive: true }));
area.addEventListener("touchend", () => { clearTimeout(ctx.press); if (ctx.held) { ctx.held = false; ctx.mute = Date.now() + 400; } });
});
// any press outside closes the menu, and does nothing else
document.addEventListener("pointerdown", (e) => {
  if (ctx.el.hidden || ctx.el.contains(e.target)) return;
  closeMenu();
  if (e.button === 0) ctx.mute = Date.now() + 400;
}, true);
window.addEventListener("scroll", closeMenu, { passive: true });
window.addEventListener("resize", closeMenu);
window.addEventListener("blur", closeMenu);
document.addEventListener("keydown", (e) => {
  if (ctx.el.hidden) return;
  e.stopPropagation();
  if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); return closeMenu(); }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const bs = [...ctx.el.querySelectorAll("button")], i = bs.indexOf(document.activeElement), d = e.key === "ArrowDown" ? 1 : -1;
    bs[i < 0 ? (d > 0 ? 0 : bs.length - 1) : (i + d + bs.length) % bs.length].focus();
  }
}, true);

// ---------- rename and delete ----------
const ren = { dlg: $("#renameDialog"), form: $("#renameForm"), err: $("#renameErr"), v: null };
const del = { dlg: $("#deleteDialog"), go: $("#deleteGo"), list: [] };
document.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => b.closest("dialog").close()));
function askRename(v) {
  ren.v = v; ren.folder = ren.tag = null; ren.err.hidden = $("#renameHint").hidden = true; $("#renameTitle").textContent = "Rename";
  ren.form.name.value = baseName(v.name);
  $("#renameExt").textContent = v.name.slice(baseName(v.name).length);
  ren.dlg.showModal(); ren.form.name.select();
}
function askRenameFolder(x) {
  ren.folder = x; ren.tag = null; ren.err.hidden = $("#renameHint").hidden = true; $("#renameTitle").textContent = "Rename folder";
  ren.form.name.value = x.name; $("#renameExt").textContent = "";
  ren.dlg.showModal(); ren.form.name.select();
}
async function renameFolder() {
  const x = ren.folder, r = await api("/api/folders/rename", { method: "POST", body: { path: x.path, name: ren.form.name.value } });
  ren.dlg.close();
  // carry over what this browser remembers about the folder
  const move = (p, a, b) => (p === a ? b : p.startsWith(a + "/") ? b + p.slice(a.length) : p);
  state.expanded = new Set([...state.expanded].map((p) => move(p, x.path, r.path)));
  store.set("expanded", [...state.expanded]);
  store.set("uploadFolder", move(store.get("uploadFolder", ""), x.path, r.path));
  await loadFolders();
  const cur = currentFolderTok();
  if (cur != null && move(cur, r.old_rel, r.rel) !== cur)
    setQuery(tokens(state.q).map((t) => (/^(folder|in):/i.test(t) ? "folder:" + quoteTok(move(cur, r.old_rel, r.rel)) : t)).join(" "));
  else reset();
  toast("Folder renamed");
}
function askRenameTag(name) {
  ren.tag = name; ren.folder = null; ren.err.hidden = $("#renameHint").hidden = true; $("#renameTitle").textContent = "Rename tag";
  ren.form.name.value = name; $("#renameExt").textContent = "";
  ren.dlg.showModal(); ren.form.name.select();
}
// the same clean-up the server does: lowercase, dashes for spaces
const cleanTag = (s) => s.trim().replace(/^#+/, "").trim().toLowerCase().replace(/\s+/g, "-").replace(/,/g, "").slice(0, 64);
ren.form.name.addEventListener("input", () => {
  if (!ren.tag) return;
  const to = cleanTag(ren.form.name.value), other = to !== ren.tag && state.tags.find((t) => t.name === to), hint = $("#renameHint");
  hint.textContent = other ? `“${to}” already exists (${other.count} video${other.count === 1 ? "" : "s"}). The two tags will be merged.`
    : to && to !== ren.form.name.value.trim() ? `Will be saved as “${to}”` : "";
  hint.hidden = !hint.textContent;
});
async function renameTag() {
  const from = ren.tag, r = await api("/api/tags/rename", { method: "POST", body: { from, to: ren.form.name.value } });
  ren.dlg.close();
  const q = tokens(state.q).map((t) => { const x = tokTag(t); return x && x.name === from ? (x.neg ? "-#" : "#") + r.name : t; });
  await loadTags(); setQuery([...new Set(q)].join(" "));
  if (r.name !== from) toast(`Renamed to “${r.name}”`);
}
ren.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (ren.tag) {
    try { await renameTag(); } catch (err) { ren.err.textContent = err.message; ren.err.hidden = false; }
    return;
  }
  if (ren.folder) {
    try { await renameFolder(); } catch (err) { ren.err.textContent = err.message; ren.err.hidden = false; }
    return;
  }
  const { id, rel } = ren.v;
  try {
    const r = await api("/api/files/rename", { method: "POST", body: { id, rel, name: ren.form.name.value } });
    ren.dlg.close();
    const it = state.byId.get(id); if (it) { Object.assign(it, r); refreshCard(it); }
    if (state.cur && state.cur.id === id) {
      Object.assign(state.cur, r, { media: mediaUrl({ id, name: r.name }) });
      renderPlayerInfo();
    }
    toast("Renamed");
  } catch (err) { ren.err.textContent = err.message; ren.err.hidden = false; }
});
function askDelete(list) {
  if (!list.length) return toast("Select some videos first");
  del.list = list; del.tag = null; $("#deleteList").hidden = false;
  $("#deleteText").textContent = "The files are deleted from your server for good. This can't be undone.";
  const n = list.length, size = list.reduce((s, v) => s + (v.size || 0), 0);
  $("#deleteTitle").textContent = n === 1 ? "Delete this video?" : `Delete ${n} videos?`;
  $("#deleteList").innerHTML = list.slice(0, 100).map((v) => `<li>${esc(v.rel)}</li>`).join("") + (n > 100 ? `<li>and ${n - 100} more</li>` : "");
  del.go.textContent = `Delete ${n === 1 ? "" : n + " videos "}(${fmtSize(size)})`; del.go.disabled = false;
  del.dlg.showModal();
}
function askDeleteTag(name) {
  const t = state.tags.find((x) => x.name === name), n = t ? t.count : 0;
  del.tag = name; $("#deleteTitle").textContent = `Delete the tag “${name}”?`; $("#deleteList").hidden = true;
  $("#deleteText").textContent = `It will be removed from ${n} video${n === 1 ? "" : "s"}. The videos themselves stay.`;
  del.go.textContent = "Delete tag"; del.go.disabled = false; del.dlg.showModal();
}
del.go.onclick = async () => {
  if (del.tag) {
    const name = del.tag;
    try { await api("/api/tags/delete", { method: "POST", body: { name } }); } catch (e) { del.dlg.close(); return toast(e.message); }
    del.dlg.close(); await loadTags();
    setQuery(tokens(state.q).filter((t) => { const x = tokTag(t); return !(x && x.name === name); }).join(" "));
    return toast("Tag deleted");
  }
  del.go.disabled = true; del.go.textContent = "Deleting…";
  const list = del.list;
  let r;
  try { r = await api("/api/files/delete", { method: "POST", body: { items: list.map((v) => ({ id: v.id, rel: v.rel })) } }); }
  catch (e) { del.dlg.close(); return toast(e.message, 6000); }
  del.dlg.close();
  const gone = new Set(r.deleted);
  if (state.cur && gone.has(state.cur.id)) closePlayer();
  const shown = state.items.filter((v) => gone.has(v.id)).length;
  gone.forEach((id) => {
    const el = els.grid.querySelector(`.card[data-id="${id}"]`); if (el) el.remove();
    state.byId.delete(id); state.selected.delete(id);
  });
  state.items = state.items.filter((v) => !gone.has(v.id));
  state.offset -= shown; state.total -= shown;
  if (state.selecting && !state.selected.size) setSelecting(false); else renderBulk();
  state.knownCount = null;
  if (state.cur) renderUpNext();
  loadTags(); pollStatus(); updateFilters(); if (state.tab === "folders") loadFolders();
  renderStatus(); renderEmpty(); if (!state.done && nearBottom()) loadMore();
  const n = gone.size, bad = r.errors.length;
  toast((n ? `${n} video${n === 1 ? "" : "s"} deleted` : "Nothing was deleted") + (bad ? `. ${n ? bad + " failed: " : ""}${r.errors[0].error}` : ""), bad ? 7000 : 3000);
};
const selectedVideos = () => state.items.filter((v) => state.selected.has(v.id));
$("#bulkDelete").onclick = () => askDelete(selectedVideos());

// ---------- drag a box to select (mouse only; a finger scrolls) ----------
const mq = { el: $("#marquee"), on: false, down: null, x: 0, y: 0, base: null, fresh: false, raf: 0 };
$("main").addEventListener("pointerdown", (e) => {
  if (e.pointerType !== "mouse" || e.button !== 0 || !ctx.el.hidden || Date.now() < ctx.mute) return;
  if (e.target.closest("button, a, input, select, .filters, .status-line")) return;
  mq.down = { x: e.clientX, y: e.clientY + scrollY, sy: e.clientY, add: state.selecting || e.ctrlKey || e.metaKey || e.shiftKey };
});
els.grid.addEventListener("dragstart", (e) => e.preventDefault());
window.addEventListener("pointermove", (e) => {
  if (!mq.down) return;
  if (!(e.buttons & 1)) return endMarquee(false);
  mq.x = e.clientX; mq.y = e.clientY;
  if (!mq.on) {
    if (Math.hypot(mq.x - mq.down.x, mq.y - mq.down.sy) < 8) return;
    mq.on = true; mq.fresh = !state.selecting;
    mq.base = new Set(mq.down.add ? state.selected : []);
    document.body.classList.add("marquee");
    document.querySelectorAll(".scrubbing").forEach((c) => c.classList.remove("scrubbing"));
    if (document.activeElement) document.activeElement.blur();
    getSelection().removeAllRanges();
    if (mq.fresh) setSelecting(true);
    mq.raf = requestAnimationFrame(marqueeFrame);
  }
});
function marqueeFrame() {
  if (!mq.on) return;
  // scroll when the pointer is near the top or bottom edge
  const top = document.querySelector(".top").offsetHeight, edge = 50;
  const d = mq.y < top + edge ? mq.y - top - edge : mq.y > innerHeight - edge ? mq.y - innerHeight + edge : 0;
  if (d) window.scrollBy(0, Math.max(-25, Math.min(25, d / 2)));
  const y0 = mq.down.y - scrollY;
  const b = { l: Math.min(mq.x, mq.down.x), r: Math.max(mq.x, mq.down.x), t: Math.min(mq.y, y0), b: Math.max(mq.y, y0) };
  mq.el.hidden = false;
  mq.el.style.cssText = `left:${b.l}px;top:${b.t}px;width:${b.r - b.l}px;height:${b.b - b.t}px`;
  let changed = false;
  const cards = [...els.grid.children], rects = cards.map((c) => c.getBoundingClientRect());
  cards.forEach((c, i) => {
    const r = rects[i], id = +c.dataset.id;
    const want = mq.base.has(id) || (r.left < b.r && r.right > b.l && r.top < b.b && r.bottom > b.t);
    if (want === state.selected.has(id)) return;
    want ? state.selected.add(id) : state.selected.delete(id);
    c.classList.toggle("selected", want); changed = true;
  });
  if (changed) renderBulk();
  mq.raf = requestAnimationFrame(marqueeFrame);
}
function endMarquee(cancel) {
  if (!mq.on) { mq.down = null; return; }
  if (!cancel) { cancelAnimationFrame(mq.raf); marqueeFrame(); }
  mq.on = false; mq.down = null; cancelAnimationFrame(mq.raf);
  mq.el.hidden = true; document.body.classList.remove("marquee");
  ctx.mute = Date.now() + 100;   // the click that follows must not open or toggle a card
  if (cancel) els.grid.querySelectorAll(".card").forEach((c) => {
    const id = +c.dataset.id, on = mq.base.has(id);
    on ? state.selected.add(id) : state.selected.delete(id); c.classList.toggle("selected", on);
  });
  if (mq.fresh && !state.selected.size) setSelecting(false); else renderBulk();
}
window.addEventListener("pointerup", () => endMarquee(false));
window.addEventListener("pointercancel", () => endMarquee(true));
document.addEventListener("keydown", (e) => { if (mq.on && e.key === "Escape") { e.stopPropagation(); endMarquee(true); } }, true);

// ---------- color themes ----------
// The colors themselves are at the top of style.css.
const THEMES = {
  Dark: [["dark", "VidShelf Dark"], ["catppuccin", "Catppuccin Mocha"], ["dracula", "Dracula"], ["everforest", "Everforest Dark"], ["github", "GitHub Dark"], ["gruvbox", "Gruvbox Dark"], ["material", "Material Oceanic"], ["palenight", "Material Palenight"], ["monokai", "Monokai Pro"], ["nord", "Nord"], ["onedark", "One Dark"], ["rosepine", "Rosé Pine"], ["solarized", "Solarized Dark"], ["tokyonight", "Tokyo Night"]],
  Light: [["light", "VidShelf Light"], ["catppuccin-latte", "Catppuccin Latte"], ["everforest-light", "Everforest Light"], ["github-light", "GitHub Light"], ["gruvbox-light", "Gruvbox Light"], ["solarized-light", "Solarized Light"]],
};
const themeNow = () => document.documentElement.dataset.theme || "dark";
$("#themeList").innerHTML = Object.entries(THEMES).map(([kind, list]) => `<h3>${kind}</h3><div class="theme-grid">${list.map(([id, name]) =>
  `<button class="theme" role="radio" data-theme="${id}"><span class="tn">${name}<i>✓</i></span><span class="sw">${
    ["panel2", "accent", "sel", "red", "green"].map((c) => `<b style="background:var(--${c})"></b>`).join("")}</span></button>`).join("")}</div>`).join("");
function markTheme() { document.querySelectorAll(".theme").forEach((b) => b.setAttribute("aria-checked", b.dataset.theme === themeNow())); }
$("#themeList").addEventListener("click", (e) => {
  const b = e.target.closest(".theme"); if (!b) return;
  document.documentElement.dataset.theme = b.dataset.theme;
  store.set("theme", b.dataset.theme);
  markTheme(); paintAccount();
});
$("#themeBtn").onclick = () => { markTheme(); $("#themeDialog").showModal(); };
$("#themeClose").onclick = () => $("#themeDialog").close();

// ---------- filter panel ----------
// The panel only edits "key:value" words in the search text, so filters combine
// with everything else and end up in the address bar.
const GROUPS = [
  { key: "dur", alias: ["length"], title: "Length", range: "min", names: { "-1m": "Under 1 min", "1m-5m": "1–5 min", "5m-20m": "5–20 min", "20m-1h": "20–60 min", "1h-": "Over 1 hour" } },
  { key: "res", title: "Resolution", names: { "4k": "4K", sd: "SD" } },
  { key: "shape", title: "Orientation", names: { landscape: "Landscape", portrait: "Portrait", square: "Square" } },
  { key: "ratio", alias: ["aspect"], title: "Aspect ratio", names: { other: "Other" } },
  { key: "format", alias: ["ext"], title: "Format", name: (v) => v.toUpperCase() },
  { key: "codec", alias: ["video"], title: "Video codec", names: { h264: "H.264", hevc: "H.265 / HEVC", mpeg4: "MPEG-4 / XviD", mpeg2video: "MPEG-2", mpeg1video: "MPEG-1" }, name: (v) => v.toUpperCase() },
  { key: "audio", title: "Audio", names: { none: "No sound" }, name: (v) => v.toUpperCase() },
  { key: "size", title: "File size", range: "MB", names: { "-10m": "Under 10 MB", "10m-100m": "10–100 MB", "100m-1g": "100 MB–1 GB", "1g-5g": "1–5 GB", "5g-": "Over 5 GB" } },
  { key: "added", title: "Added", single: true, names: { "1d": "Last 24 hours", "7d": "Last 7 days", "30d": "Last 30 days", "365d": "Last year" } },
  { key: "date", title: "File date", range: "date", names: {} },
  { key: "is", title: "Status", names: { new: "Not watched", watched: "Watched", untagged: "Untagged", broken: "No preview" } },
];
const filt = { btn: $("#filterBtn"), count: $("#filterCount"), panel: $("#filters"), box: $("#filterGroups"), open: false, seq: 0, data: {} };
const groupKeys = (g) => [g.key, ...(g.alias || [])];
function isGroupTok(g, t) { const m = t.toLowerCase().match(/^([a-z]+)(:|[<>])/); return !!m && groupKeys(g).includes(m[1]); }
function groupValues(g) {
  return tokens(state.q).filter((t) => isGroupTok(g, t) && t.includes(":") && !/[<>]/.test(t))
    .flatMap((t) => t.slice(t.indexOf(":") + 1).toLowerCase().split(",").filter(Boolean));
}
function setGroupValues(g, vals) {
  const toks = tokens(state.q).filter((t) => !isGroupTok(g, t));
  if (g.key === "is") vals.forEach((v) => toks.push("is:" + v));   // these combine with AND
  else if (vals.length) toks.push(`${g.key}:${vals.join(",")}`);
  setQuery(toks.join(" "));
}
filt.box.innerHTML = GROUPS.map((g, i) => `<fieldset class="fgroup" data-i="${i}"><legend>${g.title}</legend><div class="fopts"></div>${
  !g.range ? "" : g.range === "date"
    ? `<div class="frange"><input type="date" data-end="0" aria-label="File date from"><span>to</span><input type="date" data-end="1" aria-label="File date to"></div>`
    : `<div class="frange"><input type="number" min="0" step="any" inputmode="decimal" placeholder="from" data-end="0" aria-label="${g.title} from"><span>to</span><input type="number" min="0" step="any" inputmode="decimal" placeholder="to" data-end="1" aria-label="${g.title} to"><span>${g.range}</span></div>`}</fieldset>`).join("");

function updateFilters() {
  const n = tokens(state.q).filter((t) => GROUPS.some((g) => isGroupTok(g, t.replace(/^-/, "")))).length;
  filt.count.hidden = !n; filt.count.textContent = n;
  $("#filterClear").disabled = !n;
  if (!filt.open) return;
  renderFilters();
  const seq = ++filt.seq;
  api("/api/facets?" + new URLSearchParams({ q: state.q })).then((d) => { if (seq === filt.seq) { filt.data = d; renderFilters(); } }).catch(() => {});
}
function customRange(g, vals) {
  // the single range that isn't one of the ready-made options, as [from, to]
  const v = vals.find((x) => !(x in g.names));
  if (!v) return ["", ""];
  if (g.range === "date") {
    if (!v.includes("..")) return /^\d{4}-\d\d-\d\d$/.test(v) ? [v, v] : ["", ""];
    return v.split("..");
  }
  const unit = g.key === "dur" ? { s: 1 / 60, m: 1, h: 60, "": 1 } : { k: 1 / 1024, m: 1, g: 1024, t: 1048576, "": 1 };
  return v.split("-").concat("").slice(0, 2).map((x) => { const m = x.match(/^([\d.]+)([a-z]?)/); return m && m[2] in unit ? String(+(m[1] * unit[m[2]]).toFixed(2)) : ""; });
}
function renderFilters() {
  const focus = document.activeElement && document.activeElement.closest && document.activeElement.closest(".fopt");
  const back = focus && [focus.closest(".fgroup").dataset.i, focus.dataset.v];
  GROUPS.forEach((g, i) => {
    const el = filt.box.children[i], vals = groupValues(g);
    const opts = (filt.data[g.key] || []).slice();
    vals.forEach((v) => { if (!g.range && !opts.some((o) => o.value === v)) opts.push({ value: v, count: 0 }); });
    el.querySelector(".fopts").innerHTML = opts.map((o) => {
      const on = vals.includes(o.value);
      const label = (g.names && g.names[o.value]) || (g.name ? g.name(o.value) : o.value);
      return `<button class="fopt${on ? " on" : ""}${o.count || on ? "" : " zero"}" data-v="${esc(o.value)}" aria-pressed="${on}">${esc(label)} <i>${o.count.toLocaleString()}</i></button>`;
    }).join("");
    if (g.range) {
      const r = customRange(g, vals);
      el.querySelectorAll(".frange input").forEach((inp, k) => { if (inp !== document.activeElement) inp.value = r[k] || ""; });
    }
  });
  if (back) { const b = [...filt.box.children[back[0]].querySelectorAll(".fopt")].find((x) => x.dataset.v === back[1]); if (b) b.focus(); }
}
filt.box.addEventListener("click", (e) => {
  const b = e.target.closest(".fopt"); if (!b) return;
  const g = GROUPS[+b.closest(".fgroup").dataset.i], v = b.dataset.v;
  let vals = groupValues(g);
  if (vals.includes(v)) vals = vals.filter((x) => x !== v);
  else {
    if (g.single) vals = [];
    if (g.range) vals = vals.filter((x) => x in g.names);   // ready-made options replace a custom range
    if (v === "new" || v === "watched") vals = vals.filter((x) => !["new", "unwatched", "watched"].includes(x));
    vals.push(v);
  }
  setGroupValues(g, vals);
});
filt.box.addEventListener("change", (e) => {
  const box = e.target.closest(".frange"); if (!box) return;
  const g = GROUPS[+box.closest(".fgroup").dataset.i];
  let [a, b] = [...box.querySelectorAll("input")].map((x) => x.value);
  if (a && b && (g.range === "date" ? a > b : +a > +b)) [a, b] = [b, a];
  if (!a && !b) return setGroupValues(g, []);
  const u = g.range === "date" ? "" : "m";
  setGroupValues(g, [g.range === "date" ? `${a}..${b}` : `${a ? a + u : ""}-${b ? b + u : ""}`]);
});
function toggleFilters(on) {
  filt.open = on; filt.panel.hidden = !on;
  filt.btn.classList.toggle("on", on); filt.btn.setAttribute("aria-expanded", on);
  if (on) { updateFilters(); window.scrollTo({ top: 0 }); }
}
filt.btn.onclick = () => toggleFilters(!filt.open);
$("#filterClose").onclick = () => toggleFilters(false);
$("#filterClear").onclick = () => setQuery(tokens(state.q).filter((t) => !GROUPS.some((g) => isGroupTok(g, t.replace(/^-/, "")))).join(" "));

// ---------- upload ----------
const up = {
  btn: $("#uploadBtn"), dlg: $("#uploadDialog"), folder: $("#upFolder"), sub: $("#upSub"),
  files: $("#upFiles"), drop: $("#upDrop"), list: $("#upList"), start: $("#upStart"), clear: $("#upClear"),
  form: $("#upForm"), note: $("#upReadonly"), hint: $("#upHint"),
  jobs: [], running: false, ready: false, exts: [],
};
const CHUNK = 8 * 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openUpload(files) {
  if (!up.dlg.open) up.dlg.showModal();
  setMiniResult(null);
  await loadUploadFolders();
  if (files) addFiles(files);
}
async function loadUploadFolders() {
  let res;
  try { res = await api("/api/uploads/folders"); } catch (e) { return toast(e.message); }
  const rel = currentFolderTok();
  const want = [up.want, up.ready && up.folder.value, rel && (res.folders.find((f) => f.rel === rel) || {}).path, store.get("uploadFolder", "")]
    .find((p) => p && res.folders.some((f) => f.path === p));
  up.folder.innerHTML = res.folders.map((f) => `<option value="${esc(f.path)}">${esc(f.label)}${f.hidden ? " (hidden)" : ""}</option>`).join("");
  if (want) up.folder.value = want;
  up.want = null;
  up.exts = res.extensions;
  up.files.accept = "video/*," + res.extensions.join(",");
  up.ready = res.folders.length > 0;
  up.form.hidden = !up.ready;
  up.note.hidden = up.ready;
  up.note.innerHTML = `<b>VidShelf can't write to your video folders.</b><p>With Docker, open <code>docker-compose.yml</code>, remove <code>:ro</code> from the end of the video folder line, then run <code>docker compose up -d</code>.</p><p>Without Docker, give the user that runs VidShelf write permission for the folder.</p>`;
  renderUpload();
}
function addFiles(files) {
  if (!up.ready) return;
  const bad = [];
  for (const f of files) {
    const ext = (f.name.match(/\.[^.]+$/) || [""])[0].toLowerCase();
    if (!up.exts.includes(ext) || !f.size) { bad.push(f.name); continue; }
    if (up.jobs.some((j) => j.state === "new" && j.file.name === f.name && j.file.size === f.size)) continue;
    up.jobs.push({ file: f, state: "new", sent: 0, msg: "" });
  }
  if (bad.length) toast(`Skipped, not a video: ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? ` and ${bad.length - 3} more` : ""}`, 5000);
  renderUpload();
}
function renderUpload() {
  up.list.innerHTML = up.jobs.map((j, i) => `<li class="${j.state}" data-i="${i}">
      <div class="up-row"><span class="up-name" title="${esc(j.file.name)}">${esc(j.file.name)}</span><span class="up-stat"></span>
      ${j.state === "error" ? '<button class="link-btn" data-act="retry">Retry</button>' : ""}
      ${j.state === "done" ? "" : `<button class="link-btn" data-act="remove" title="${j.state === "active" ? "Cancel" : "Remove"}" aria-label="${j.state === "active" ? "Cancel" : "Remove"}">✕</button>`}</div>
      <div class="up-bar"><i></i></div></li>`).join("");
  up.jobs.forEach(paintJob);
  const fresh = up.jobs.filter((j) => j.state === "new").length;
  up.start.disabled = !fresh;
  up.start.hidden = !up.ready || (up.running && !fresh);
  up.start.textContent = fresh ? `Upload ${fresh} video${fresh === 1 ? "" : "s"}` : "Upload";
  up.clear.hidden = !up.jobs.some((j) => j.state === "done");
  up.hint.hidden = !up.running;
  $("#upClose").textContent = up.running ? "Continue in background" : "Close";
  paintMini();
}
function paintJob(j) {
  const li = up.list.children[up.jobs.indexOf(j)]; if (!li) return;
  const pct = Math.floor((j.sent / j.file.size) * 100);
  li.querySelector("i").style.width = (j.state === "done" ? 100 : pct) + "%";
  li.querySelector(".up-stat").textContent = {
    new: fmtSize(j.file.size), queued: "Waiting", active: j.msg || `${pct}% of ${fmtSize(j.file.size)}`, done: j.msg || "Done", error: j.msg,
  }[j.state];
  paintMini();
}
// ---- progress card at the top right, shown while the upload window is closed ----
const mini = { box: $("#upMini"), title: $("#upMiniTitle"), pct: $("#upMiniPct"), bar: $("#upMiniBar"), sub: $("#upMiniSub"), x: $("#upMiniX"), result: null, timer: 0, marks: [] };
function fmtLeft(s) { return s < 60 ? "less than a minute left" : s < 3600 ? `${Math.round(s / 60)} min left` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min left`; }
function paintMini() {
  const r = mini.result;
  mini.box.hidden = up.dlg.open || !(up.running || r);
  mini.box.classList.toggle("failed", !up.running && !!r && r.failed > 0);
  mini.box.classList.toggle("finished", !up.running && !!r && !r.failed);
  mini.x.hidden = up.running;
  if (!up.running) {
    if (r) { mini.title.textContent = r.title; mini.sub.textContent = r.sub; mini.pct.textContent = ""; mini.bar.style.width = "100%"; }
    return;
  }
  const batch = up.jobs.filter((x) => x.batch === up.batch && x.state !== "error");
  const j = batch.find((x) => x.state === "active"); if (!j) return;
  const tot = batch.reduce((s, x) => s + x.file.size, 0), sent = batch.reduce((s, x) => s + (x.state === "done" ? x.file.size : x.sent), 0);
  const pct = Math.min(99, Math.floor((sent / tot) * 100));
  // speed over the last 10 seconds
  const now = performance.now(), m = mini.marks;
  if (m.length && sent < m[m.length - 1][1]) m.length = 0;
  if (!m.length || now - m[m.length - 1][0] > 250) m.push([now, sent]);
  while (m.length > 2 && now - m[0][0] > 10000) m.shift();
  const secs = (now - m[0][0]) / 1000, rate = secs > 1.5 ? (sent - m[0][1]) / secs : 0;
  mini.title.textContent = batch.length > 1 ? `Uploading ${batch.indexOf(j) + 1} of ${batch.length}` : "Uploading";
  mini.pct.textContent = pct + "%";
  mini.bar.style.width = pct + "%";
  mini.sub.textContent = j.msg || (rate ? `${fmtSize(rate)}/s · ${fmtLeft((tot - sent) / rate)}` : j.file.name);
}
function setMiniResult(r) {
  clearTimeout(mini.timer); mini.result = r;
  if (r && !r.failed) mini.timer = setTimeout(() => { mini.result = null; paintMini(); }, 8000);
  paintMini();
}
$("#upMiniOpen").onclick = () => openUpload();
mini.x.onclick = () => setMiniResult(null);
up.dlg.addEventListener("close", paintMini);
function sendChunk(j, offset) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    j.xhr = x;
    x.open("POST", `/api/uploads/${j.id}/data?offset=${offset}`);
    x.setRequestHeader("Content-Type", "application/octet-stream");
    x.upload.onprogress = (e) => { j.sent = offset + e.loaded; j.msg = ""; paintJob(j); };
    x.onload = () => {
      let d = {}; try { d = JSON.parse(x.responseText); } catch (_) { /* proxy error page */ }
      if (x.status === 200) return resolve(d);
      const err = new Error(d.error || (x.status === 413 ? "Your reverse proxy rejects uploads this large (raise its body size limit)" : `Server error ${x.status}`));
      err.fatal = ![401, 409, 502, 503, 504].includes(x.status);
      reject(err);
    };
    x.onerror = x.onabort = () => reject(new Error("Connection lost"));
    x.send(j.file.slice(offset, offset + CHUNK));
  });
}
async function runJob(j) {
  const start = await api("/api/uploads", { method: "POST", body: { folder: j.folder, subfolder: j.sub, name: j.file.name, size: j.file.size, mtime: j.file.lastModified / 1000 } });
  j.id = start.id;
  let pos = 0, tries = 0;
  while (!j.cancelled) {
    try {
      const r = await sendChunk(j, pos);
      tries = 0; pos = j.sent = r.received;
      if (r.done) return r.done;
      paintJob(j);
    } catch (e) {
      if (j.cancelled) break;
      if (e.fatal || ++tries > 8) throw e;
      j.msg = "Connection lost, retrying…"; paintJob(j);
      await sleep(Math.min(15000, 500 * 2 ** tries));
      // Ask how much really arrived and carry on from there.
      const r = await fetch(`/api/uploads/${j.id}`).catch(() => null);
      if (r && r.ok) { const d = await r.json(); if (d.done) return d.done; pos = j.sent = d.received; }
      else if (r && (r.status === 404 || r.status === 401)) throw new Error(r.status === 401 ? "You were logged out" : "The server restarted, please retry");
    }
  }
  return null;
}
async function runUploads() {
  if (up.running) return;
  up.running = true; up.batch = (up.batch || 0) + 1; mini.marks = []; setMiniResult(null);
  let ok = 0, hiddenTo = false, j;
  while ((j = up.jobs.find((x) => x.state === "queued"))) {
    up.jobs.forEach((x) => { if (x.state === "queued") x.batch = up.batch; });
    j.state = "active"; renderUpload();
    try {
      const done = await runJob(j);
      if (done) {
        ok++; j.state = "done"; hiddenTo = hiddenTo || j.hidden;
        j.msg = done.name === j.file.name ? "Done" : `Saved as ${done.name}`;
      }
    } catch (e) {
      if (!j.cancelled) { j.state = "error"; j.sent = 0; j.msg = e.message; }
      if (j.id) fetch(`/api/uploads/${j.id}`, { method: "DELETE" }).catch(() => {});
    }
    renderUpload();
  }
  up.running = false;
  renderUpload();
  const failed = up.jobs.filter((x) => x.batch === up.batch && x.state === "error").length;
  if (ok || failed) {
    const title = ok ? `${ok} video${ok === 1 ? "" : "s"} uploaded${failed ? `, ${failed} failed` : ""}` : `${failed} upload${failed === 1 ? "" : "s"} failed`;
    const sub = failed ? "Click to see what went wrong" : hiddenTo ? "That folder is hidden, so they won't show in the grid" : "";
    if (up.dlg.open) toast(title + (hiddenTo ? ". That folder is hidden, so they won't show in the grid" : ""), 5000);
    else setMiniResult({ title, sub, failed });
  }
  if (ok) {
    state.knownCount = null;
    if (!state.cur && !state.selecting) reset();
    loadTags(); pollStatus(); if (state.tab === "folders") loadFolders();
    if (up.dlg.open) loadUploadFolders();
  }
}
function queueJobs(jobs) {
  jobs.forEach((j) => Object.assign(j, { state: "queued", sent: 0, msg: "", id: null, cancelled: false }));
  renderUpload(); runUploads();
}
up.btn.onclick = () => openUpload();
up.start.onclick = () => {
  const fresh = up.jobs.filter((j) => j.state === "new");
  const opt = up.folder.selectedOptions[0]; if (!opt || !fresh.length) return;
  fresh.forEach((j) => Object.assign(j, { folder: opt.value, sub: up.sub.value.trim(), hidden: / \(hidden\)$/.test(opt.textContent) }));
  store.set("uploadFolder", opt.value);
  queueJobs(fresh);
};
up.files.addEventListener("change", () => { addFiles(up.files.files); up.files.value = ""; });
up.drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); up.files.click(); } });
up.list.addEventListener("click", (e) => {
  const act = e.target.dataset.act; if (!act) return;
  const j = up.jobs[+e.target.closest("li").dataset.i];
  if (act === "retry") { queueJobs([j]); return; }
  j.cancelled = true;
  if (j.state === "active") { if (j.xhr) j.xhr.abort(); if (j.id) fetch(`/api/uploads/${j.id}`, { method: "DELETE" }).catch(() => {}); }
  up.jobs.splice(up.jobs.indexOf(j), 1);
  renderUpload();
});
up.clear.onclick = () => { up.jobs = up.jobs.filter((j) => j.state !== "done"); renderUpload(); };
$("#upClose").onclick = () => up.dlg.close();
window.addEventListener("beforeunload", (e) => { if (up.running) { e.preventDefault(); e.returnValue = ""; } });
// drop files anywhere on the page
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
let dragDepth = 0;
const dragUi = (on) => { $("#dropHint").hidden = !on || up.dlg.open; up.drop.classList.toggle("over", on); };
document.addEventListener("dragenter", (e) => { if (hasFiles(e)) { dragDepth++; dragUi(true); } });
document.addEventListener("dragleave", (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; dragUi(false); } });
document.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
document.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; dragUi(false);
  const files = [...e.dataTransfer.files];
  if (state.cur) closePlayer();
  openUpload(files);
});

// ---------- keyboard ----------
document.addEventListener("keydown", (e) => {
  if (document.querySelector("dialog[open]")) return;
  const tag = (e.target.tagName || "").toLowerCase();
  const typing = tag === "input" || tag === "textarea" || tag === "select";
  if (e.key === "Escape") {
    if (typing) { e.target.blur(); return; }
    if (acct.open) { closeAccount(); return; }
    if (!$("#help").hidden) { $("#help").hidden = true; return; }
    if (document.fullscreenElement) { document.exitFullscreen(); return; }
    if (state.cur) { closePlayer(); return; }
    if (state.selecting) { setSelecting(false); return; }
    return;
  }
  if (typing || acct.open || e.ctrlKey || e.metaKey || e.altKey) return;
  if (state.cur) {
    const vid = els.video;
    if (/^[jklmf,.<>90 ]$|^Arrow|^Home$|^End$/.test(e.key)) wakeOsc();
    switch (e.key) {
      case "ArrowRight": e.preventDefault(); seekBy(e.shiftKey ? 60 : 10); break;
      case "ArrowLeft": e.preventDefault(); seekBy(e.shiftKey ? -60 : -10); break;
      case "ArrowUp": case "ArrowDown":   // in the page these scroll
        if (document.fullscreenElement) { e.preventDefault(); changeVolume(e.key === "ArrowUp" ? 0.05 : -0.05); } break;
      case "0": changeVolume(0.05); break;
      case "9": changeVolume(-0.05); break;
      case "<": changeSpeed(-1); break;
      case ">": changeSpeed(1); break;
      case ",": frameStep(-1); break;
      case ".": frameStep(1); break;
      case "l": toggleLoop(); break;
      case "Home": if (e.target.id === "oscSeek" || document.fullscreenElement) { e.preventDefault(); seekTo(0); } break;
      case "/": e.preventDefault(); closePlayer(); els.search.focus(); els.search.select(); break;
      case " ": case "k": if (e.key === " " && e.target.closest("button, a")) break; e.preventDefault(); togglePlay(); break;
      case "n": step(1); break;
      case "p": step(-1); break;
      case "r": playRandom(); break;
      case "t": e.preventDefault(); els.tagInput.focus(); break;
      case "m": vid.muted = !vid.muted; flash(vid.muted ? "Muted" : `Volume ${Math.round(vid.volume * 100)}%`); break;
      case "f": toggleFs(); break;
    }
    return;
  }
  if (e.key === "Delete" && state.selected.size) return askDelete(selectedVideos());
  if (e.key === "F2" && state.selected.size === 1) { e.preventDefault(); const [v] = selectedVideos(); if (v) askRename(v); return; }
  if (e.key === "/") { e.preventDefault(); els.search.focus(); els.search.select(); }
  else if (e.key === "r") playRandom();
});

// ---------- top bar ----------
let searchTimer;
els.search.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { const q = els.search.value.trim(); if (q !== state.q) { state.q = q; reset(); renderTags(); } }, 250);
});
els.sort.addEventListener("change", () => { state.sort = els.sort.value; store.set("sort", state.sort); reset(); });
$("#helpBtn").onclick = (e) => { e.preventDefault(); $("#help").hidden = !$("#help").hidden; };
document.addEventListener("click", (e) => { if (!e.target.closest(".search")) $("#help").hidden = true; });
$("#brand").onclick = (e) => { e.preventDefault(); closeSidebarMobile(); setQuery(""); };
const slider = $("#sizeSlider");
slider.value = store.get("card", 240);
document.documentElement.style.setProperty("--card", slider.value + "px");
slider.addEventListener("input", () => { document.documentElement.style.setProperty("--card", slider.value + "px"); store.set("card", +slider.value); });

window.addEventListener("hashchange", () => {
  const h = readHash();
  if (h.q !== state.q || h.sort !== state.sort) {
    state.q = h.q; state.sort = h.sort; els.search.value = h.q; els.sort.value = h.sort; if (state.cur && !h.v) closePlayer(); reset(); renderTags();
  }
  if (h.page === "account") openAccount(true); else closeAccount();
  // back and forward between the grid and a video
  if (!h.v && state.cur) closePlayer();
  else if (h.v && /^\d+$/.test(h.v) && (!state.cur || state.cur.id !== +h.v)) { openPlayer.first = true; openPlayer(+h.v); }
});

// ---------- boot ----------
const h = readHash();
state.q = h.q; state.sort = [...els.sort.options].some((o) => o.value === h.sort) ? h.sort : "added";
els.search.value = state.q; els.sort.value = state.sort;
reset();
loadTags();
setTab(state.tab === "folders" ? "folders" : "tags");
pollStatus();
if (h.v && /^\d+$/.test(h.v)) { openPlayer.first = true; openPlayer(+h.v); }
if (h.page === "account") openAccount(true);
})();
