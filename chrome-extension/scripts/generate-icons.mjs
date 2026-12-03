import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICONS_DIR = path.resolve(__dirname, '..', 'icons');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbaPng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter: None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function sdRoundedRect(px, py, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(px - cx) - (halfW - radius);
  const dy = Math.abs(py - cy) - (halfH - radius);
  const outX = Math.max(dx, 0);
  const outY = Math.max(dy, 0);
  const outside = Math.hypot(outX, outY);
  const inside = Math.min(Math.max(dx, dy), 0);
  return outside + inside - radius;
}

function smoothCoverage(signedDist, aaWidth) {
  const t = 0.5 - signedDist / aaWidth;
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return t * t * (3 - 2 * t);
}

function renderVoiceNoteIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = 1.15 / size;

  // Brand token: #2563EB (37, 99, 235) flat solid squircle with white (#FFFFFF) voice-notebook bars
  const bgR = 37;
  const bgG = 99;
  const bgB = 235;

  const bars = [
    { cx: 0.30, cy: 0.50, hw: 0.055, hh: 0.16, r: 0.055 },
    { cx: 0.50, cy: 0.50, hw: 0.055, hh: 0.27, r: 0.055 },
    { cx: 0.70, cy: 0.50, hw: 0.055, hh: 0.20, r: 0.055 },
  ];

  for (let y = 0; y < size; y += 1) {
    const ny = (y + 0.5) / size;
    for (let x = 0; x < size; x += 1) {
      const nx = (x + 0.5) / size;
      const idx = (y * size + x) * 4;

      const tileDist = sdRoundedRect(nx, ny, 0.5, 0.5, 0.4375, 0.4375, 0.21);
      const tileAlpha = smoothCoverage(tileDist, aa);

      if (tileAlpha <= 0.001) {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
        continue;
      }

      let fgCoverage = 0;
      for (const bar of bars) {
        const d = sdRoundedRect(nx, ny, bar.cx, bar.cy, bar.hw, bar.hh, bar.r);
        fgCoverage = Math.max(fgCoverage, smoothCoverage(d, aa));
      }

      const r = Math.round(bgR * (1 - fgCoverage) + 255 * fgCoverage);
      const g = Math.round(bgG * (1 - fgCoverage) + 255 * fgCoverage);
      const b = Math.round(bgB * (1 - fgCoverage) + 255 * fgCoverage);
      const a = Math.round(tileAlpha * 255);

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }

  return encodeRgbaPng(size, size, rgba);
}

fs.mkdirSync(ICONS_DIR, { recursive: true });
for (const size of [16, 48, 128]) {
  const png = renderVoiceNoteIcon(size);
  const outPath = path.join(ICONS_DIR, `icon-${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${png.length} bytes)`);
}
