{
'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = t => new Date(t).toLocaleDateString('fr-BE', { day: 'numeric', month: 'long', year: 'numeric' });
const clamp01 = v => Math.max(0, Math.min(1, v));
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const FEAT = 800;          // repères par photo de référence
const LIVE_FEAT = 700;     // repères par image en direct (plus rapide)

let mems = [];
let idb = null;

/* ---------- Stockage local (IndexedDB) ---------- */
function openDB() {
  return new Promise(res => {
    try {
      const r = indexedDB.open('memoire-des-lieux', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('mem', { keyPath: 'id' });
      r.onsuccess = () => { idb = r.result; res(true); };
      r.onerror = () => res(false);
    } catch (e) { res(false); }
  });
}
function tx(mode, fn) {
  return new Promise((res, rej) => {
    const t = idb.transaction('mem', mode);
    const r = fn(t.objectStore('mem'));
    t.oncomplete = () => res(r && r.result);
    t.onerror = () => rej(t.error);
  });
}
async function dbAll() { try { return idb ? await tx('readonly', s => s.getAll()) : []; } catch (e) { return []; } }
async function dbPut(m) {
  if (!idb) return;
  const rec = { id: m.id, title: m.title, story: m.story, clue: m.clue, gps: m.gps, created: m.created, found: m.found,
    photos: m.photos.map(p => ({ id: p.id, blob: p.blob, anchor: p.anchor, added: p.added })) };
  try { await tx('readwrite', s => s.put(rec)); } catch (e) { toast("Impossible d'enregistrer (stockage plein ?)"); }
}
async function dbDel(id) { if (idb) try { await tx('readwrite', s => s.delete(id)); } catch (e) {} }

/* ---------- Images ---------- */
function loadImg(url) { return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; }); }
async function shrink(file, max = 1280) {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImg(url);
    const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * s); c.height = Math.round(img.naturalHeight * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return await new Promise(r => c.toBlob(r, 'image/jpeg', 0.86));
  } finally { URL.revokeObjectURL(url); }
}
async function prepPhoto(p) {
  if (!p.url) p.url = URL.createObjectURL(p.blob);
  if (!p.feats) p.feats = Vision.extract(await loadImg(p.url), 480, FEAT);
  return p;
}
function quality(n) {
  if (n >= 600) return ['good', 'Très reconnaissable'];
  if (n >= 300) return ['mid', 'Correct'];
  return ['bad', 'Trop uniforme : cadrez un détail'];
}

/* ---------- Position (si le navigateur l'autorise) ---------- */
let here = null;
function locate() {
  return new Promise(res => {
    if (!navigator.geolocation) return res(null);
    try {
      navigator.geolocation.getCurrentPosition(
        p => { here = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, t: Date.now() }; res(here); },
        () => res(null), { enableHighAccuracy: true, timeout: 6000, maximumAge: 30000 });
    } catch (e) { res(null); }
  });
}
function dist(a, b) {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(x));
}
function candidates() {
  const out = [];
  for (const m of mems) {
    if (here && m.gps && dist(here, m.gps) > Math.max(150, here.acc * 2)) continue;
    for (const p of m.photos) if (p.feats) out.push({ mem: m, photo: p, feats: p.feats });
  }
  return out;
}

/* ---------- Petits outils d'interface ---------- */
let toastT = 0;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, 4200); }
function status(msg) { $('status').textContent = msg; }
function busy(on) { $('busy').hidden = !on; }

/* ---------- Explorer : reconnaissance + réalité augmentée ---------- */
let cur = null;           // lieu reconnu : {mode, mem, photo, H, q, conf, blob}
const foundThisVisit = new Set();

