import { search, nameAt, route, metres, prepare } from './services.js';
import { toGpx, toFit } from './export.js';
import { findLoop, routeLoop, pavedShare, PAVED_LIMIT } from './yenz.js';

const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const nf = (v, digits = 0) => v.toLocaleString('de-CH', { minimumFractionDigits: digits, maximumFractionDigits: digits });

const KINDS = { trail: 'Naturweg', paved: 'Asphalt / Hartbelag', unknown: 'Unklar' };
const EXAMPLE = [
  { name: 'Coop, Kölliken', lat: 47.334174, lon: 8.025117 },
  { name: 'Parkplatz Barmelweid', lat: 47.42181, lon: 7.976274 },
];
const blank = () => ({ name: '' });

let points = [blank(), blank()];
// Yenz, the round trip. target: optional place on the way; vias: points of the loop on display, target included;
// used: point lists of the loops already shown.
let loopMode = false;
const loop = { start: blank(), target: blank(), vias: null, avoid: null, used: [] };
const stops = () => loopMode ? [loop.start, loop.target] : points;
const target = () => loop.target.lat == null ? null : loop.target;
let current = null; // last computed route

// --- Map ---

const map = L.map('map', { zoomControl: false }).setView([47.38, 8.0], 12);
L.control.zoom({ position: 'topright' }).addTo(map);
L.control.scale({ imperial: false }).addTo(map);
const swisstopo = (layer, ext, opts) => L.tileLayer(
  `https://wmts.geo.admin.ch/1.0.0/${layer}/default/current/3857/{z}/{x}/{y}.${ext}`,
  { attribution: '© <a href="https://www.swisstopo.admin.ch">swisstopo</a>', maxZoom: 18, ...opts });
const osmCredit = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
const base = swisstopo('ch.swisstopo.pixelkarte-farbe', 'jpeg').addTo(map);
L.control.layers({
  'Landeskarte (Schweiz)': base,
  'Luftbild (Schweiz)': swisstopo('ch.swisstopo.swissimage', 'jpeg'),
  'OpenStreetMap': L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: osmCredit }),
  'OpenTopoMap': L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17, attribution: `${osmCredit}, © OpenTopoMap` }),
}, {
  'Wanderwege (Schweiz)': swisstopo('ch.swisstopo.swisstlm3d-wanderwege', 'png'),
}).addTo(map);
map.attributionControl.addAttribution(`Routen ${osmCredit}`);

const pins = L.layerGroup().addTo(map);
const line = L.featureGroup().addTo(map);
const cursor = L.circleMarker([0, 0], { radius: 7, color: '#fff', weight: 2, fillColor: '#191919', fillOpacity: 1, interactive: false });

const label = i => loopMode ? 'YZ'[i] : i === 0 ? 'A' : i === points.length - 1 ? 'B' : String(i);
const role = i => i === 0 ? 'Start' : loopMode ? 'Ziel unterwegs' : i === points.length - 1 ? 'Ziel' : `Zwischenziel ${i}`;

function drawPins() {
  pins.clearLayers();
  stops().forEach((p, i) => {
    if (p.lat == null) return;
    const icon = L.divIcon({ className: 'pin', html: `<span class="badge">${label(i)}</span>`, iconSize: [26, 26] });
    L.marker([p.lat, p.lon], { icon, draggable: true, title: `${role(i)}: ${p.name}`, alt: role(i) })
      .on('dragend', e => { const { lat, lng } = e.target.getLatLng(); setPoint(p, lat, lng); })
      .addTo(pins);
  });
}

async function setPoint(p, lat, lon) {
  Object.assign(p, { lat, lon, name: `${lat.toFixed(5)}, ${lon.toFixed(5)}` });
  changed();
  const name = await nameAt(lat, lon);
  if (p.lat === lat && p.lon === lon) { p.name = name; renderPoints(); drawPins(); saveHash(); }
}

