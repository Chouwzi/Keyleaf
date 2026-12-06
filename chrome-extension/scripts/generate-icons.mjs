import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICONS_DIR = path.resolve(__dirname, '..', 'icons');

// ============================================================================
// Concept 01 ("The Golden Keyleaf") Exact Analytical Geometry (φ = 1.61803398875)
// Matches concept-1-app-icon.svg: 512x512 Cobalt (#2563EB) squircle (rx = 116)
// with pure white (#FFFFFF) Golden Keyleaf mark scaled to 512 / φ.
// ============================================================================
const PHI = (1 + Math.sqrt(5)) / 2;
const SQ2 = Math.SQRT2;
const CANVAS = 512.0;
const CX = 256.0;
const CY = 256.0;
const U = 100.0;

const S = U * Math.pow(PHI, 3);    // 423.6068 — Master Keyline square
const R1 = U * Math.pow(PHI, 2);   // 261.8034 — Major TL & BR leaf vaults
const RK = U / PHI;                //  61.8034 — Central Key Aperture radius
const R_TR = U / Math.pow(PHI, 2); //  38.1966 — Top-Right leaf apex radius
const WH = U / Math.pow(PHI, 3);   //  23.6068 — Keyway half-width
const RF = U / Math.pow(PHI, 4);   //  14.5898 — Base 45° shoulder fillet radius

const X0 = CX - S / 2;
const Y0 = CY - S / 2;
const Y1 = CY + S / 2;

const P_X = CX + WH;
const P_Y = CY - WH;

const DIAG_OFFSET = WH * SQ2;
const FILLET_PULLBACK = RF * (SQ2 + 1);
const C_FLO_X = X0 + DIAG_OFFSET + FILLET_PULLBACK;
const C_FLO_Y = Y1 - RF;

// App Icon squircle & mark transform (exact match to concept-1-app-icon.svg)
const TILE_RX = 116.0;
const MARK_SCALE = (CANVAS / PHI) / S; // 0.746998
const MARK_TX = CX - CX * MARK_SCALE;  // 64.7685
const MARK_TY = CY - CY * MARK_SCALE;  // 64.7685

// Brand Cobalt #2563EB
const BG_R = 37;
const BG_G = 99;
const BG_B = 235;

const SUPERSAMPLE = 16;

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

function inRoundedRect(px, py, x, y, w, h, tl, tr, br, bl) {
  if (px < x || px > x + w || py < y || py > y + h) return false;
  if (tl > 0 && px < x + tl && py < y + tl) {
    return Math.hypot(px - (x + tl), py - (y + tl)) <= tl;
  }
  if (tr > 0 && px > x + w - tr && py < y + tr) {
    return Math.hypot(px - (x + w - tr), py - (y + tr)) <= tr;
  }
  if (br > 0 && px > x + w - br && py > y + h - br) {
    return Math.hypot(px - (x + w - br), py - (y + h - br)) <= br;
  }
  if (bl > 0 && px < x + bl && py > y + h - bl) {
    return Math.hypot(px - (x + bl), py - (y + h - bl)) <= bl;
  }
  return true;
}

function inLowerFilletTrim(qx, qy) {
  const fx = qx - C_FLO_X;
  const fy = qy - C_FLO_Y;
  return fx < 0 && fx < fy && Math.hypot(fx, fy) > RF;
}

function isInsideGoldenKeyleaf(px, py) {
  if (!inRoundedRect(px, py, X0, Y0, S, S, R1, R_TR, R1, 0)) return false;
  // Exclude circular Key Aperture
  const dx = px - P_X;
  const dy = py - P_Y;
  if (Math.hypot(dx, dy) < RK) return false;
  // Exclude diagonal keyway channel SW of focal center P
  const alongSW = (-dx + dy) / SQ2;
  const perp = Math.abs(dx + dy) / SQ2;
  if (alongSW >= 0 && perp < WH) return false;
  // Exclude symmetrical 45° base shoulder fillet trims
  if (inLowerFilletTrim(px, py) || inLowerFilletTrim(CANVAS - py, CANVAS - px)) {
    return false;
  }
  return true;
}

function renderKeyleafIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const totalSamples = SUPERSAMPLE * SUPERSAMPLE;
  const invSize = CANVAS / size;
  const invScale = 1 / MARK_SCALE;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let tileHits = 0;
      let markHits = 0;

      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        const py = (y + (sy + 0.5) / SUPERSAMPLE) * invSize;
        const my = (py - MARK_TY) * invScale;
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const px = (x + (sx + 0.5) / SUPERSAMPLE) * invSize;
          if (!inRoundedRect(px, py, 0, 0, CANVAS, CANVAS, TILE_RX, TILE_RX, TILE_RX, TILE_RX)) {
            continue;
          }
          tileHits += 1;
          const mx = (px - MARK_TX) * invScale;
          if (isInsideGoldenKeyleaf(mx, my)) {
            markHits += 1;
          }
        }
      }

      const idx = (y * size + x) * 4;
      if (tileHits === 0) {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
        continue;
      }

      const fg = markHits / tileHits;
      rgba[idx] = Math.round(BG_R * (1 - fg) + 255 * fg);
      rgba[idx + 1] = Math.round(BG_G * (1 - fg) + 255 * fg);
      rgba[idx + 2] = Math.round(BG_B * (1 - fg) + 255 * fg);
      rgba[idx + 3] = Math.round((tileHits / totalSamples) * 255);
    }
  }

  return encodeRgbaPng(size, size, rgba);
}

fs.mkdirSync(ICONS_DIR, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const png = renderKeyleafIcon(size);
  const outPath = path.join(ICONS_DIR, `icon-${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${png.length} bytes)`);
}