function hideOverlay() {
  $('ghostWrap').hidden = true; $('pin').hidden = true; $('quad').style.display = 'none';
}
function mapping() {
  if (cur.mode === 'photo') {
    const img = $('still');
    return { k: (img.clientWidth / img.naturalWidth) / cur.q.scale, ox: img.offsetLeft, oy: img.offsetTop };
  }
  const v = $('cam'), st = $('stage');
  const W = v.clientWidth, H = v.clientHeight;
  const c = Math.max(W / v.videoWidth, H / v.videoHeight);
  return { k: c / cur.q.scale, ox: (W - v.videoWidth * c) / 2, oy: (H - v.videoHeight * c) / 2 };
}
function placeOverlay() {
  if (!cur) return hideOverlay();
  const { k, ox, oy } = mapping(), H = cur.H;
  // M = (échelle d'affichage) × H : de la photo d'origine vers l'écran
  const M = [k * H[0] + ox * H[6], k * H[1] + ox * H[7], k * H[2] + ox * H[8],
             k * H[3] + oy * H[6], k * H[4] + oy * H[7], k * H[5] + oy * H[8],
             H[6], H[7], H[8]];
  const f = cur.photo.feats, g = $('ghost');
  if (g.dataset.src !== cur.photo.url) { g.src = cur.photo.url; g.dataset.src = cur.photo.url; }
  g.style.width = f.w + 'px'; g.style.height = f.h + 'px';
  g.style.transform = `matrix3d(${M[0]},${M[3]},0,${M[6]},${M[1]},${M[4]},0,${M[7]},0,0,1,0,${M[2]},${M[5]},0,${M[8]})`;
  g.style.opacity = $('ghostRange').value / 100;
  $('ghostWrap').hidden = false;
  const P = (x, y) => { const w = M[6] * x + M[7] * y + M[8]; return [(M[0] * x + M[1] * y + M[2]) / w, (M[3] * x + M[4] * y + M[5]) / w]; };
  $('poly').setAttribute('points', [[0, 0], [f.w, 0], [f.w, f.h], [0, f.h]].map(([x, y]) => P(x, y).map(v => v.toFixed(1)).join(',')).join(' '));
  $('quad').style.display = '';
  const a = cur.photo.anchor || [0.5, 0.5];
  const [px, py] = P(a[0] * f.w, a[1] * f.h);
  const pin = $('pin');
  pin.style.transform = `translate(${px.toFixed(1)}px,${py.toFixed(1)}px)`;
  $('pinLabel').textContent = cur.mem.title;
  pin.hidden = false;
}

function renderScores(res) {
  const byMem = new Map();
  for (const r of res) { const id = r.c.mem.id; if (!byMem.has(id) || byMem.get(id).inl < r.inl) byMem.set(id, r); }
  const rows = [...byMem.values()].sort((a, b) => b.inl - a.inl).slice(0, 8);
  if (!rows.length) { $('scores').innerHTML = '<p class="note">Aucun souvenir à comparer' + (here ? ' à proximité' : '') + '.</p>'; return; }
  $('scores').innerHTML = rows.map(r => `<div class="score${r.ok ? ' ok' : ''}"><span>${esc(r.c.mem.title)}</span><div class="b"><i style="width:${Math.min(100, r.inl / 50 * 100)}%"></i></div><span>${r.inl} repères${r.ok ? ' ✓' : ''}</span></div>`).join('');
}

async function markFound(m) {
  if (foundThisVisit.has(m.id)) return;
  foundThisVisit.add(m.id);
  (m.found = m.found || []).push(Date.now());
  await dbPut(m);
  renderList();
}

function noMatchMsg() {
  return mems.length
    ? "Aucun souvenir reconnu ici. Cadrez comme sur les photos d'origine, plus près d'un détail."
    : "Aucun souvenir encore. Créez-en un dans l'onglet « Souvenirs ».";
}