// Inserts a stopover where it lengthens the straight-line order the least.
function insertVia(p) {
  const legs = points.slice(1).map((b, i) => {
    const a = points[i];
    if (a.lat == null || b.lat == null) return { at: i + 1, extra: Infinity };
    return { at: i + 1, extra: metres(a, p) + metres(p, b) - metres(a, b) };
  });
  points.splice(legs.reduce((m, l) => l.extra < m.extra ? l : m).at, 0, p);
}

map.on('click', ({ latlng }) => {
  const choose = (text, action) => el('button', {
    type: 'button', textContent: text,
    onclick: () => { map.closePopup(); const p = blank(); action(p); setPoint(p, latlng.lat, latlng.lng); },
  });
  const start = choose('Start hier', p => { if (loopMode) loop.start = p; else points[0] = p; });
  L.popup({ closeButton: false }).setLatLng(latlng).setContent(el('div', { className: 'menu' }, start, ...(loopMode ? [
    choose('Ziel unterwegs hier', p => { loop.target = p; }),
  ] : [
    choose('Zwischenziel hier', p => {
      p.lat = latlng.lat; p.lon = latlng.lng;
      insertVia(p);
    }),
    choose('Ziel hier', p => { points[points.length - 1] = p; }),
  ]))).openOn(map);
});

// --- Waypoint inputs ---

function renderPoints() {
  $('points').replaceChildren(...stops().map((p, i) => {
    const tools = el('div', { className: 'tools' });
    if (loopMode) {
      if (!i) tools.append(locateButton());
      else if (p.name || p.draft) tools.append(el('button', {
        type: 'button', textContent: '×', title: 'Entfernen', ariaLabel: 'Ziel unterwegs entfernen',
        onclick: () => { loop.target = blank(); changed(); },
      }));
    } else if (i) tools.append(el('button', {
      type: 'button', textContent: '↑', title: 'Nach oben', ariaLabel: `${role(i)} nach oben verschieben`,
      onclick: () => { [points[i - 1], points[i]] = [points[i], points[i - 1]]; changed(); },
    }));
    if (!loopMode && points.length > 2) tools.append(el('button', {
      type: 'button', textContent: '×', title: 'Entfernen', ariaLabel: `${role(i)} entfernen`,
      onclick: () => { points.splice(i, 1); changed(); },
    }));
    const input = el('input', { type: 'text', value: p.name || p.draft || '', placeholder: !loopMode ? role(i) : i ? 'Ziel unterwegs (freiwillig)' : 'Mein Standort', ariaLabel: role(i), enterKeyHint: 'search' });
    const row = el('li', { className: 'point' }, el('span', { className: 'badge', textContent: label(i) }), input, tools);
    combobox(row, input, p, i);
    return row;
  }));
}

