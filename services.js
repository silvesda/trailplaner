// Place search (Photon, Overpass) and routing (BRouter). All free services without API keys.

const PHOTON = 'https://photon.komoot.io';
const OVERPASS = 'https://overpass-api.de/api/interpreter';
const BROUTER = 'https://brouter.de/brouter';

const rad = Math.PI / 180;
export function metres(a, b) {
  const h = Math.sin((b.lat - a.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lon - a.lon) * rad / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}

async function getJson(url, options) {
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function place(feature) {
  const p = feature.properties;
  const [lon, lat] = feature.geometry.coordinates;
  const street = [p.street, p.housenumber].filter(Boolean).join(' ');
  const town = p.city || p.county || '';
  const title = p.name || street || town;
  const detail = [street !== title && street, [p.postcode, town !== title && town].filter(Boolean).join(' '), p.state]
    .filter(Boolean).join(', ');
  const name = town && !title.includes(town) ? `${title}, ${town}` : title;
  return { title, detail, name, lat, lon };
}

async function photon(query, near, limit, signal) {
  const q = new URLSearchParams({ q: query, limit, lang: 'de', lat: near.lat.toFixed(3), lon: near.lng.toFixed(3) });
  const seen = new Set();
  return (await getJson(`${PHOTON}/api/?${q}`, { signal })).features.map(place).filter(p => {
    const key = p.title + p.detail;
    return !seen.has(key) && seen.add(key);
  });
}

const PARKING = /\b(parkplatz|parkplätze|parking|parkfeld|parkhaus)\b/gi;
const COMPASS = ['nördlich', 'nordöstlich', 'östlich', 'südöstlich', 'südlich', 'südwestlich', 'westlich', 'nordwestlich'];

// Most car parks have no name, so the place search cannot find them. Look them up around the place instead.
async function parkings(centre, signal) {
  const query = `[out:json][timeout:15];nwr(around:1200,${centre.lat},${centre.lon})[amenity=parking][access!=private][access!=no];out center tags 60;`;
  const data = await getJson(OVERPASS, { method: 'POST', body: new URLSearchParams({ data: query }), signal });
  return data.elements.map(e => {
    const at = { lat: e.lat ?? e.center.lat, lon: e.lon ?? e.center.lon };
    const dist = metres(centre, at);
    const angle = Math.atan2((at.lon - centre.lon) * Math.cos(centre.lat * rad), at.lat - centre.lat) / rad;
    const where = `${Math.round(dist / 10) * 10} m ${COMPASS[Math.round((angle + 360) / 45) % 8]} von ${centre.title}`;
    const title = e.tags.name || `Parkplatz ${centre.title}`;
    const places = Number(e.tags.capacity);
    const detail = [where, e.tags.access === 'yes' && 'öffentlich', places && `${places} Plätze`].filter(Boolean).join(', ');
    // Clearly public car parks first, tiny ones last, then by distance.
    const rank = dist + (e.tags.access === 'yes' ? 0 : 1000) + (places && places < 5 ? 2000 : 0);
    return { title, detail, name: title, ...at, rank };
  }).sort((a, b) => a.rank - b.rank).slice(0, 6);
}

export async function search(query, near, signal) {
  const bare = query.replace(PARKING, ' ').replace(/\s+/g, ' ').trim();
  if (bare === query.trim() || !bare) return photon(query, near, 6, signal);
  const [direct, around] = await Promise.all([
    photon(query, near, 3, signal),
    photon(bare, near, 1, signal).then(r => r.length ? parkings(r[0], signal) : []),
  ]);
  return around.length ? [...around, ...direct] : direct.length ? direct : photon(bare, near, 6, signal);
}

// All ways a runner could use around the points, with their nodes. Each server limits the number of
// requests, so there are spares (the second one only knows Switzerland), and the last network is kept.
const NETWORK = [OVERPASS, 'https://overpass.osm.ch/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
let network = {};
export async function loadWays(points, radius, signal) {
  const around = `around:${Math.round(radius)},${points.map(p => `${p.lat.toFixed(4)},${p.lon.toFixed(4)}`).join(',')}`;
  const query = `[out:json][timeout:25];way(${around})[highway~"^(path|bridleway|track|footway|steps|primary|secondary|tertiary|unclassified|residential|living_street|service|pedestrian|cycleway|road|primary_link|secondary_link|tertiary_link)$"]`
    + '[footway!~"^(sidewalk|crossing)$"][service!~"^(parking_aisle|driveway|drive-through)$"][area!=yes];out body qt;node(w);out skel qt;';
  if (network.query === query) return network.elements;
  const ctl = new AbortController(), stop = () => ctl.abort();
  const late = setTimeout(stop, 40000);
  signal.addEventListener('abort', stop);
  const failed = [];
  const ask = async (url, i) => {
    // The next server starts when the one before has failed or has kept us waiting for 5 s.
    if (i) await Promise.race([new Promise(done => setTimeout(done, 5000 * i)), Promise.all(failed.slice(0, i))]);
    const { elements, remark } = await getJson(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal: ctl.signal });
    if (!elements.length || remark) throw new Error('incomplete');
    return elements;
  };
  try {
    const elements = await Promise.any(NETWORK.map((url, i) => {
      const answer = ask(url, i);
      failed[i] = new Promise(done => answer.catch(done));
      return answer;
    }));
    network = { query, elements };
    return elements;
  } catch {
    signal.throwIfAborted();
    throw new Error('Das Wegnetz liess sich nicht laden. Bitte in einer Minute nochmals versuchen.');
  } finally { clearTimeout(late); signal.removeEventListener('abort', stop); stop(); }
}
export async function nameAt(lat, lon) {
  try {
    const { features } = await getJson(`${PHOTON}/reverse?lat=${lat}&lon=${lon}&lang=de`);
    if (features.length) return place(features[0]).name;
  } catch { /* the coordinates are a good enough name */ }
  return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
}

// --- Routing ---

// The profile id is remembered between visits, together with the profile text it belongs to.
const store = {
  get() { try { return JSON.parse(localStorage.getItem('trail-profile')); } catch { return null; } },
  set(v) { try { localStorage.setItem('trail-profile', JSON.stringify(v)); } catch { /* private mode */ } },
};
let profile;
async function uploadProfile(fresh) {
  const res = await fetch('trail.brf');
  if (!res.ok) throw new Error('Das Trail-Profil konnte nicht geladen werden.');
  const text = await res.text();
  const saved = store.get();
  if (!fresh && saved?.text === text) return saved.id;
  const { profileid: id, error } = await getJson(`${BROUTER}/profile`, { method: 'POST', body: text });
  if (error || !id) throw new Error(`Das Trail-Profil wurde abgelehnt: ${error}`);
  store.set({ text, id });
  return id;
}
function loadProfile(fresh = false) {
  if (fresh || !profile) {
    const mine = profile = uploadProfile(fresh);
    mine.catch(() => { if (profile === mine) profile = undefined; }); // allow another try
  }
  return profile;
}
// Called on page load: the server can take several seconds, so do it while the user types.
export const prepare = () => { loadProfile(); };

const HARD = /surface=(asphalt|paved|concrete|paving_stones|sett|cobblestone|metal)\b/;
const ROAD = /highway=(trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|pedestrian|cycleway|road)/;
// Same rules as in trail.brf.
export function surfaceOf(tags) {
  if (HARD.test(tags)) return 'paved';
  if (/surface=/.test(tags)) return 'trail';
  if (ROAD.test(tags) || /tracktype=grade1\b/.test(tags)) return 'paved';
  if (/highway=(footway|steps)/.test(tags)) return 'unknown';
  return 'trail';
}

// The server drops requests at once when too many arrive.
const BUSY = /thread-priority/i;
function explain(text) {
  if (/not.mapped|position not/i.test(text)) return 'Ein Punkt liegt zu weit von einem Weg entfernt. Bitte verschieben.';
  if (/island|no track/i.test(text)) return 'Zwischen diesen Punkten gibt es keine begehbare Verbindung. Erlaube eine höhere Schwierigkeit oder verschiebe einen Punkt.';
  if (BUSY.test(text)) return 'Der Routing-Dienst ist gerade überlastet. Bitte in einer Minute nochmals versuchen.';
  if (/watchdog|timeout/i.test(text)) return 'Die Strecke ist zu lang für den Routing-Dienst. Setze Zwischenziele oder kürze die Route.';
  return null;
}

export async function route(points, { avoid, sac }, signal) {
  const params = new URLSearchParams({
    lonlats: points.map(p => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join('|'),
    alternativeidx: 0, format: 'geojson', 'profile:avoid_paved': avoid, 'profile:sac_limit': sac,
  });
  // Uploaded profiles expire on the server, which then answers with an empty error 500.
  for (const fresh of [false, true]) {
    const id = await loadProfile(fresh);
    signal.throwIfAborted();
    const ask = () => fetch(`${BROUTER}?${params}&profile=${id}`, { signal }).then(r => r.text());
    let text = await ask();
    if (BUSY.test(text)) {
      await new Promise(done => setTimeout(done, 1500));
      signal.throwIfAborted();
      text = await ask();
    }
    if (text.trimStart().startsWith('{')) return parse(JSON.parse(text));
    const reason = explain(text);
    if (reason) throw new Error(reason);
  }
  throw new Error('Der Routing-Dienst hat die Route nicht berechnet. Bitte später nochmals versuchen.');
}

function parse(json) {
  const { properties, geometry } = json.features[0];
  let dist = 0, ele = geometry.coordinates.find(c => c[2] != null)?.[2] ?? 0;
  const points = geometry.coordinates.map(([lon, lat, z], i, all) => {
    if (i) dist += metres({ lat: all[i - 1][1], lon: all[i - 1][0] }, { lat, lon });
    ele = z ?? ele;
    return { lat, lon, ele, dist };
  });

  // Each message row describes the stretch ending at its coordinate.
  const [head, ...rows] = properties.messages;
  const col = name => head.indexOf(name);
  const parts = [];
  let from = 0;
  for (const row of rows) {
    const lon = row[col('Longitude')] / 1e6, lat = row[col('Latitude')] / 1e6;
    let to = from;
    while (to < points.length && (Math.abs(points[to].lat - lat) > 2e-6 || Math.abs(points[to].lon - lon) > 2e-6)) to++;
    if (to >= points.length || to === from) continue;
    const kind = surfaceOf(row[col('WayTags')]);
    const prev = parts[parts.length - 1];
    if (prev?.kind === kind) prev.to = to; else parts.push({ kind, from, to });
    from = to;
  }
  if (!parts.length) parts.push({ kind: 'unknown', from: 0, to: points.length - 1 });
  parts[parts.length - 1].to = points.length - 1;

  const surfaces = { trail: 0, paved: 0, unknown: 0 };
  for (const p of parts) surfaces[p.kind] += points[p.to].dist - points[p.from].dist;

  const ascent = Number(properties['filtered ascend']);
  return {
    points, parts, surfaces, ascent,
    descent: Math.max(0, Math.round(ascent - (points[points.length - 1].ele - points[0].ele))),
    distance: Number(properties['track-length']),
  };
}