/* Mode photo : marche partout, même sans caméra en direct */
$('shot').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  stopLive();
  busy(true);
  try {
    if (!here || Date.now() - here.t > 60000) await locate();
    const blob = await shrink(file, 1280);
    const img = $('still');
    if (img.src) URL.revokeObjectURL(img.src);
    img.src = URL.createObjectURL(blob);
    await img.decode().catch(() => {});
    img.hidden = false; $('empty').hidden = true; $('stage').classList.add('photo');
    const q = Vision.extract(img, 480, FEAT);
    const res = Vision.recognize(q, candidates());
    renderScores(res);
    const best = res[0];
    if (!best || !best.ok) { cur = null; hideOverlay(); $('result').hidden = true; status(noMatchMsg()); return; }
    cur = { mode: 'photo', mem: best.c.mem, photo: best.c.photo, H: best.H, q, conf: best.conf, blob };
    placeOverlay();
    $('result').hidden = false; $('addView').disabled = false;
    status(`Reconnu : ${cur.mem.title} · confiance ${Math.round(cur.conf * 100)} %`);
    const first = !foundThisVisit.has(cur.mem.id);
    await markFound(cur.mem);
    if (first) openSheet(cur.mem);
  } catch (err) {
    status("Cette image n'a pas pu être lue. Essayez une autre photo.");
  } finally { busy(false); }
});

/* Mode caméra en direct : nécessite une page hébergée en https */
let stream = null, live = false, lock = null, lost = 0, smooth = null, frame = 0;
async function startLive() {
  if (live) { stopLive(); return; }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  } catch (e) {
    const n = $('liveNote');
    n.textContent = "La caméra en direct n'est pas autorisée dans cette fenêtre. Utilisez « Prendre une photo », ou ouvrez la version hébergée de l'appli (adresse https) pour la vraie réalité augmentée en continu.";
    n.hidden = false;
    return;
  }
  const v = $('cam');
  v.srcObject = stream;
  await v.play().catch(() => {});
  $('still').hidden = true; $('empty').hidden = true; $('stage').classList.remove('photo'); v.hidden = false;
  live = true; lock = null; lost = 0; smooth = null; cur = null; hideOverlay();
  $('liveBtn').textContent = 'Arrêter la caméra';
  locate();
  status('Cherche… visez un lieu enregistré.');
  tick();
}
function stopLive() {
  if (!live && !stream) return;
  live = false;
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  $('cam').hidden = true; $('liveBtn').textContent = 'Caméra en direct';
  cur = null; hideOverlay(); $('result').hidden = true;
  if ($('still').hidden) $('empty').hidden = false;
}
function smoothH(H, f, sameRef) {
  const c = [[0, 0], [f.w, 0], [f.w, f.h], [0, f.h]];
  const p = c.map(([x, y]) => Vision.applyH(H, x, y));
  if (smooth && sameRef) for (let i = 0; i < 4; i++) { p[i][0] = smooth[i][0] * 0.5 + p[i][0] * 0.5; p[i][1] = smooth[i][1] * 0.5 + p[i][1] * 0.5; }
  smooth = p;
  return Vision.fromCorners(c, p) || H;
}
function tick() {
  if (!live) return;
  const v = $('cam');
  if (v.readyState < 2 || !v.videoWidth) { setTimeout(tick, 120); return; }
  const t0 = performance.now();
  const q = Vision.extract(v, 440, LIVE_FEAT);
  const res = Vision.recognize(q, lock ? [lock] : candidates());
  frame++;
  const b = res[0];
  if (b && b.ok) {
    const same = lock && lock.photo === b.c.photo;
    lock = b.c; lost = 0;
    const isNew = !cur || cur.mem !== b.c.mem;
    cur = { mode: 'live', mem: b.c.mem, photo: b.c.photo, H: smoothH(b.H, b.c.feats, same), q, conf: b.conf };
    placeOverlay();
    status(`Reconnu : ${cur.mem.title} · confiance ${Math.round(cur.conf * 100)} %`);
    $('result').hidden = false;
    if (isNew) { $('addView').disabled = false; renderScores(res); markFound(cur.mem); }
  } else {
    lost++;
    if (lost > 2) lock = null;          // on recherche à nouveau parmi tous les lieux
    if (lost > 8 && cur) { cur = null; smooth = null; hideOverlay(); $('result').hidden = true; status('Cherche… visez un lieu enregistré.'); }
    if (!lock && frame % 4 === 0) renderScores(res);
  }
  setTimeout(() => requestAnimationFrame(tick), Math.max(10, 70 - (performance.now() - t0)));
}
$('liveBtn').addEventListener('click', startLive);
if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) $('liveBtn').hidden = true;