function combobox(row, input, p, index) {
  const list = el('ul', { className: 'suggest', id: `suggest-${index}`, role: 'listbox', hidden: true });
  row.append(list);
  for (const [k, v] of Object.entries({ role: 'combobox', 'aria-autocomplete': 'list', 'aria-controls': list.id, 'aria-expanded': 'false' })) input.setAttribute(k, v);
  let hits = [], active = 0, timer, ctl, enterPending = false;

  const close = () => {
    clearTimeout(timer); ctl?.abort(); enterPending = false;
    list.hidden = true; input.setAttribute('aria-expanded', 'false');
  };
  const pick = hit => { close(); Object.assign(p, { name: hit.name, lat: hit.lat, lon: hit.lon }); changed(true); };
  const show = note => {
    list.replaceChildren(...(note ? [el('li', { className: 'note', textContent: note })] : hits.map((h, i) => {
      const li = el('li', { id: `${list.id}-${i}`, role: 'option', ariaSelected: String(i === active) }, h.title, el('small', { textContent: h.detail }));
      li.onpointerdown = e => { e.preventDefault(); pick(h); };
      return li;
    })));
    list.hidden = false; input.setAttribute('aria-expanded', 'true');
    if (hits.length && !note) {
      input.setAttribute('aria-activedescendant', `${list.id}-${active}`);
      list.children[active].scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  };
  const lookup = async () => {
    const query = input.value.trim();
    ctl?.abort(); ctl = new AbortController();
    const { signal } = ctl;
    try {
      const found = await search(query, map.getCenter(), signal);
      if (signal.aborted) return;
      hits = found; active = 0;
      if (enterPending && hits.length) return pick(hits[0]);
      enterPending = false;
      show(hits.length ? '' : 'Nichts gefunden. Tippe den Punkt auf der Karte an.');
    } catch (err) {
      if (signal.aborted) return;
      enterPending = false;
      show('Die Suche ist gerade nicht erreichbar. Tippe den Punkt auf der Karte an.');
    }
  };

  input.oninput = () => {
    p.draft = input.value; // survives a re-render while no suggestion is chosen yet
    clearTimeout(timer); ctl?.abort(); hits = []; enterPending = false;
    if (input.value.trim().length < 3) return close();
    timer = setTimeout(lookup, 350);
  };
  input.onfocus = () => {
    input.select();
    if (!p.name && input.value.trim().length >= 3) lookup();
  };
  input.onblur = () => {
    close();
    if (!input.value.trim() && p.lat != null) {
      Object.assign(p, { name: '', lat: null, lon: null });
      setTimeout(changed); // let the click that caused the blur finish first
    } else if (p.name) input.value = p.name;
    else if (input.value.trim()) status(`${role(index)}: Bitte einen Vorschlag aus der Liste wählen.`, true);
  };
  input.onkeydown = e => {
    if (e.key === 'Escape') close();
    if (e.key === 'Enter') {
      e.preventDefault();
      if (hits.length) pick(hits[active]);
      else if (input.value.trim().length >= 3 && input.value !== p.name) { clearTimeout(timer); enterPending = true; lookup(); }
    }
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step && hits.length) { e.preventDefault(); active = (active + step + hits.length) % hits.length; show(); }
  };
}

// --- Route ---

function status(text = '', error = false) {
  $('status').textContent = text;
  $('status').classList.toggle('error', error);
}

function noRoute() {
  current = null; line.clearLayers(); cursor.remove();
  $('result').hidden = true; $('empty').hidden = false; status();
}

let running;
async function changed(fit = false) {
  if (loopMode) return loopChanged(fit);
  renderPoints(); drawPins(); saveHash();
  running?.abort();
  const set = points.filter(p => p.lat != null);
  if (set.length < 2) {
    noRoute();
    if (fit && set.length) map.setView([set[0].lat, set[0].lon], 14);
    return;
  }
  const { signal } = running = new AbortController();
  $('empty').hidden = true; $('result').classList.add('stale'); status('Route wird berechnet …');
  const slow = setTimeout(() => status('Route wird berechnet … Der Routing-Dienst ist gerade langsam.'), 8000);
  signal.addEventListener('abort', () => clearTimeout(slow));
  try {
    const found = settings().strict ? await leastAsphalt(set, signal) : await route(set, settings(), signal);
    if (signal.aborted) return;
    current = { ...found, name: routeName(set) };
    asphaltNote(found, 'Route'); showRoute(fit);
  } catch (err) {
    if (signal.aborted) return;
    current = null; line.clearLayers(); cursor.remove(); $('result').hidden = true;
    status(failText(err), true);
  } finally {
    clearTimeout(slow);
  }
}

// "Maximal" from A to B: the shortest route under the limit, or else the one with the lowest share.
async function leastAsphalt(set, signal) {
  const all = await Promise.allSettled([12, 30, 80].map(avoid => route(set, { ...settings(), avoid }, signal)));
  const found = all.filter(r => r.status === 'fulfilled').map(r => r.value);
  if (!found.length) throw all[0].reason;
  const fine = found.filter(r => pavedShare(r) < PAVED_LIMIT);
  return fine.length ? fine.reduce((a, b) => b.distance < a.distance ? b : a)
    : found.reduce((a, b) => pavedShare(b) < pavedShare(a) ? b : a);
}

