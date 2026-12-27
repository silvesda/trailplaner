import { search, nameAt, route, metres, prepare } from './services.js';
import { toGpx, toFit } from './export.js';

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

const label = i => i === 0 ? 'A' : i === points.length - 1 ? 'B' : String(i);
const role = i => i === 0 ? 'Start' : i === points.length - 1 ? 'Ziel' : `Zwischenziel ${i}`;

function drawPins() {
  pins.clearLayers();
  points.forEach((p, i) => {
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
  L.popup({ closeButton: false }).setLatLng(latlng).setContent(el('div', { className: 'menu' },
    choose('Start hier', p => { points[0] = p; }),
    choose('Zwischenziel hier', p => {
      p.lat = latlng.lat; p.lon = latlng.lng;
      insertVia(p);
    }),
    choose('Ziel hier', p => { points[points.length - 1] = p; }),
  )).openOn(map);
});

// --- Waypoint inputs ---

function renderPoints() {
  $('points').replaceChildren(...points.map((p, i) => {
    const tools = el('div', { className: 'tools' });
    if (i) tools.append(el('button', {
      type: 'button', textContent: '↑', title: 'Nach oben', ariaLabel: `${role(i)} nach oben verschieben`,
      onclick: () => { [points[i - 1], points[i]] = [points[i], points[i - 1]]; changed(); },
    }));
    if (points.length > 2) tools.append(el('button', {
      type: 'button', textContent: '×', title: 'Entfernen', ariaLabel: `${role(i)} entfernen`,
      onclick: () => { points.splice(i, 1); changed(); },
    }));
    const input = el('input', { type: 'text', value: p.name || p.draft || '', placeholder: role(i), ariaLabel: role(i), enterKeyHint: 'search' });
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

let running;
async function changed(fit = false) {
  renderPoints(); drawPins(); saveHash();
  running?.abort();
  const set = points.filter(p => p.lat != null);
  if (set.length < 2) {
    current = null; line.clearLayers(); cursor.remove();
    $('result').hidden = true; $('empty').hidden = false; status();
    if (fit && set.length) map.setView([set[0].lat, set[0].lon], 14);
    return;
  }
  const { signal } = running = new AbortController();
  $('empty').hidden = true; $('result').classList.add('stale'); status('Route wird berechnet …');
  const slow = setTimeout(() => status('Route wird berechnet … Der Routing-Dienst ist gerade langsam.'), 8000);
  signal.addEventListener('abort', () => clearTimeout(slow));
  try {
    const avoid = document.querySelector('[name=avoid]:checked').value;
    const found = await route(set, { avoid, sac: $('sac').value }, signal);
    if (signal.aborted) return;
    current = { ...found, name: routeName(set) };
    status(); showRoute(fit);
  } catch (err) {
    if (signal.aborted) return;
    current = null; line.clearLayers(); cursor.remove(); $('result').hidden = true;
    status(err instanceof TypeError ? 'Der Routing-Dienst ist nicht erreichbar. Prüfe die Internetverbindung.' : err.message, true);
  } finally {
    clearTimeout(slow);
  }
}

// "Coop, Kölliken" → "Kölliken", so that watch and app show the places.
function routeName(set) {
  const town = p => /^-?\d/.test(p.name) ? 'Kartenpunkt' : p.name.split(',').pop().trim().replace(/^Parkplatz /, '');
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

$('form').onsubmit = e => e.preventDefault();
$('add').onclick = () => {
  points.splice(points.length - 1, 0, blank());
  renderPoints(); drawPins();
  $('points').children[points.length - 2].querySelector('input').focus();
};
$('reverse').onclick = () => { points.reverse(); changed(); };
$('clear').onclick = () => { points = [blank(), blank()]; changed(); };
$('example').onclick = () => { points = EXAMPLE.map(p => ({ ...p })); changed(true); };
$('sac').onchange = () => changed();
document.querySelectorAll('[name=avoid]').forEach(r => { r.onchange = () => changed(); });

function saveHash() {
  const q = new URLSearchParams();
  for (const p of points) if (p.lat != null) q.append('p', `${p.lat.toFixed(6)},${p.lon.toFixed(6)},${p.name}`);
  if (q.size) { q.set('a', document.querySelector('[name=avoid]:checked').value); q.set('t', $('sac').value); }
  history.replaceState(null, '', q.size ? `#${q}` : location.pathname + location.search);
}

function loadHash() {
  const q = new URLSearchParams(location.hash.slice(1));
  const saved = q.getAll('p').map(s => {
    const [lat, lon, ...name] = s.split(',');
    return { lat: Number(lat), lon: Number(lon), name: name.join(',') || `${lat}, ${lon}` };
  }).filter(p => Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180);
  if (!saved.length) return renderPoints();
  points = saved.length > 1 ? saved : [saved[0], blank()];
  for (const r of document.querySelectorAll('[name=avoid]')) if (r.value === q.get('a')) r.checked = true;
  if ([...$('sac').options].some(o => o.value === q.get('t'))) $('sac').value = q.get('t');
  changed(true);
}
prepare();
window.addEventListener('hashchange', loadHash);
loadHash();
