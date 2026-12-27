// Builds GPX and Garmin FIT course files.
// track: { name, points: [{ lat, lon, ele, dist }], distance, ascent, descent }

const xml = s => s.replace(/[<>&"']/g, c => `&#${c.charCodeAt(0)};`);

export function toGpx(track) {
  const pts = track.points
    .map(p => `      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}"><ele>${p.ele.toFixed(1)}</ele></trkpt>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Trailplaner" xmlns="http://www.topografix.com/GPX/1/1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">
  <metadata><name>${xml(track.name)}</name></metadata>
  <trk>
    <name>${xml(track.name)}</name>
    <type>trail_running</type>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>
`;
}

// FIT base types: [type code, size]
const ENUM = [0x00, 1], U16 = [0x84, 2], S32 = [0x85, 4], U32 = [0x86, 4], U32Z = [0x8c, 4];
const FIT_EPOCH = 631065600; // 1989-12-31T00:00:00Z

const CRC = [0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401,
             0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400];
function crc16(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc = ((crc >> 4) & 0x0fff) ^ CRC[crc & 15] ^ CRC[b & 15];
    crc = ((crc >> 4) & 0x0fff) ^ CRC[crc & 15] ^ CRC[b >> 4];
  }
  return crc;
}

// Cuts a string to at most max UTF-8 bytes without splitting a character.
function utf8(s, max) {
  const enc = new TextEncoder();
  let out = '';
  for (const c of s) {
    if (enc.encode(out + c).length > max) break;
    out += c;
  }
  return enc.encode(out);
}

export function toFit(track, now = new Date()) {
  const out = [];
  const int = (v, size) => { for (let i = 0; i < size; i++) out.push((v >>> (8 * i)) & 255); };
  // Writes a definition message and returns a function that writes data messages for it.
  const message = (local, global, fields) => {
    out.push(0x40 | local, 0, 0); int(global, 2); out.push(fields.length);
    for (const [num, [type, size]] of fields) out.push(num, size, type);
    return (...values) => {
      out.push(local);
      values.forEach((v, i) => {
        const size = fields[i][1][1];
        if (v instanceof Uint8Array) for (let k = 0; k < size; k++) out.push(v[k] ?? 0);
        else int(Math.round(v), size);
      });
    };
  };

  const pts = track.points;
  const first = pts[0], last = pts[pts.length - 1];
  const semi = deg => deg * 2 ** 31 / 180;
  const t0 = Math.floor(now / 1000) - FIT_EPOCH;

  // A course needs timestamps. 7 min per effort kilometre (100 m climb counts as 1 km).
  let effort = 0;
  const times = pts.map((p, i) => {
    if (i) effort += (p.dist - pts[i - 1].dist) + 10 * Math.max(0, p.ele - pts[i - 1].ele);
    return Math.round(effort * 0.42);
  });
  const total = times[times.length - 1];

  message(0, 0, [[0, ENUM], [1, U16], [2, U16], [3, U32Z], [4, U32]])(6, 255, 0, 1, t0);
  const name = utf8(track.name, 47);
  message(1, 31, [[4, ENUM], [7, ENUM], [5, [0x07, name.length + 1]]])(1, 3, name);
  message(2, 19, [[253, U32], [2, U32], [3, S32], [4, S32], [5, S32], [6, S32], [7, U32], [8, U32], [9, U32], [21, U16], [22, U16]])(
    t0 + total, t0, semi(first.lat), semi(first.lon), semi(last.lat), semi(last.lon),
    total * 1000, total * 1000, last.dist * 100, track.ascent, track.descent);
  const event = message(3, 21, [[253, U32], [0, ENUM], [1, ENUM]]);
  event(t0, 0, 0);
  const record = message(4, 20, [[253, U32], [0, S32], [1, S32], [2, U16], [5, U32]]);
  pts.forEach((p, i) => record(t0 + times[i], semi(p.lat), semi(p.lon), (p.ele + 500) * 5, p.dist * 100));
  event(t0 + total, 0, 9);

  const head = [14, 0x10, 0x54, 0x08, ...[0, 8, 16, 24].map(s => (out.length >>> s) & 255), 0x2e, 0x46, 0x49, 0x54];
  const headCrc = crc16(head);
  const body = [...head, headCrc & 255, headCrc >> 8];
  const file = new Uint8Array(body.length + out.length + 2);
  file.set(body);
  file.set(out, body.length);
  const crc = crc16(file.subarray(0, file.length - 2));
  file.set([crc & 255, crc >> 8], file.length - 2);
  return file;
}