// Says so if "Maximal" could not keep its promise, or only because the surface of some ways is unknown.
function asphaltNote(track, what, more = '') {
  const share = pavedShare(track), open = track.surfaces.unknown;
  if (settings().strict && share >= PAVED_LIMIT) {
    const total = track.surfaces.trail + track.surfaces.paved + open;
    // Longer loops mostly add natural ways, so a bit more than the plain ratio should do.
    const tip = loopMode ? `Starte am Ortsrand oder wähle etwa ${nf(Math.ceil(share * total / 1000 / PAVED_LIMIT * 1.1))} km.` : 'Ein Start oder Ziel am Ortsrand hilft oft.';
    status(`${more} Unter 5 % Asphalt habe ich nichts gefunden: Diese ${what} hat ${nf(Math.max(share * 100, 5), 1)} % (${nf(share * total / 1000, 1)} km). ${tip}`.trim(), true);
  } else if (settings().strict && share + open / track.points[track.points.length - 1].dist >= PAVED_LIMIT) {
    status(`${more} Bei ${nf(open / 1000, 1)} km ist der Belag unklar, dort kann zusätzlich Asphalt sein.`.trim());
  } else status(more);
}
const failText = err => err instanceof TypeError ? 'Der Routing-Dienst ist nicht erreichbar. Prüfe die Internetverbindung.' : err.message;

// "Coop, Kölliken" → "Kölliken", so that watch and app show the places.
const town = p => /^-?\d/.test(p.name) ? 'Kartenpunkt' : p.name.split(',').pop().trim().replace(/^Parkplatz /, '');
function routeName(set) {
  return `Trail ${town(set[0])} – ${town(set[set.length - 1])}`;
}

function showRoute(fit) {
  const { points: pts, parts, surfaces, distance, ascent, descent } = current;
  const css = getComputedStyle(document.documentElement);
  const colour = kind => css.getPropertyValue(`--${kind}`).trim();

  line.clearLayers();
  L.polyline(pts.map(p => [p.lat, p.lon]), { color: '#191919', weight: 8, interactive: false }).addTo(line);
  for (const { kind, from, to } of parts) {
    L.polyline(pts.slice(from, to + 1).map(p => [p.lat, p.lon]),
      { color: colour(kind), weight: 5, lineCap: 'butt', interactive: false }).addTo(line);
  }
  if (fit) map.fitBounds(line.getBounds(), { padding: [40, 40] });

  const unit = (value, u) => [value, el('small', { textContent: ` ${u}` })];
  $('dist').replaceChildren(...unit(nf(distance / 1000, 1), 'km'));
  $('up').replaceChildren(...unit(nf(ascent), 'm'));
  $('down').replaceChildren(...unit(nf(descent), 'm'));

  const sum = surfaces.trail + surfaces.paved + surfaces.unknown;
  const used = Object.keys(KINDS).filter(k => surfaces[k] > 0);
  const swatch = k => { const i = el('i'); i.style.background = `var(--${k})`; return i; };
  $('bar').replaceChildren(...used.map(k => { const i = swatch(k); i.style.flex = `${surfaces[k]} 0 0`; return i; }));
  $('legend').replaceChildren(...used.map(k => el('li', {}, swatch(k), KINDS[k],
    el('b', { textContent: `${nf(surfaces[k] / 1000, 1)} km` }), el('em', { textContent: `${nf(surfaces[k] / sum * 100)} %` }))));

  $('result').hidden = false; $('result').classList.remove('stale');
  drawChart();
}

// --- Yenz: round trip from the current position ---