$('ghostRange').addEventListener('input', () => { if (cur) $('ghost').style.opacity = $('ghostRange').value / 100; });
addEventListener('resize', () => { if (cur) placeOverlay(); });
$('pin').addEventListener('click', () => cur && openSheet(cur.mem));
$('storyBtn').addEventListener('click', () => cur && openSheet(cur.mem));

/* Mémoire vivante : la vue d'aujourd'hui devient une référence de plus */
$('addView').addEventListener('click', async () => {
  if (!cur) return;
  const c0 = cur;
  $('addView').disabled = true;
  let blob = c0.blob;
  if (c0.mode === 'live') {
    const v = $('cam'), c = document.createElement('canvas');
    const s = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight));
    c.width = Math.round(v.videoWidth * s); c.height = Math.round(v.videoHeight * s);
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.86));
  }
  const f = c0.photo.feats, a = c0.photo.anchor || [0.5, 0.5];
  const [x, y] = Vision.applyH(c0.H, a[0] * f.w, a[1] * f.h);
  const p = { id: uid(), blob, anchor: [clamp01(x / c0.q.w), clamp01(y / c0.q.h)], added: Date.now() };
  await prepPhoto(p);
  c0.mem.photos.push(p);
  await dbPut(c0.mem);
  renderList();
  toast(`Mémoire de « ${c0.mem.title} » mise à jour : ${c0.mem.photos.length} vues.`);
});

/* ---------- Feuille d'histoire ---------- */
let sheetMem = null;
function openSheet(m) {
  sheetMem = m;
  $('sTitle').textContent = m.title;
  const n = (m.found || []).length;
  $('sMeta').textContent = `Souvenir créé le ${fmtDate(m.created)} · retrouvé ${n} fois`;
  $('sStory').textContent = m.story || "Pas encore d'histoire pour ce lieu.";
  $('sClue').hidden = !m.clue; $('sClueText').textContent = m.clue || '';
  const ph = m.photos.slice().sort((a, b) => a.added - b.added);
  $('sTl').innerHTML = ph.map((p, i) => `<figure><img src="${esc(p.url)}" alt="Vue du ${esc(fmtDate(p.added))}"><figcaption>${i === 0 ? 'Origine · ' : ''}${esc(fmtDate(p.added))}</figcaption></figure>`).join('');
  $('sheet').hidden = false;
  $('closeSheet').focus();
}
function closeSheet() { $('sheet').hidden = true; try { speechSynthesis.cancel(); } catch (e) {} }
$('closeSheet').addEventListener('click', closeSheet);
$('sheet').addEventListener('click', e => { if (e.target === $('sheet')) closeSheet(); });
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('sheet').hidden) closeSheet(); });
$('speakBtn').addEventListener('click', () => {
  if (!sheetMem) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance([sheetMem.title, sheetMem.story, sheetMem.clue ? 'Indice suivant : ' + sheetMem.clue : ''].filter(Boolean).join('. '));
    u.lang = 'fr-FR';
    speechSynthesis.speak(u);
  } catch (e) { toast("La lecture à voix haute n'est pas disponible ici."); }
});

