// Yenz: finds a round trip from one start point with a wanted distance and ascent, if wanted past a target
// and with less than 5 % asphalt.
//
// BRouter can only connect given points. So this module loads the way network and an elevation model,
// compares many thousand loops start → u → v → (w →) start in the browser and has the best ones routed by
// BRouter, which gives the final figures.

import { route, metres, loadWays, surfaceOf } from './services.js';

const PER_ROUND = 3;  // routed at the same time, to go easy on the free server
const ROUNDS = 3;
export const PAVED_LIMIT = 0.05;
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
  const pixel = (x, y) => {
    const data = tiles.get(`${Math.floor(x / 256)}/${Math.floor(y / 256)}`);
    if (!data) return 0;
    const i = ((y & 255) * 256 + (x & 255)) * 4;
    return data[i] * 256 + data[i + 1] + data[i + 2] / 256 - 32768;
  };
  return p => { // weighted mean of the four pixels around the point
    const at = px(p), x = Math.floor(at.x - 0.5), y = Math.floor(at.y - 0.5), fx = at.x - 0.5 - x, fy = at.y - 0.5 - y;
    return (pixel(x, y) * (1 - fx) + pixel(x + 1, y) * fx) * (1 - fy) + (pixel(x, y + 1) * (1 - fx) + pixel(x + 1, y + 1) * fx) * fy;
  };
}