const settings = () => ({ strict: $('strict').checked, avoid: $('strict').checked ? 80 : 4, sac: $('sac').value });
const loopName = track => `Yenz ${town(loop.start)}${target() ? ` via ${town(loop.target)}` : ''} ${nf(track.distance / 1000, 1)} km`;
// NaN if the text is not a number; null if the field is empty.
const wish = id => $(id).validity.badInput ? NaN : $(id).value === '' ? null : Number($(id).value);

function goButton(searching = false) {
  $('go').textContent = searching ? 'Suche stoppen' : loop.vias ? 'Andere Runde suchen' : 'Yenz starten';
  $('go').classList.toggle('stop', searching);
}

// Start, wishes or options are different now: the loop on display no longer belongs to them.
function loopChanged(fit = false) {
  running?.abort(); running = null;
  loop.vias = null; loop.used = [];
  renderPoints(); drawPins(); saveHash(); noRoute(); goButton();
  if (fit && loop.start.lat != null) map.setView([loop.start.lat, loop.start.lon], 14);
}

function position() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('Dieser Browser kennt keine Standortabfrage. Gib den Start ein oder tippe ihn auf der Karte an.'));
    navigator.geolocation.getCurrentPosition(resolve, err => reject(new Error(err.code === 1
      ? 'Der Standort ist für diese Website gesperrt. Erlaube ihn in den Browser-Einstellungen, gib den Start ein oder tippe ihn auf der Karte an.'
      : 'Der Standort liess sich nicht bestimmen. Gib den Start ein oder tippe ihn auf der Karte an.')),
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
  });
}

// Fills the start with the current position. Resolves to false if that failed or was cancelled.
async function locate() {
  loopChanged();
  const { signal } = running = new AbortController();
  goButton(true); status('Standort wird abgefragt …');
  try {
    const { coords } = await position();
    if (signal.aborted) return false;
    loop.start = { lat: coords.latitude, lon: coords.longitude, name: 'Mein Standort' };
    loopChanged(true);
    if (coords.accuracy > 200) status(`Der Standort ist nur auf ${nf(coords.accuracy)} m genau. Bei Bedarf den Punkt auf der Karte verschieben.`);
    const p = loop.start, name = await nameAt(p.lat, p.lon);
    if (loop.start !== p) return false;
    if (!/^-?\d/.test(name)) p.name = name;
    renderPoints(); drawPins(); saveHash();
    return true;
  } catch (err) {
    if (!signal.aborted) { running = null; goButton(); status(err.message, true); }
    return false;
  }
}

function locateButton() {
  const button = el('button', { type: 'button', title: 'Mein Standort', ariaLabel: 'Start auf meinen Standort setzen', onclick: locate });
  button.innerHTML = '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="10" cy="10" r="5.5"/><circle cx="10" cy="10" r="1.8" fill="currentColor"/><path d="M10 1v3.5M10 15.5V19M1 10h3.5M15.5 10H19"/></svg>';
  return button;
}