/* ---------- Souvenirs : liste + éditeur ---------- */
function renderList() {
  $('count').textContent = mems.length;
  const list = mems.slice().sort((a, b) => b.created - a.created);
  $('list').innerHTML = list.map(m => `<article class="mem">
    <img src="${esc(m.photos[0]?.url || '')}" alt="">
    <div class="in"><h3>${esc(m.title)}</h3>
      <p>${m.photos.length} vue${m.photos.length > 1 ? 's' : ''} · retrouvé ${(m.found || []).length} fois${m.gps ? ' · position enregistrée' : ''}</p>
      <p>${esc((m.story || '').slice(0, 120))}${(m.story || '').length > 120 ? '…' : ''}</p>
      <div class="actions"><button class="btn small" data-open="${esc(m.id)}" type="button">Lire</button><button class="btn small" data-edit="${esc(m.id)}" type="button">Modifier</button><button class="btn small" data-del="${esc(m.id)}" type="button">Supprimer</button></div>
    </div></article>`).join('');
  $('intro').hidden = mems.length > 2;
}
$('list').addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b) return;
  const id = b.dataset.open || b.dataset.edit || b.dataset.del;
  const m = mems.find(x => x.id === id);
  if (!m) return;
  if (b.dataset.open) openSheet(m);
  if (b.dataset.edit) openEditor(m);
  if (b.dataset.del) {
    if (b.dataset.confirm) { mems = mems.filter(x => x !== m); await dbDel(m.id); renderList(); toast(`« ${m.title} » supprimé.`); }
    else { b.dataset.confirm = '1'; b.textContent = 'Confirmer la suppression'; setTimeout(() => { if (b.isConnected) { delete b.dataset.confirm; b.textContent = 'Supprimer'; } }, 4000); }
  }
});

let ed = null;
function openEditor(m) {
  ed = { id: m ? m.id : null, photos: m ? m.photos.slice() : [], gps: m ? m.gps : null };
  $('fTitle').value = m ? m.title : ''; $('fStory').value = m ? (m.story || '') : ''; $('fClue').value = m ? (m.clue || '') : '';
  $('edHead').textContent = m ? 'Modifier le souvenir' : 'Nouveau souvenir';
  $('edErr').hidden = true;
  renderEdPhotos(); renderGps();
  $('editor').hidden = false; $('listWrap').hidden = true; $('newBtn').hidden = true;
  $('fTitle').focus();
}
function closeEditor() { ed = null; $('editor').hidden = true; $('listWrap').hidden = false; $('newBtn').hidden = false; }
$('newBtn').addEventListener('click', () => openEditor(null));
$('cancelBtn').addEventListener('click', closeEditor);

function renderEdPhotos() {
  const main = ed.photos[0];
  $('anchorWrap').hidden = !main;
  if (main) {
    if (!main.anchor) main.anchor = [0.5, 0.5];
    $('anchorImg').src = main.url;
    $('anchorDot').style.left = main.anchor[0] * 100 + '%';
    $('anchorDot').style.top = main.anchor[1] * 100 + '%';
  }
  $('thumbs').innerHTML = ed.photos.map((p, i) => {
    const [cls, txt] = quality(p.feats.n);
    return `<div class="thumb"><img src="${esc(p.url)}" alt="">${i === 0 ? '<span class="main">Principale</span>' : ''}
      <button class="x" data-rm="${i}" type="button" aria-label="Retirer cette photo">×</button>
      <div class="q"><b class="${cls}">${txt}</b>${p.feats.n} repères</div>
      ${i ? `<button class="mk" data-main="${i}" type="button">Rendre principale</button>` : ''}</div>`;
  }).join('');
}
$('thumbs').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b || !ed) return;
  if (b.dataset.rm) ed.photos.splice(+b.dataset.rm, 1);
  if (b.dataset.main) { const [p] = ed.photos.splice(+b.dataset.main, 1); ed.photos.unshift(p); }
  renderEdPhotos();
});
$('anchorBox').addEventListener('click', e => {
  if (!ed || !ed.photos[0]) return;
  const r = $('anchorImg').getBoundingClientRect();
  ed.photos[0].anchor = [clamp01((e.clientX - r.left) / r.width), clamp01((e.clientY - r.top) / r.height)];
  renderEdPhotos();
});
async function addFiles(files) {
  if (!ed || !files.length) return;
  const btn = $('saveBtn'); btn.disabled = true;
  try {
    for (const f of files) {
      try {
        const p = { id: uid(), blob: await shrink(f, 1280), anchor: null, added: Date.now() };
        await prepPhoto(p);
        if (ed) ed.photos.push(p);
      } catch (e) { toast("Une photo n'a pas pu être lue."); }
    }
    if (ed) renderEdPhotos();
  } finally { btn.disabled = false; }
}
for (const id of ['fCam', 'fFiles']) $(id).addEventListener('change', async e => { const fs = [...e.target.files]; e.target.value = ''; await addFiles(fs); });

