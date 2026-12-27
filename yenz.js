// Yenz: finds a round trip from one start point with a wanted distance and ascent.
//
// BRouter can only connect given points, so this module proposes the points: it sketches many random
// loops, estimates their ascent with an elevation model, has the most promising ones routed, and
// learns from the results for the next round.

import { route, metres } from './services.js';

const PER_ROUND = 3;  // routed at the same time, to go easy on the free server
const ROUNDS = 4;
const SKETCHES = 700;

const rad = Math.PI / 180;
const M_PER_DEG = 111195;
const move = (o, east, north) => ({
  lat: o.lat + north / M_PER_DEG,
  lon: o.lon + east / (M_PER_DEG * Math.cos(o.lat * rad)),
});

// --- Elevation model (public Terrarium tiles) ---

async function loadTerrain(centre, reach, signal) {
  const zoom = reach < 7000 ? 12 : 11, n = 2 ** zoom;
  const px = p => ({
    x: (p.lon + 180) / 360 * n * 256,
    y: (1 - Math.asinh(Math.tan(p.lat * rad)) / Math.PI) / 2 * n * 256,
  });
  const a = px(move(centre, -reach, reach)), b = px(move(centre, reach, -reach));
  const tiles = new Map(), jobs = [];
  for (let x = Math.floor(a.x / 256); x <= Math.floor(b.x / 256); x++) {
    for (let y = Math.floor(a.y / 256); y <= Math.floor(b.y / 256); y++) {
      jobs.push((async () => {
        const res = await fetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${zoom}/${x}/${y}.png`, { signal });
        if (!res.ok) return;
        const image = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none' });
        const canvas = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(image, 0, 0);
        tiles.set(`${x}/${y}`, ctx.getImageData(0, 0, 256, 256).data);
      })());
    }
  }
  // Without the model the search still works, it just needs more luck with the ascent.
  await Promise.allSettled(jobs);
  signal.throwIfAborted();
  return p => {
    const { x, y } = px(p);
    const data = tiles.get(`${Math.floor(x / 256)}/${Math.floor(y / 256)}`);
    if (!data) return 0;
    const i = ((Math.floor(y) & 255) * 256 + (Math.floor(x) & 255)) * 4;
    return data[i] * 256 + data[i + 1] + data[i + 2] / 256 - 32768;
  };
}

// Sum of all climbs, ignoring ups and downs of less than 10 m.
function climb(elevations) {
  let low = elevations[0], high = low, rising = false, sum = 0;
  for (const e of elevations) {
    if (rising) {
      if (e > high) high = e;
      else if (high - e >= 10) { sum += high - low; low = e; rising = false; }
    } else if (e < low) low = e;
    else if (e - low >= 10) { high = e; rising = true; }
  }
  return rising ? sum + high - low : sum;
}

// --- Routed loops ---

const same = (a, b) => Math.abs(a.lat - b.lat) < 1.5e-6 && Math.abs(a.lon - b.lon) < 1.5e-6;

// A proposed point often lies off the loop, so the route runs to it and straight back. Cut those dead ends.
export function trimSpurs(track) {
  const kinds = [];
  for (const { kind, from, to } of track.parts) for (let i = from + 1; i <= to; i++) kinds[i] = kind;
  const kept = [];
  track.points.forEach((p, i) => {
    if (kept.length && same(kept[kept.length - 1].p, p)) return;
    if (kept.length > 1 && same(kept[kept.length - 2].p, p)) kept.pop();
    else kept.push({ p, kind: kinds[i] });
  });
  if (kept.length < 3) return track;

  let dist = 0;
  const points = kept.map(({ p }, i) => {
    if (i) dist += metres(kept[i - 1].p, p);
    return { ...p, dist };
  });
  const parts = [], surfaces = { trail: 0, paved: 0, unknown: 0 };
  for (let i = 1; i < kept.length; i++) {
    const { kind } = kept[i], prev = parts[parts.length - 1];
    surfaces[kind] += points[i].dist - points[i - 1].dist;
    if (prev?.kind === kind) prev.to = i; else parts.push({ kind, from: i - 1, to: i });
  }
  const cut = climb(track.points.map(p => p.ele)) - climb(points.map(p => p.ele));
  const ascent = Math.max(0, Math.round(track.ascent - cut));
  return {
    points, parts, surfaces, ascent,
    descent: Math.max(0, Math.round(ascent - (points[points.length - 1].ele - points[0].ele))),
    distance: Math.round(track.distance - (track.points[track.points.length - 1].dist - dist)),
  };
}

// Share of the loop that runs on ways it has already used.
function repeated(points) {
  const seen = new Set();
  let twice = 0;
  for (let i = 1; i < points.length; i++) {
    const key = [points[i - 1], points[i]].map(p => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`).sort().join();
    if (seen.has(key)) twice += points[i].dist - points[i - 1].dist; else seen.add(key);
  }
  return twice / points[points.length - 1].dist;
}

// Calculates a loop whose points are already known, for example from a shared link.
export async function routeLoop(start, vias, options, signal) {
  return trimSpurs(await route([start, ...vias, start], options, signal));
}

// --- Search ---

const bearing = (a, b) => Math.atan2((b.lon - a.lon) * Math.cos(a.lat * rad), b.lat - a.lat);
export const heading = (start, vias) => bearing(start, {
  lat: vias.reduce((s, v) => s + v.lat, 0) / vias.length,
  lon: vias.reduce((s, v) => s + v.lon, 0) / vias.length,
});
const apart = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
const outline = (start, vias) => {
  const ring = [start, ...vias, start];
  return ring.slice(1).reduce((s, p, i) => s + metres(ring[i], p), 0);
};
const resize = (start, vias, f) => vias.map(v => ({
  lat: start.lat + (v.lat - start.lat) * f, lon: start.lon + (v.lon - start.lon) * f,
}));

// Points on a dented circle through the start, scaled to the wanted outline length.
function sketch(start, length) {
  const towards = Math.random() * 2 * Math.PI, turn = Math.random() < 0.5 ? 1 : -1;
  const n = 3 + Math.floor(Math.random() * 4), dent = Math.random() * 0.6; // more points and dents: more hills on the way
  const vias = [];
  for (let i = 1; i <= n; i++) {
    const angle = towards + Math.PI + turn * 2 * Math.PI * (i + (Math.random() - 0.5) * 0.6) / (n + 1);
    const r = 1000 * (1 + (Math.random() * 2 - 1) * dent);
    vias.push(move(start, 1000 * Math.sin(towards) + r * Math.sin(angle), 1000 * Math.cos(towards) + r * Math.cos(angle)));
  }
  return resize(start, vias, length / outline(start, vias));
}

/**
 * want: { distance (m), ascent (m, or null for any) }
 * used: headings of loops the user has already seen; the search looks elsewhere first
 * onBest: called with every improvement
 * Resolves to { track, vias, good } or throws the routing error if nothing worked.
 */
export async function findLoop(start, want, options, used, signal, onBest) {
  // Straight line to real way, before anything has been measured: avoiding asphalt costs detours.
  let stretch = { 0.3: 1.35, 1.5: 1.5 }[options.avoid] ?? 1.65, steep = 0.85;
  const height = await loadTerrain(start, want.distance / 2.4, signal);
  const estimate = vias => estimatePath([start, ...vias, start]);
  const estimatePath = ring => {
    const heights = [];
    for (let i = 1; i < ring.length; i++) {
      const a = ring[i - 1], b = ring[i], steps = Math.max(1, Math.round(metres(a, b) / 60));
      for (let k = 0; k < steps; k++) {
        heights.push(height({ lat: a.lat + (b.lat - a.lat) * k / steps, lon: a.lon + (b.lon - a.lon) * k / steps }));
      }
    }
    heights.push(height(ring[ring.length - 1]));
    return { distance: ring.slice(1).reduce((s, p, i) => s + metres(ring[i], p), 0), ascent: climb(heights) };
  };

  // Cuts a routed loop into legs between the places where it comes closest to its points. Those places
  // lie on the way itself, so moving one of them only changes the two legs next to it.
  const dissect = (vias, track) => {
    const pts = track.points;
    const at = [...new Set(vias.map(v => {
      let near = 0;
      for (let i = 1; i < pts.length; i++) if (metres(pts[i], v) < metres(pts[near], v)) near = i;
      return near;
    }))].filter(i => i > 0 && i < pts.length - 1).sort((a, b) => a - b);
    const cuts = [0, ...at, pts.length - 1];
    return {
      nodes: cuts.map(i => ({ lat: pts[i].lat, lon: pts[i].lon })),
      legs: cuts.slice(1).map((to, i) => pts[to].dist - pts[cuts[i]].dist),
    };
  };
  // Moves one point of a routed loop or leaves it out, and predicts the result from the real legs.
  const vary = ({ nodes, legs, track }) => {
    if (nodes.length < 4) return null;
    const i = 1 + Math.floor(Math.random() * (nodes.length - 2));
    const spread = want.distance / 25 * (0.2 + Math.random());
    const angle = Math.random() * 2 * Math.PI;
    const drop = nodes.length > 4 && Math.random() < 0.15;
    const middle = drop ? [] : [move(nodes[i], spread * Math.sin(angle), spread * Math.cos(angle))];
    const before = estimatePath([nodes[i - 1], nodes[i], nodes[i + 1]]);
    const after = estimatePath([nodes[i - 1], ...middle, nodes[i + 1]]);
    const real = legs[i - 1] + legs[i];
    const detour = Math.min(2.2, Math.max(1.15, real / before.distance));
    return {
      vias: [...nodes.slice(1, i), ...middle, ...nodes.slice(i + 1, -1)],
      distance: track.distance - real + after.distance * detour,
      ascent: track.ascent + (after.ascent - before.ascent) * steep,
    };
  };

  const missD = d => Math.abs(d - want.distance) / want.distance;
  const missA = a => want.ascent == null ? 0 : Math.abs(a - want.ascent) / Math.max(want.ascent, 150);
  const cost = (d, a, extra) => 2.5 * missD(d) + 1.5 * missA(a) + extra;
  const dislike = Math.min(0.6, options.avoid * 0.15);
  const seen = vias => used.some(h => apart(h, heading(start, vias)) < 50 * rad) ? 0.5 : 0;

  const tried = [];
  let best = null, failure = null;

  for (let round = 0; round < ROUNDS; round++) {
    const ideas = [];
    const usual = tried.length ? tried.reduce((s, t) => s + t.extra, 0) / tried.length : 0;
    for (let i = 0; i < SKETCHES; i++) {
      const vias = sketch(start, want.distance / stretch * (0.9 + Math.random() * 0.2));
      const e = estimate(vias);
      ideas.push({ vias, e, cost: cost(e.distance * stretch, e.ascent * steep, usual + seen(vias) + (round ? 0.2 : 0)) });
    }
    for (const t of [...tried].sort((a, b) => a.cost - b.cost).slice(0, 2)) {
      for (let i = 0; i < SKETCHES / 2; i++) {
        const v = vary(t);
        if (v) ideas.push({ vias: v.vias, e: estimate(v.vias), cost: cost(v.distance, v.ascent, t.extra) });
      }
    }
    ideas.sort((a, b) => a.cost - b.cost);

    // The first round looks in different directions, later ones only avoid near duplicates.
    const chosen = [];
    const differs = (a, b) => round === 0
      ? apart(heading(start, a.vias), heading(start, b.vias)) > 60 * rad
      : a.vias.length !== b.vias.length || a.vias.some((v, i) => metres(v, b.vias[i]) > want.distance / 60);
    for (const idea of ideas) {
      if (chosen.every(c => differs(c, idea))) chosen.push(idea);
      if (chosen.length === PER_ROUND) break;
    }

    await Promise.all(chosen.map(async idea => {
      try {
        const track = await routeLoop(start, idea.vias, options, signal);
        const again = repeated(track.points), { trail, paved, unknown } = track.surfaces;
        const extra = again + dislike * (paved + 0.6 * unknown) / (trail + paved + unknown) + seen(idea.vias);
        const done = { ...idea, ...dissect(idea.vias, track), track, extra, cost: cost(track.distance, track.ascent, extra) };
        done.good = missD(track.distance) <= 0.07 && again < 0.2
          && (want.ascent == null || Math.abs(track.ascent - want.ascent) <= Math.max(50, want.ascent * 0.12));
        done.again = again;
        tried.push(done);
        if (!best || done.cost < best.cost) { best = done; onBest(best); }
      } catch (err) {
        signal.throwIfAborted();
        failure = err; // for example a point in a lake; the others may still work
      }
    }));
    signal.throwIfAborted();
    if (best?.good) break;
    if (tried.length) {
      stretch = tried.reduce((s, t) => s + t.track.distance / t.e.distance, 0) / tried.length;
      const climbed = tried.reduce((s, t) => s + t.e.ascent, 0);
      if (climbed > 100) steep = Math.min(1.5, Math.max(0.3, tried.reduce((s, t) => s + t.track.ascent, 0) / climbed));
    } else if (failure instanceof TypeError) break; // offline
  }
  if (!best) throw failure;
  return { ...best, tried: tried.length };
}
