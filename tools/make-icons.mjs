// Dependency-free PNG icon generator (teal rounded square with a white pulse line).
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
const crcTable = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
function icon(size) {
  const px = Buffer.alloc(size * size * 4); const r = size * 0.22;
  const inRound = (x, y) => { const dx = Math.max(r - x, 0, x - (size - 1 - r)), dy = Math.max(r - y, 0, y - (size - 1 - r)); return dx * dx + dy * dy <= r * r; };
  const pulse = x => { const t = x / size; const pts = [[0.15, 0.55], [0.35, 0.55], [0.45, 0.25], [0.58, 0.8], [0.68, 0.55], [0.85, 0.55]];
    for (let i = 0; i < pts.length - 1; i++) { const [x0, y0] = pts[i], [x1, y1] = pts[i + 1]; if (t >= x0 && t <= x1) return (y0 + (y1 - y0) * (t - x0) / (x1 - x0)) * size; } return -99; };
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const o = (y * size + x) * 4; if (!inRound(x, y)) continue;
    const line = Math.abs(y - pulse(x)) <= Math.max(1, size / 18);
    px.set(line ? [255, 255, 255, 255] : [13, 148, 136, 255], o);
  }
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) { raw[y * (size * 4 + 1)] = 0; px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
for (const s of [16, 32, 48, 128]) writeFileSync(new URL(`../extension/icons/icon${s}.png`, import.meta.url), icon(s));
