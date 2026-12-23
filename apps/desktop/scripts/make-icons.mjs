// Generates the desktop app icons (PNG + Windows ICO) with no dependencies.
// Run in CI before `tauri build`: node apps/desktop/scripts/make-icons.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(HERE, "../src-tauri/icons");

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function encodePng(size, rgba) {
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function mix(a, b, t) {
  return Math.round(a + (b - a) * t);
}

// Dark rounded tile with a teal gradient and a white "H" glyph.
function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const half = 0.5 - 0.04;
  const radius = 0.21;
  const glyph = (x, y) => {
    const leftBar = x >= 0.29 && x <= 0.4 && y >= 0.25 && y <= 0.75;
    const rightBar = x >= 0.6 && x <= 0.71 && y >= 0.25 && y <= 0.75;
    const crossBar = x >= 0.4 && x <= 0.6 && y >= 0.455 && y <= 0.545;
    return leftBar || rightBar || crossBar;
  };
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      const x = (px + 0.5) / size;
      const y = (py + 0.5) / size;
      const qx = Math.max(Math.abs(x - 0.5) - (half - radius), 0);
      const qy = Math.max(Math.abs(y - 0.5) - (half - radius), 0);
      const offset = (py * size + px) * 4;
      if (Math.hypot(qx, qy) > radius) continue;
      if (glyph(x, y)) {
        rgba[offset] = 248;
        rgba[offset + 1] = 250;
        rgba[offset + 2] = 252;
        rgba[offset + 3] = 255;
        continue;
      }
      const t = Math.min(1, Math.max(0, (x + y) / 2));
      rgba[offset] = mix(11, 14, t);
      rgba[offset + 1] = mix(16, 116, t);
      rgba[offset + 2] = mix(32, 144, t);
      rgba[offset + 3] = 255;
    }
  }
  return rgba;
}

// 32-bit BGRA DIB (BITMAPINFOHEADER + XOR pixels + AND mask) for an ICO entry.
function icoBitmap(size, rgba) {
  const header = Buffer.alloc(40);
  const pixelBytes = size * size * 4;
  const maskRow = Math.ceil(size / 32) * 4;
  const maskBytes = maskRow * size;
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(pixelBytes + maskBytes, 20);
  const pixels = Buffer.alloc(pixelBytes);
  for (let y = 0; y < size; y += 1) {
    const sourceRow = size - 1 - y;
    for (let x = 0; x < size; x += 1) {
      const s = (sourceRow * size + x) * 4;
      const d = (y * size + x) * 4;
      pixels[d] = rgba[s + 2];
      pixels[d + 1] = rgba[s + 1];
      pixels[d + 2] = rgba[s];
      pixels[d + 3] = rgba[s + 3];
    }
  }
  return Buffer.concat([header, pixels, Buffer.alloc(maskBytes)]);
}

function encodeIco(sizes) {
  const images = sizes.map((size) => icoBitmap(size, renderIcon(size)));
  const directory = Buffer.alloc(6 + sizes.length * 16);
  directory.writeUInt16LE(0, 0);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(sizes.length, 4);
  let offset = directory.length;
  sizes.forEach((size, index) => {
    const entry = 6 + index * 16;
    directory[entry] = size >= 256 ? 0 : size;
    directory[entry + 1] = size >= 256 ? 0 : size;
    directory[entry + 2] = 0;
    directory[entry + 3] = 0;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(images[index].length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += images[index].length;
  });
  return Buffer.concat([directory, ...images]);
}

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(resolve(OUT_DIR, "32x32.png"), encodePng(32, renderIcon(32)));
writeFileSync(resolve(OUT_DIR, "128x128.png"), encodePng(128, renderIcon(128)));
writeFileSync(resolve(OUT_DIR, "128x128@2x.png"), encodePng(256, renderIcon(256)));
writeFileSync(resolve(OUT_DIR, "icon.png"), encodePng(512, renderIcon(512)));
writeFileSync(resolve(OUT_DIR, "icon.ico"), encodeIco([16, 32, 48, 256]));
console.log(`[desktop] icons written to ${OUT_DIR}`);
