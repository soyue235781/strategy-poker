'use strict';
/*
 * Generates the Rivotal brand images in the site's pixel-art palette (no dependencies):
 *   public/og-image.png          1200×630 share preview (Open Graph / Twitter)
 *   public/favicon.svg           browser tab icon (vector pixels)
 *   public/favicon-32.png        32×32 fallback icon
 *   public/apple-touch-icon.png  180×180 home-screen icon
 *   public/icon-512.png          512×512 (web app manifest)
 * Run: node tools/make-brand-images.js
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, '..', 'public');
const C = { // public/css/style.css :root
  bg: '#0f0d1e', bgChk: '#14112a', panel: '#221e3d', line: '#463f78', ink: '#07060f',
  gold: '#f7c548', goldShadow: '#a3561d', muted: '#9d95c9', suit: '#ff5d73', gold2: '#ffe08a',
};

// 5×7 pixel font (only the letters we need) and 7×7 suit sprites.
const FONT = {
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'], I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'], O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'], A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'], S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'], G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'], C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'], M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};
const SUITS = {
  spade: ['0001000', '0011100', '0111110', '1111111', '1111111', '0001000', '0011100'],
  heart: ['0110110', '1111111', '1111111', '1111111', '0111110', '0011100', '0001000'],
  diamond: ['0001000', '0011100', '0111110', '1111111', '0111110', '0011100', '0001000'],
  club: ['0011100', '0011100', '1101011', '1111111', '1101011', '0001000', '0011100'],
};

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
class Canvas {
  constructor(w, h, fill) { this.w = w; this.h = h; this.px = Buffer.alloc(w * h * 3); this.rect(0, 0, w, h, fill); }
  rect(x, y, w, h, hex) {
    const [r, g, b] = rgb(hex);
    for (let j = Math.max(0, y); j < Math.min(this.h, y + h); j++) {
      for (let i = Math.max(0, x); i < Math.min(this.w, x + w); i++) { const o = (j * this.w + i) * 3; this.px[o] = r; this.px[o + 1] = g; this.px[o + 2] = b; }
    }
  }
  sprite(rows, x, y, s, hex) { rows.forEach((row, j) => [...row].forEach((c, i) => { if (c === '1') this.rect(x + i * s, y + j * s, s, s, hex); })); }
  textWidth(str, s, gap) { return str.length * 5 * s + (str.length - 1) * gap; }
  text(str, x, y, s, gap, hex) { [...str].forEach((ch, k) => this.sprite(FONT[ch], x + k * (5 * s + gap), y, s, hex)); }
  /** Text with the logo's stepped pixel shadow (same as .logo .mark in the CSS). */
  logo(str, cx, y, s, gap) {
    const x = Math.round(cx - this.textWidth(str, s, gap) / 2);
    const d = Math.max(1, Math.round(s / 3));
    this.text(str, x + 2 * d, y + 2 * d, s, gap, C.ink);
    this.text(str, x + d, y + d, s, gap, C.goldShadow);
    this.text(str, x, y, s, gap, C.gold);
  }
  png() {
    const raw = Buffer.alloc((this.w * 3 + 1) * this.h);
    for (let j = 0; j < this.h; j++) { raw[j * (this.w * 3 + 1)] = 0; this.px.copy(raw, j * (this.w * 3 + 1) + 1, j * this.w * 3, (j + 1) * this.w * 3); }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.w, 0); ihdr.writeUInt32BE(this.h, 4); ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
  }
}
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
function crc32(buf) { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function checker(cv, cell) {
  for (let y = 0; y < cv.h; y += cell) for (let x = 0; x < cv.w; x += cell) if (((x + y) / cell) % 2) cv.rect(x, y, cell, cell, C.bgChk);
}

// ----- Open Graph image 1200×630
function ogImage() {
  const cv = new Canvas(1200, 630, C.bg);
  checker(cv, 6);
  const px = 6; const [x, y, w, h] = [150, 105, 900, 420];
  cv.rect(x + 2 * px, y + 2 * px, w, h, C.ink); // panel shadow
  cv.rect(x - px, y - px, w + 2 * px, h + 2 * px, C.line);
  cv.rect(x, y, w, h, C.panel);
  cv.logo('RIVOTAL', 600, 170, 18, 18);
  cv.text('STRATEGY CARD GAME', Math.round(600 - cv.textWidth('STRATEGY CARD GAME', 5, 7) / 2), 345, 5, 7, C.muted);
  const suits = ['spade', 'heart', 'diamond', 'club']; const s = 8; const step = 7 * s + 40;
  const sx = Math.round(600 - (suits.length * 7 * s + (suits.length - 1) * 40) / 2);
  suits.forEach((k, i) => cv.sprite(SUITS[k], sx + i * step, 410, s, k === 'spade' || k === 'club' ? C.gold2 : C.suit));
  return cv.png();
}

// ----- square icon: a gold "R" on the dark background
function icon(size) {
  const cv = new Canvas(size, size, C.bg);
  const s = Math.max(2, Math.floor(size / 10)); // glyph is 5×7 → about half the width, 70 % of the height
  const gx = Math.round((size - 5 * s) / 2) - Math.round(s / 3); const gy = Math.round((size - 7 * s) / 2) - Math.round(s / 3);
  if (size >= 64) { cv.rect(0, 0, size, Math.round(size / 16), C.line); cv.rect(0, size - Math.round(size / 16), size, Math.round(size / 16), C.line); }
  const d = Math.max(1, Math.round(s / 3));
  cv.sprite(FONT.R, gx + 2 * d, gy + 2 * d, s, C.ink);
  cv.sprite(FONT.R, gx + d, gy + d, s, C.goldShadow);
  cv.sprite(FONT.R, gx, gy, s, C.gold);
  return cv.png();
}

function faviconSvg() {
  // 18×18 grid, glyph pixels 2×2, stepped shadow like the logo
  const rects = (ox, oy, fill) => FONT.R.flatMap((row, j) => [...row].map((c, i) => (c === '1' ? `<rect x="${ox + i * 2}" y="${oy + j * 2}" width="2" height="2" fill="${fill}"/>` : ''))).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18" shape-rendering="crispEdges"><rect width="18" height="18" fill="${C.bg}"/>`
    + rects(5, 3, C.ink) + rects(4, 2, C.goldShadow) + rects(3, 1, C.gold) + '</svg>\n';
}
fs.writeFileSync(path.join(OUT, 'og-image.png'), ogImage());
fs.writeFileSync(path.join(OUT, 'favicon-32.png'), icon(32));
fs.writeFileSync(path.join(OUT, 'apple-touch-icon.png'), icon(180));
fs.writeFileSync(path.join(OUT, 'icon-512.png'), icon(512));
fs.writeFileSync(path.join(OUT, 'favicon.svg'), faviconSvg());
console.log('brand images written to public/');