async function searchLoop() {
  const km = wish('km'), hm = wish('hm');
  if (!(km >= 2 && km <= 50)) { status('Bitte eine Distanz von 2 bis 50 km eingeben.', true); return $('km').focus(); }
  if (hm != null && !(hm >= 0 && hm <= 5000)) { status('Bitte einen Aufstieg von 0 bis 5000 m eingeben oder das Feld leer lassen.', true); return $('hm').focus(); }
  if (loop.start.lat == null) {
    if (loop.start.draft?.trim()) return status('Start: Bitte einen Vorschlag aus der Liste wählen.', true);
    if (!await locate()) return;
  }
  if (!target() && loop.target.draft?.trim()) return status('Ziel unterwegs: Bitte einen Vorschlag aus der Liste wählen oder das Feld leeren.', true);

  const { signal } = running = new AbortController();
  $('empty').hidden = true; $('result').classList.add('stale'); goButton(true);
  // On a phone the result would appear below the screen.
  if (matchMedia('(max-width: 800px)').matches) $('go').scrollIntoView({ behavior: 'smooth', block: 'start' });
  const wanted = `${nf(km, km % 1 ? 1 : 0)} km${hm == null ? '' : ` und ${nf(hm)} m Aufstieg`}`;
  let shown = null;
  const progress = () => status(`Yenz sucht eine Runde mit ${wanted}. Das dauert meist unter einer Minute.${shown
    ? ` Bisher: ${nf(shown.track.distance / 1000, 1)} km, ${nf(shown.track.ascent)} m.` : ''}`);
  progress();
  const show = found => {
    shown = found; loop.vias = found.vias; loop.avoid = found.avoid;
    current = { ...found.track, name: loopName(found.track) };
    showRoute(true); $('result').classList.add('stale'); progress();
  };
  const settle = () => { // keep what is on display, also after a stop
    $('result').classList.remove('stale');
    if (shown) loop.used = [...loop.used, current.points].slice(-3);
    saveHash(); goButton();
  };
  signal.addEventListener('abort', () => { if (signal.reason === 'stop') { settle(); status(); if (!current) noRoute(); } });
  try {
    const best = await findLoop(loop.start, { distance: km * 1000, ascent: hm, target: target() }, settings(), loop.used, signal, show);
    settle();
    const off = Math.abs(best.track.distance / 1000 - km) > km * 0.07 || (hm != null && Math.abs(best.track.ascent - hm) > Math.max(50, hm * 0.12));
    asphaltNote(best.track, 'Runde', best.tooFar
      ? `Bis ${loop.target.name} und zurück sind es mit dieser Asphalt-Einstellung ${nf(best.track.distance / 1000, 1)} km, mehr als die gewünschten ${nf(km, km % 1 ? 1 : 0)} km.`
      : off && !(settings().strict && pavedShare(best.track) >= PAVED_LIMIT) ? `Das ist die beste gefundene Runde für ${wanted}. Eine andere Runde oder andere Werte passen vielleicht besser.` : '');
  } catch (err) {
    if (signal.aborted) return;
    if (current) settle(); else noRoute();
    goButton(); status(failText(err), true);
  } finally {
    if (running?.signal === signal) running = null;
  }
}

// Shows the loop of a shared link again, without a new search.
async function restoreLoop(vias) {
  loop.vias = vias;
  const { signal } = running = new AbortController();
  $('empty').hidden = true; goButton(true); status('Runde wird geladen …');
  signal.addEventListener('abort', () => { if (signal.reason === 'stop') loopChanged(true); });
  try {
    const track = await routeLoop(loop.start, vias, target(), { ...settings(), avoid: loop.avoid ?? settings().avoid }, signal);
    signal.throwIfAborted();
    current = { ...track, name: loopName(track) };
    loop.used = [track.points];
    running = null; asphaltNote(track, 'Runde'); goButton(); showRoute(true);
  } catch (err) {
    if (signal.aborted) return;
    loopChanged(true); status(failText(err), true);
  }
}

function setMode(on) {
  loopMode = on;
  document.querySelector(`[name=mode][value=${on ? 'yenz' : 'ab'}]`).checked = true;
  $('abTools').hidden = $('example').hidden = on;
  $('yenzTools').hidden = $('go').hidden = !on;
  $('hint').textContent = on
    ? 'Yenz sucht eine Runde, die am Start wieder endet. Ohne Eingabe startet sie an deinem Standort; der Browser fragt dafür um Erlaubnis. Ein Ziel unterwegs liegt auf der Runde oder ist der Umkehrpunkt, wenn die Distanz nur knapp reicht.'
    : 'Start und Ziel eingeben oder auf die Karte tippen.';
}

// --- Elevation profile ---

