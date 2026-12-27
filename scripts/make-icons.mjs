// Draws the app's icon, a chat bubble:
// - for the menu bar, as macOS template images: assets/trayTemplate.png (16 px) and @2x
// - for the web app on a phone's Home Screen: src/renderer/public/*.png, on a dark square
//   node scripts/make-icons.mjs

import { writeFileSync, mkdirSync } from "node:fs";
import { deflateSync } from "node:zlib";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** @param {(x: number, y: number) => number[]} colorAt red, green, blue, alpha, 0–255 */
function png(size, colorAt) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const offset = y * (size * 4 + 1) + 1 + x * 4;
      raw.set(colorAt(x, y), offset);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Shapes in a 16-unit box. The bubble is a rounded rectangle (a signed distance,
// negative = inside) with a tail at the bottom left, and three dots cut out of it.
const bubble = (x, y) => {
  const qx = Math.abs(x - 8) - 6.5 + 2.5;
  const qy = Math.abs(y - 6.75) - 4.75 + 2.5;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - 2.5;
};
const tail = (x, y) => y >= 10 && y <= 14.6 && x >= 3.6 && x <= 3.6 + ((14.6 - y) * 4.4) / 4.6;
const dot = (x, y) => [5, 8, 11].some((cx) => Math.hypot(x - cx, y - 6.75) <= 1.05);
const inside = (x, y) => (bubble(x, y) <= 0 || tail(x, y)) && !dot(x, y);

function alphaFor(size) {
  const scale = 16 / size;
  const samples = 4;
  return (px, py) => {
    let hits = 0;
    for (let sy = 0; sy < samples; sy++) {
      for (let sx = 0; sx < samples; sx++) {
        const x = (px + (sx + 0.5) / samples) * scale;
        const y = (py + (sy + 0.5) / samples) * scale;
        if (inside(x, y)) hits++;
      }
    }
    return hits / (samples * samples);
  };
}

// The menu bar colors it: only the shape counts.
const template = (size) => {
  const alphaAt = alphaFor(size);
  return png(size, (x, y) => [0, 0, 0, Math.round(255 * alphaAt(x, y))]);
};

// The phone rounds the corners itself, and may cut a circle: the bubble takes the middle 56%.
const BACK = [27, 28, 34];
const FRONT = [138, 180, 255];
const SHARE = 0.56;
const homeScreen = (size) => {
  const alphaAt = alphaFor(size * SHARE);
  // The bubble's own middle is at 8, 8.3 of its 16-unit box.
  const left = size / 2 - (size * SHARE) / 2;
  const top = size / 2 - (size * SHARE * 8.3) / 16;
  return png(size, (x, y) => {
    const alpha = alphaAt(x - left, y - top);
    return [...BACK.map((back, i) => Math.round(back + (FRONT[i] - back) * alpha)), 255];
  });
};

const write = (file, data) => writeFileSync(new URL(`../${file}`, import.meta.url), data);
mkdirSync(new URL("../assets/", import.meta.url), { recursive: true });
write("assets/trayTemplate.png", template(16));
write("assets/trayTemplate@2x.png", template(32));
mkdirSync(new URL("../src/renderer/public/", import.meta.url), { recursive: true });
write("src/renderer/public/icon-192.png", homeScreen(192));
write("src/renderer/public/icon-512.png", homeScreen(512));
write("src/renderer/public/apple-touch-icon.png", homeScreen(180));
console.log("Wrote the menu-bar and Home Screen icons");
