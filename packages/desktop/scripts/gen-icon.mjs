import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src-tauri/icons');
fs.mkdirSync(outDir, { recursive: true });

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function inPolygon(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function edgeY(pts, x, top) {
  // 页面上下边是直线：按 x 线性插值
  const a = pts[0][0] < pts[1][0] ? [pts[0], pts[1]] : [pts[1], pts[0]];
  const b = pts[2][0] > pts[3][0] ? [pts[2], pts[3]] : [pts[3], pts[2]];
  const pick = (seg) => {
    const [p, q] = seg[0][0] <= x ? seg : [seg[1], seg[0]];
    const t = (x - p[0]) / (q[0] - p[0] || 1e-6);
    return p[1] + t * (q[1] - p[1]);
  };
  return top ? pick(a) : pick(b);
}

const LEFT_PAGE = [
  [0.22, 0.34],
  [0.48, 0.29],
  [0.48, 0.75],
  [0.22, 0.69],
];
const RIGHT_PAGE = [
  [0.78, 0.34],
  [0.52, 0.29],
  [0.52, 0.75],
  [0.78, 0.69],
];
const LINE_FRACTIONS = [0.32, 0.5, 0.68];

function render(size) {
  const px = Buffer.alloc(size * size * 4);
  const margin = 0.035;
  const radius = 0.2;
  const half = 0.5 - margin - radius;
  for (let py = 0; py < size; py++) {
    for (let pxl = 0; pxl < size; pxl++) {
      const x = (pxl + 0.5) / size;
      const y = (py + 0.5) / size;
      const qx = Math.abs(x - 0.5) - half;
      const qy = Math.abs(y - 0.5) - half;
      const d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
      const bgAlpha = clamp(0.5 - d * size, 0, 1);
      if (bgAlpha <= 0) continue;

      // 斜向渐变背景（青绿）
      const t = clamp((x + y) / 2, 0, 1);
      let r = 31 + (66 - 31) * t;
      let g = 92 + (148 - 92) * t;
      let b = 76 + (122 - 76) * t;

      const cream = [244, 239, 226];
      const onLeft = inPolygon(x, y, LEFT_PAGE);
      const onRight = inPolygon(x, y, RIGHT_PAGE);
      if (onLeft || onRight) {
        r = cream[0];
        g = cream[1];
        b = cream[2];
        const pts = onLeft ? LEFT_PAGE : RIGHT_PAGE;
        const top = edgeY(pts, x, true);
        const bottom = edgeY(pts, x, false);
        const frac = (y - top) / (bottom - top || 1e-6);
        const lineColor = [52, 118, 100];
        const xMin = onLeft ? 0.275 : 0.565;
        const xMax = onLeft ? 0.43 : 0.725;
        for (const f of LINE_FRACTIONS) {
          const thickness = 0.02;
          if (x >= xMin && x <= xMax && Math.abs(frac - f) <= thickness) {
            // 两端稍短的线条
            const edgeCut = onLeft ? (x - xMin) / (xMax - xMin) : (xMax - x) / (xMax - xMin);
            if (edgeCut > 0.08 && edgeCut < 0.92) {
              r = lineColor[0];
              g = lineColor[1];
              b = lineColor[2];
            }
          }
        }
      }

      const i = (py * size + pxl) * 4;
      px[i] = Math.round(r);
      px[i + 1] = Math.round(g);
      px[i + 2] = Math.round(b);
      px[i + 3] = Math.round(bgAlpha * 255);
    }
  }
  return px;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    let c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(px, size) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0;
    px.copy(raw, y * stride + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeIco(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  const entries = [];
  let offset = 6 + frames.length * 16;
  for (const { size, png } of frames) {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size;
    e[1] = size >= 256 ? 0 : size;
    e[2] = 0;
    e[3] = 0;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(png.length, 8);
    e.writeUInt32LE(offset, 12);
    entries.push(e);
    offset += png.length;
  }
  return Buffer.concat([header, ...entries, ...frames.map((f) => f.png)]);
}

const iconSizes = [16, 32, 48, 64, 128, 256];
const pngBySize = new Map();
for (const s of iconSizes) pngBySize.set(s, encodePng(render(s), s));

fs.writeFileSync(path.join(outDir, '32x32.png'), pngBySize.get(32));
fs.writeFileSync(path.join(outDir, '128x128.png'), pngBySize.get(128));
fs.writeFileSync(path.join(outDir, '128x128@2x.png'), pngBySize.get(256));
fs.writeFileSync(
  path.join(outDir, 'icon.ico'),
  encodeIco(iconSizes.map((size) => ({ size, png: pngBySize.get(size) }))),
);
console.log(`已生成图标：${outDir}`);