function drawChart() {
  if (!current || $('result').hidden) return;
  const box = $('chart');
  const { points: pts, parts } = current;
  const W = box.clientWidth, H = box.clientHeight, left = 38, right = 6, top = 8, bottom = 22;
  const total = pts[pts.length - 1].dist;
  let lo = Infinity, hi = -Infinity;
  for (const p of pts) { lo = Math.min(lo, p.ele); hi = Math.max(hi, p.ele); }
  const nice = (span, n) => { const s = span / n, m = 10 ** Math.floor(Math.log10(s)); return [1, 2, 5, 10].find(f => f * m >= s) * m; };
  const stepY = Math.max(10, nice(Math.max(hi - lo, 40), 4));
  const y0 = Math.floor(lo / stepY) * stepY, y1 = Math.max(Math.ceil(hi / stepY), lo / stepY + 1) * stepY;
  const x = d => left + d / (total || 1) * (W - left - right);
  const y = e => H - bottom - (e - y0) / (y1 - y0) * (H - top - bottom);

  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  const add = (tag, attrs, text) => {
    const n = document.createElementNS(NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (text != null) n.textContent = text;
    svg.append(n);
    return n;
  };
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `Höhenprofil: tiefster Punkt ${nf(lo)} m, höchster Punkt ${nf(hi)} m auf ${nf(total / 1000, 1)} km`);
  for (let v = y0; v <= y1; v += stepY) {
    add('line', { class: v === y0 ? 'base' : 'grid', x1: left, x2: W - right, y1: y(v), y2: y(v) });
    add('text', { x: left - 6, y: y(v) + 4, 'text-anchor': 'end' }, nf(v));
  }
  const km = total / 1000, stepX = nice(km, 5), digits = stepX < 1 ? 1 : 0;
  for (let v = 0; v <= km; v += stepX) {
    const unit = v + stepX > km;
    add('text', { x: x(v * 1000), y: H - 5, 'text-anchor': v === 0 ? 'start' : x(v * 1000) > W - 30 ? 'end' : 'middle' }, nf(v, digits) + (unit ? ' km' : ''));
  }
  const path = (from, to) => pts.slice(from, to + 1).map((p, i) => `${i ? 'L' : 'M'}${x(p.dist).toFixed(1)} ${y(p.ele).toFixed(1)}`).join('');
  add('path', { class: 'area', d: `${path(0, pts.length - 1)}L${x(total)} ${y(y0)}L${x(0)} ${y(y0)}Z` });
  for (const { kind, from, to } of parts) add('path', { class: 'seg', d: path(from, to), stroke: `var(--${kind})` });
  const cross = add('line', { class: 'cross', y1: top, y2: H - bottom, visibility: 'hidden' });
  const dot = add('circle', { class: 'dot', r: 5, visibility: 'hidden' });
  const tip = el('div', { className: 'tip', hidden: true });
  box.replaceChildren(svg, tip);

  box.onpointermove = box.onpointerdown = e => {
    const px = e.clientX - box.getBoundingClientRect().left;
    const d = Math.max(0, Math.min(1, (px - left) / (W - left - right))) * total;
    let a = 0, b = pts.length - 1;
    while (b - a > 1) { const m = (a + b) >> 1; if (pts[m].dist < d) a = m; else b = m; }
    const i = d - pts[a].dist < pts[b].dist - d ? a : b, p = pts[i];
    const { kind } = parts.find(s => i <= s.to);
    const cx = x(p.dist);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx);
    dot.setAttribute('cx', cx); dot.setAttribute('cy', y(p.ele)); dot.setAttribute('fill', `var(--${kind})`);
    cross.setAttribute('visibility', 'visible'); dot.setAttribute('visibility', 'visible');
    tip.replaceChildren(`${nf(p.dist / 1000, 1)} km, ${nf(p.ele)} m`, el('br'), KINDS[kind]);
    tip.hidden = false;
    tip.style.left = `${cx > W / 2 ? cx - tip.offsetWidth - 10 : cx + 10}px`;
    cursor.setLatLng([p.lat, p.lon]).addTo(map);
  };
  box.onpointerleave = () => {
    tip.hidden = true; cursor.remove();
    cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden');
  };
}
new ResizeObserver(drawChart).observe($('chart'));
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => current && showRoute(false));

// --- Downloads ---