function renderGps() {
  $('gpsInfo').textContent = ed && ed.gps
    ? `Position enregistrée : ${ed.gps.lat.toFixed(5)}, ${ed.gps.lon.toFixed(5)} (± ${Math.round(ed.gps.acc)} m)`
    : 'Facultatif : la position limite la recherche aux souvenirs proches.';
}
$('gpsBtn').addEventListener('click', async () => {
  $('gpsInfo').textContent = 'Recherche de la position…';
  const p = await locate();
  if (!ed) return;
  if (p) { ed.gps = { lat: p.lat, lon: p.lon, acc: p.acc }; renderGps(); }
  else $('gpsInfo').textContent = "Position indisponible ici. Elle fonctionne dans la version hébergée de l'appli, si vous l'autorisez.";
});

$('editor').addEventListener('submit', async e => {
  e.preventDefault();
  if (!ed) return;
  const title = $('fTitle').value.trim();
  const err = msg => { $('edErr').textContent = msg; $('edErr').hidden = false; };
  if (!title) return err('Donnez un nom au lieu.');
  if (!ed.photos.length) return err('Ajoutez au moins une photo du lieu.');
  const main = ed.photos[0];
  if (!main.anchor) main.anchor = [0.5, 0.5];
  // Les autres vues héritent du point d'accroche, retrouvé par reconnaissance
  let linked = 1;
  for (const p of ed.photos.slice(1)) {
    const r = Vision.recognize(p.feats, [{ feats: main.feats }])[0];
    if (r && r.ok) {
      linked++;
      if (!p.anchor) { const [x, y] = Vision.applyH(r.H, main.anchor[0] * main.feats.w, main.anchor[1] * main.feats.h); p.anchor = [clamp01(x / p.feats.w), clamp01(y / p.feats.h)]; }
    } else if (!p.anchor) p.anchor = [0.5, 0.5];
  }
  let m = mems.find(x => x.id === ed.id);
  if (!m) { m = { id: uid(), created: Date.now(), found: [] }; mems.push(m); }
  Object.assign(m, { title, story: $('fStory').value.trim(), clue: $('fClue').value.trim(), gps: ed.gps, photos: ed.photos });
  await dbPut(m);
  const n = ed.photos.length;
  closeEditor(); renderList();
  if (!cur) status(`${mems.length} lieu${mems.length > 1 ? 'x' : ''} en mémoire. Prenez une photo ou lancez la caméra.`);
  toast(n > 1 ? `« ${title} » enregistré. ${linked} vue${linked > 1 ? 's' : ''} sur ${n} se reconnaissent entre elles.` : `« ${title} » enregistré. Ajoutez d'autres angles pour une reconnaissance plus sûre.`);
});

/* ---------- Navigation ---------- */
function route() {
  const s = location.hash === '#souvenirs';
  $('vExplorer').hidden = s; $('vSouvenirs').hidden = !s;
  $('tabE').toggleAttribute('aria-current', !s); $('tabS').toggleAttribute('aria-current', s);
  if (!s) $('tabE').setAttribute('aria-current', 'page'); else $('tabS').setAttribute('aria-current', 'page');
  if (s) stopLive();
  if (!s && cur) placeOverlay();
}
addEventListener('hashchange', route);

/* ---------- Démarrage ---------- */
(async () => {
  route();
  const ok = await openDB();
  $('dbNote').hidden = ok;
  const recs = await dbAll();
  mems = recs.map(r => ({ ...r, found: r.found || [], photos: r.photos || [] }));
  let i = 0;
  const total = mems.reduce((s, m) => s + m.photos.length, 0);
  for (const m of mems) for (const p of m.photos) {
    status(`Préparation des souvenirs… ${++i}/${total}`);
    try { await prepPhoto(p); } catch (e) {}
  }
  renderList();
  status(mems.length ? `${mems.length} lieu${mems.length > 1 ? 'x' : ''} en mémoire. Prenez une photo ou lancez la caméra.` : noMatchMsg());
})();
}