// Mean height within 60 m along the way: paths across a slope would otherwise jump between pixels.
function smooth(line, heights) {
  const at = [0];
  for (let i = 1; i < line.length; i++) at.push(at[i - 1] + metres(line[i - 1], line[i]));
  let from = 0, to = 0, sum = 0;
  return heights.map((h, i) => {
    while (to < line.length && at[to] <= at[i] + 60) sum += heights[to++];
    while (at[from] < at[i] - 60) sum -= heights[from++];
    return sum / (to - from);
  });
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
// The way to a target stays, even if it is a dead end.
export function trimSpurs(track, target) {
  let keep = -1;
  if (target) {
    keep = 0;
    track.points.forEach((p, i) => { if (metres(p, target) < metres(track.points[keep], target)) keep = i; });
  }
  const kinds = [];
  for (const { kind, from, to } of track.parts) for (let i = from + 1; i <= to; i++) kinds[i] = kind;
  const kept = [];
  track.points.forEach((p, i) => {
    const last = kept[kept.length - 1];
    if (last && same(last.p, p)) { last.keep ||= i === keep; return; }
    if (kept.length > 1 && !last.keep && same(kept[kept.length - 2].p, p)) {
      kept.pop();
      kept[kept.length - 1].keep ||= i === keep;
    } else kept.push({ p, kind: kinds[i], keep: i === keep });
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
export async function routeLoop(start, vias, target, options, signal) {
  return trimSpurs(await route([start, ...vias, start], options, signal), target);
}
export const pavedShare = ({ surfaces: s }) => s.paved / (s.trail + s.paved + s.unknown);

// --- Way network ---

const FREE = /^(yes|designated|permissive|destination)$/;
const GRADES = ['hiking', 'mountain_hiking', 'demanding_mountain_hiking', 'alpine_hiking', 'demanding_alpine_hiking', 'difficult_alpine_hiking'];

// Cost per metre with the same rules as trail.brf, or null if the way is closed.
function wayCost(tags, kind, { avoid, sac }) {
  const { highway, foot, access } = tags;
  if (!FREE.test(foot) && (/^(no|private|use_sidepath)$/.test(foot) || /^(private|no|military)$/.test(access))) return null;
  if (GRADES.indexOf(tags.sac_scale) >= sac) return null;
  const base = { path: 1, bridleway: 1, track: 1.1, footway: 1.1, steps: 1.3 }[highway]
    ?? (/^(primary|secondary)/.test(highway) ? (/^(left|right|both|yes|separate)$/.test(tags.sidewalk) ? 2 : 6) : 1.2);
  return base + avoid * { paved: 1, unknown: 0.6, trail: 0 }[kind];
}

// Turns ways into a graph whose nodes are junctions; start and target become nodes as well.
function buildGraph(elements, places, options, height) {
  const at = new Map(), ways = [], uses = new Map();
  for (const e of elements) {
    if (e.type === 'node') { at.set(e.id, { lat: e.lat, lon: e.lon }); continue; }
    const kind = surfaceOf(['highway', 'surface', 'tracktype'].filter(k => e.tags[k]).map(k => `${k}=${e.tags[k]}`).join(' '));
    const cost = wayCost(e.tags, kind, options);
    if (cost != null) ways.push({ ids: e.nodes, kind, cost });
  }
  for (const way of ways) way.ids = way.ids.filter(id => at.has(id));
  for (const { ids } of ways) {
    ids.forEach((id, i) => uses.set(id, (uses.get(id) ?? 0) + (i === 0 || i === ids.length - 1 ? 2 : 1)));
  }

  // Connected parts, so that start and target do not end up on an isolated path.
  const parent = new Map();
  const root = id => { while (parent.has(id)) { const p = parent.get(id), g = parent.get(p); if (g != null) parent.set(id, g); id = p; } return id; };
  for (const { ids } of ways) for (const id of ids) { const a = root(ids[0]), b = root(id); if (a !== b) parent.set(b, a); }
  const size = new Map();
  for (const id of uses.keys()) size.set(root(id), (size.get(root(id)) ?? 0) + 1);
  const main = [...size].reduce((a, b) => b[1] > a[1] ? b : a, [null, 0])[0];
  const anchors = places.map(p => {
    let best = null, dist = Infinity;
    for (const id of uses.keys()) {
      const d = metres(p, at.get(id));
      if (d < dist && root(id) === main) { dist = d; best = id; }
    }
    if (best != null) uses.set(best, 2);
    return best;
  });

  const index = new Map(), nodes = [], edges = [], links = [];
  const node = id => {
    let i = index.get(id);
    if (i == null) { i = nodes.length; index.set(id, i); nodes.push(at.get(id)); links.push([]); }
    return i;
  };
  for (const { ids, kind, cost } of ways) {
    for (let i = 1, from = 0; i < ids.length; i++) {
      if (uses.get(ids[i]) < 2) continue;
      const line = ids.slice(from, i + 1).map(id => at.get(id));
      const a = node(ids[from]), b = node(ids[i]);
      from = i;
      if (a === b) continue;
      let length = 0, up = 0, down = 0, last = height(line[0]), since = 0;
      for (let k = 1; k < line.length; k++) {
        const step = metres(line[k - 1], line[k]);
        length += step; since += step;
        if (since < 50 && k < line.length - 1) continue; // smooths the steps of the elevation model
        const h = height(line[k]);
        if (h > last) up += h - last; else down += last - h;
        last = h; since = 0;
      }
      const e = edges.length;
      edges.push({ a, b, line, length, cost: cost * length, up, down, paved: kind === 'paved' ? length : 0, unknown: kind === 'unknown' ? length : 0 });
      links[a].push(e); links[b].push(e);
    }
  }
  return { nodes, edges, links, anchors: anchors.map(id => index.get(id)) };
}

// Best ways from one node to all others up to a cost limit (Dijkstra), with the sums along them.
function spread({ nodes, edges, links }, from, limit = Infinity) {
  const n = nodes.length, cost = new Float64Array(n).fill(Infinity);
  const via = new Int32Array(n).fill(-1), prev = new Int32Array(n).fill(-1), order = [];
  const length = new Float64Array(n), up = new Float64Array(n), down = new Float64Array(n), paved = new Float64Array(n), unknown = new Float64Array(n);
  const heap = [[0, from]], done = new Uint8Array(n);
  cost[from] = 0;
  const push = item => {
    let i = heap.push(item) - 1;
    while (i) { const p = (i - 1) >> 1; if (heap[p][0] <= item[0]) break; heap[i] = heap[p]; i = p; }
    heap[i] = item;
  };
  const pop = () => {
    const top = heap[0], item = heap.pop();
    if (heap.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= heap.length) break;
        if (c + 1 < heap.length && heap[c + 1][0] < heap[c][0]) c++;
        if (heap[c][0] >= item[0]) break;
        heap[i] = heap[c]; i = c;
      }
      heap[i] = item;
    }
    return top;
  };
  while (heap.length) {
    const [, x] = pop();
    if (done[x]) continue;
    done[x] = 1; order.push(x);
    if (via[x] >= 0) {
      const e = edges[via[x]], p = prev[x], along = e.a === p;
      length[x] = length[p] + e.length; paved[x] = paved[p] + e.paved; unknown[x] = unknown[p] + e.unknown;
      up[x] = up[p] + (along ? e.up : e.down); down[x] = down[p] + (along ? e.down : e.up);
    }
    for (const i of links[x]) {
      const e = edges[i], y = e.a === x ? e.b : e.a, c = cost[x] + e.cost;
      if (c < cost[y] && c < limit) { cost[y] = c; via[y] = i; prev[y] = x; push([c, y]); }
    }
  }
  return { cost, order, via, prev, length, up, down, paved, unknown };
}

const pathTo = (tree, x) => { // [edge, node it leads to], from the root to x
  const steps = [];
  for (; tree.via[x] >= 0; x = tree.prev[x]) steps.push([tree.via[x], x]);
  return steps.reverse();
};

// --- Search ---

const pause = () => new Promise(done => setTimeout(done));
const shuffled = list => {
  for (let i = list.length - 1; i > 0; i--) { const k = Math.floor(Math.random() * (i + 1)); [list[i], list[k]] = [list[k], list[i]]; }
  return list;
};

/**
 * want: { distance (m), ascent (m, or null for any), target (a point the loop must pass, or null) }
 * options: { avoid, sac, strict }; strict demands less than 5 % asphalt
 * used: point lists of loops the user has already seen; the search prefers other ways
 * onBest: called with every improvement
 * Resolves to { track, vias, good, tooFar, avoid (the value that was used) } or throws an error if nothing worked.
 */
export async function findLoop(start, want, options, used, signal, onBest) {
  const { target, distance: D } = want;
  const crow = target ? metres(start, target) : 0;
  // There and back on the best way. Also the answer if the target is too far away for the wanted distance.
  const direct = async () => {
    const track = await routeLoop(start, [target], target, options, signal);
    const found = { track, vias: [target], good: false, tooFar: true, avoid: options.avoid };
    onBest(found);
    return found;
  };
  if (2 * crow > D * 1.07) return direct();

  const radius = target ? Math.min(Math.max(1500, (D - 2 * crow) * 0.3), 7000) : Math.min(Math.max(1500, D * 0.36), 2000 + D * 0.17, 9000);
  const [elements, height] = await Promise.all([
    loadWays(target ? [start, target] : [start], radius, signal),
    loadTerrain(start, radius + crow, signal),
  ]);
  const graph = buildGraph(elements, target ? [start, target] : [start], options, height);
  const { nodes, edges } = graph, [s, t] = graph.anchors;
  if (s == null || metres(start, nodes[s]) > 1000) throw new Error('Der Start liegt zu weit von einem Weg entfernt. Bitte verschieben.');
  if (target && metres(target, nodes[t]) > 1000) throw new Error('Das Ziel unterwegs liegt zu weit von einem Weg entfernt. Bitte verschieben.');
  const home = spread(graph, s);
  // Ways that alone would break the asphalt limit need no closer look.
  const limit = options.strict ? D * (options.avoid * PAVED_LIMIT * 1.6 + 1.5) : Infinity;
  if (target && 2 * home.length[t] > D * 1.07) {
    // The detours around asphalt are too long. Allow more of it, unless it is limited.
    return options.strict || options.avoid <= 1 ? direct() : findLoop(start, want, { ...options, avoid: 1 }, used, signal, onBest);
  }
  // If the target only just fits the distance, it is the turning point and the way back may be the same.
  const turning = target && D < 2 * home.length[t] * 1.25;

  const missD = d => Math.abs(d - D) / D;
  const missA = a => want.ascent == null ? 0 : Math.abs(a - want.ascent) / Math.max(want.ascent, 150);
  // Shares of the loop: again = on ways it has already used, known = on loops already seen.
  // Too much asphalt outweighs everything in strict mode.
  const score = (d, a, paved, unknown, again, known) => 2.5 * missD(d) + 1.5 * missA(a)
    + (turning ? 0.3 : 1) * again + 1.5 * (paved + 0.4 * unknown) + 0.8 * known
    + (options.strict && paved >= PAVED_LIMIT ? 2 + 10 * (paved - PAVED_LIMIT) : 0);
  const cell = p => `${Math.round(p.lat * 1000)},${Math.round(p.lon * 700)}`; // about 110 m
  const seen = new Set(used.flat().map(cell));

  // Corrections between this model and BRouter, learned from the first results.
  let climbing = 0.9, lengthening = 1, paving = 1.02, rough = 0.75;

  // The loop start → u → v → w → start as a list of edges, with exact figures. w may be the start.
  const assemble = (away, u, v, home2, w) => {
    const reversed = (tree, x) => pathTo(tree, x).reverse().map(([e, y]) => [e, tree.prev[y]]);
    const steps = [];
    for (const step of [...pathTo(home, u), ...pathTo(away, v), ...(w === s ? [] : reversed(home2, v)), ...reversed(home, w === s ? v : w)]) {
      const last = steps[steps.length - 1];
      if (last?.[0] === step[0] && !(target && last[1] === t)) steps.pop(); // dead end, see trimSpurs
      else steps.push(step);
    }
    const heights = [], line = [], count = new Set();
    let at = s, length = 0, paved = 0, unknown = 0, twice = 0, known = 0;
    for (const [i, next] of steps) {
      const e = edges[i], pts = e.a === at ? e.line : [...e.line].reverse();
      if (count.has(i)) twice += e.length; else count.add(i);
      if (seen.size && seen.has(cell(pts[pts.length >> 1]))) known += e.length;
      for (const p of pts) { heights.push(height(p)); line.push(p); }
      length += e.length; paved += e.paved; unknown += e.unknown; at = next;
    }
    if (missD(length) > 0.2) return null;
    return { corners: [nodes[u], nodes[v], nodes[w]], line, edges: count, length, ascent: climb(smooth(line, heights)), paved: paved / length, unknown: unknown / length, again: twice / length, known: known / length };
  };
  const rate = l => score(l.length * lengthening, l.ascent * climbing, l.paved * paving, l.unknown, l.again, l.known);

  // Turning points spread over the area. Without a target the loop goes to one of them first; with a target
  // it goes there first and passes one of them on the way back.
  const reach = home.order.filter(x => home.length[x] > D * 0.12 && home.length[x] < D * 0.5);
  const clean = options.strict ? reach.filter(x => home.paved[x] < D * PAVED_LIMIT) : reach;
  const turns = [];
  for (const x of shuffled(clean.length ? clean : reach)) {
    if (turns.every(y => metres(nodes[x], nodes[y]) > D / 40)) turns.push(x);
    if (turns.length === 90) break;
  }

  const loops = [];
  const onWay = new Uint8Array(edges.length), n = nodes.length;
  const back = new Float64Array(n), cross = new Float64Array(n), spur = new Float64Array(n);
  const fixed = target ? spread(graph, t) : null;
  const jobs = target ? [s, ...turns].map(w => [t, w]) : turns.map(u => [u, s]);
  // A fourth corner makes it easier to stay in the woods.
  if (options.strict && !target) shuffled(jobs.push(...turns.map(u => [u, turns[Math.floor(Math.random() * turns.length)]])) && jobs);
  const began = performance.now();
  let rest = began;
  for (const [u, w] of jobs) {
    if (performance.now() - rest > 60) { await pause(); signal.throwIfAborted(); rest = performance.now(); }
    if (rest - began > 6000 && loops.length > 100) break; // slow phone
    const away = target ? fixed : spread(graph, u, limit), home2 = w === s ? home : spread(graph, w, limit);
    onWay.fill(0);
    let common = 0; // start→u and w→start on the same way
    for (const [e] of pathTo(home, u)) onWay[e] = 1;
    for (const [e] of pathTo(home, w)) { if (onWay[e]) common += edges[e].length; onWay[e] = 1; }
    for (const v of home2.order) cross[v] = home2.via[v] < 0 ? 0 : cross[home2.prev[v]] + (onWay[home2.via[v]] ? edges[home2.via[v]].length : 0);
    const top = new Map();
    for (const v of away.order) {
      const e = away.via[v], p = away.prev[v];
      back[v] = e < 0 ? 0 : back[p] + (onWay[e] ? edges[e].length : 0);
      spur[v] = e >= 0 && e === home2.via[v] ? spur[p] + edges[e].length : 0;
      if (home2.cost[v] === Infinity) continue;
      const whole = home.length[u] + away.length[v] + home2.length[v] + home.length[w];
      const d = whole - 2 * spur[v] - (w === s && !target ? 2 * back[v] : 0); // dead ends are cut
      if (Math.abs(d - D) > D * 0.12) continue;
      const again = Math.min(0.5, (common + cross[v] + (w === s && !target ? 0 : back[v])) / d);
      const c = score(d, (home.up[u] + away.up[v] + home2.down[v] + home.down[w]) * d / whole * rough * climbing,
        (home.paved[u] + away.paved[v] + home2.paved[v] + home.paved[w]) / whole * paving,
        (home.unknown[u] + away.unknown[v] + home2.unknown[v] + home.unknown[w]) / whole, again, 0);
      // Neighbouring points v often give the same loop: keep the best per length and area.
      const key = `${Math.round(d / D * 50)}/${cell({ lat: nodes[v].lat / 5, lon: nodes[v].lon / 5 })}`;
      if (!(top.get(key)?.c <= c)) top.set(key, { c, v });
    }
    for (const { v } of [...top.values()].sort((a, b) => a.c - b.c).slice(0, w === s && target ? 60 : 12)) {
      const loop = assemble(away, u, v, home2, w);
      if (!loop) continue;
      const raw = home.up[u] + away.up[v] + home2.down[v] + home.down[w];
      if (raw > 50) rough += (loop.ascent / raw - rough) * 0.02;
      loops.push(loop);
    }
  }
  if (!loops.length) {
    if (target) return { ...await direct(), tooFar: false };
    throw new Error('Um diesen Start gibt es zu wenige Wege für eine Runde dieser Länge.');
  }

  // Points for BRouter: the corners of the loop and enough in between to keep it on the way.
  const viasOf = loop => {
    const { line, length } = loop, gap = length / Math.max(4, Math.ceil(length / 2000));
    const corners = new Set(loop.corners.filter(p => p !== nodes[s]));
    const vias = [];
    let run = 0, last = 0;
    for (let i = 1; i < line.length - 1; i++) {
      run += metres(line[i - 1], line[i]);
      const corner = corners.delete(line[i]);
      if (corner && target && line[i] === nodes[t]) { vias.push(target); last = run; }
      else if ((corner && run - last > 200) || (run - last >= gap && length - run > gap / 2)) { vias.push(line[i]); last = run; }
    }
    return vias;
  };
  const tried = [];
  let best = null, failure = null;
  for (let round = 0; round < ROUNDS; round++) {
    const chosen = [];
    const alike = (a, b) => { let m = 0; for (const e of a.edges) if (b.edges.has(e)) m += edges[e].length; return m / a.length; };
    for (const loop of loops.sort((a, b) => rate(a) - rate(b))) {
      if ([...tried.map(x => x.loop), ...chosen].every(c => alike(loop, c) < (round ? 0.9 : 0.75))) chosen.push(loop);
      if (chosen.length === PER_ROUND) break;
    }
    if (!chosen.length) break;
    await Promise.all(chosen.map(async loop => {
      try {
        const vias = viasOf(loop), track = await routeLoop(start, vias, target, options, signal);
        const paved = pavedShare(track), again = repeated(track.points);
        const unknown = track.surfaces.unknown / track.points[track.points.length - 1].dist;
        const done = { loop, vias, track, paved, again, avoid: options.avoid, cost: score(track.distance, track.ascent, paved, unknown, again, loop.known) };
        done.good = missD(track.distance) <= 0.07 && (again < 0.25 || Boolean(turning))
          && (want.ascent == null || Math.abs(track.ascent - want.ascent) <= Math.max(50, want.ascent * 0.12))
          && (!options.strict || paved < PAVED_LIMIT);
        tried.push(done);
        if (!best || done.cost < best.cost) { best = done; onBest(best); }
      } catch (err) {
        signal.throwIfAborted();
        failure = err; // the others may still work
      }
    }));
    signal.throwIfAborted();
    if (best?.good || (!tried.length && failure instanceof TypeError)) break;
    if (tried.length) {
      const sum = f => tried.reduce((r, x) => r + f(x), 0);
      lengthening = sum(x => x.track.distance) / sum(x => x.loop.length);
      paving = Math.min(1.5, Math.max(0.9, sum(x => x.paved) / (sum(x => x.loop.paved) || 1)));
      if (sum(x => x.loop.ascent) > 100) climbing = Math.min(1.6, Math.max(0.5, sum(x => x.track.ascent) / sum(x => x.loop.ascent)));
    }
  }
  if (!best) throw failure;
  return best;
}