function download(data, ext, type) {
  const file = current.name.toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const url = URL.createObjectURL(new Blob([data], { type }));
  el('a', { href: url, download: `${file}.${ext}` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
$('gpx').onclick = () => download(toGpx(current), 'gpx', 'application/gpx+xml');
$('fit').onclick = () => download(toFit(current), 'fit', 'application/octet-stream');

// --- Controls and shareable link ---

$('form').noValidate = true; // the messages appear in the status line instead
$('form').onsubmit = e => {
  e.preventDefault();
  if (!loopMode) return;
  if (running) { const r = running; running = null; r.abort('stop'); goButton(); } else searchLoop();
};
document.querySelectorAll('[name=mode]').forEach(r => { r.onchange = () => { running?.abort(); setMode(r.value === 'yenz'); changed(true); }; });
$('km').oninput = $('hm').oninput = () => { if (loop.vias || running) loopChanged(); else saveHash(); };
$('add').onclick = () => {
  points.splice(points.length - 1, 0, blank());
  renderPoints(); drawPins();
  $('points').children[points.length - 2].querySelector('input').focus();
};
$('reverse').onclick = () => { points.reverse(); changed(); };
$('clear').onclick = () => { points = [blank(), blank()]; changed(); };
$('example').onclick = () => { points = EXAMPLE.map(p => ({ ...p })); changed(true); };
$('sac').onchange = () => changed();
$('strict').onchange = () => changed();

function saveHash() {
  const q = new URLSearchParams();
  if (loopMode) {
    q.set('yenz', $('km').value); q.set('hm', $('hm').value);
    const at = p => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
    if (loop.start.lat != null) {
      q.append('p', `${at(loop.start)},${loop.start.name}`);
      for (const v of loop.vias ?? []) q.append('v', at(v));
    }
    if (target()) {
      q.set('z', `${at(loop.target)},${loop.target.name}`);
    }
    q.set('a', settings().strict ? 'max' : 'normal'); q.set('t', settings().sac);
    if (loop.vias && loop.avoid && loop.avoid !== settings().avoid) q.set('g', loop.avoid);
    return history.replaceState(null, '', `#${q}`);
  }
  for (const p of points) if (p.lat != null) q.append('p', `${p.lat.toFixed(6)},${p.lon.toFixed(6)},${p.name}`);
  if (q.size) { q.set('a', settings().strict ? 'max' : 'normal'); q.set('t', $('sac').value); }
  history.replaceState(null, '', q.size ? `#${q}` : location.pathname + location.search);
}

function loadHash() {
  const q = new URLSearchParams(location.hash.slice(1));
  const places = key => q.getAll(key).map(s => {
    const [lat, lon, ...name] = s.split(',');
    return { lat: Number(lat), lon: Number(lon), name: name.join(',') || `${lat}, ${lon}` };
  }).filter(p => Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180);
  const saved = places('p');
  setMode(q.has('yenz'));
  if (!saved.length && !loopMode) return renderPoints();
  if (q.has('a')) $('strict').checked = q.get('a') === 'max';
  if ([...$('sac').options].some(o => o.value === q.get('t'))) $('sac').value = q.get('t');
  if (!loopMode) {
    points = saved.length > 1 ? saved : [saved[0], blank()];
    return changed(true);
  }
  $('km').value = q.get('yenz'); $('hm').value = q.get('hm') ?? '';
  loop.start = saved[0] ?? blank();
  loop.target = places('z')[0] ?? blank();
  const vias = q.getAll('v').map(s => { const [lat, lon] = s.split(',').map(Number); return { lat, lon }; })
    .filter(v => Math.abs(v.lat) <= 90 && Math.abs(v.lon) <= 180);
  loopChanged(true);
  loop.avoid = Number(q.get('g')) || null;
  if (saved.length && vias.length) { restoreLoop(vias); saveHash(); }
}
prepare();
window.addEventListener('hashchange', loadHash);
loadHash();
