// 以純 Node 產生簡單的 PNG 圖示（藍底圓角方塊 + 白色線稿取景框）
import { deflateSync, crc32 } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = x < x0 + r ? x0 + r : x > x1 - r ? x1 - r : x;
  const cy = y < y0 + r ? y0 + r : y > y1 - r ? y1 - r : y;
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

// ---- 取景框線稿：由參考圖像素座標（136x140）正規化為 0..1 的矩形集合 ----
const VIEW_W = 136;
const VIEW_H = 140;
const GLYPH_SCALE = 0.78; // 取景框整體縮放（1 = 參考圖原尺寸）
const glyphRects = [
  [9, 12, 38, 27], // 上緣左段
  [48, 12, 71, 27], // 上緣中段
  [81, 12, 110, 27], // 上緣右段
  [8, 27, 22, 42], // 左邊上段
  [8, 52, 22, 75], // 左邊中段
  [8, 86, 22, 99], // 左邊下段
  [96, 27, 111, 42], // 右邊上段
  [96, 52, 111, 75], // 右邊中段
  [96, 86, 111, 99], // 右邊下段
  [9, 100, 38, 115], // 下緣左段
  [48, 100, 71, 115], // 下緣中段
  [81, 100, 125, 115], // 下緣右段（較長）
  [96, 115, 111, 130], // 右下短垂
].map(([x0, y0, x1, y1]) => {
  const c = 0.5;
  const sx = (n) => c + (n - c) * GLYPH_SCALE;
  return [sx(x0 / VIEW_W), sx(y0 / VIEW_H), sx(x1 / VIEW_W), sx(y1 / VIEW_H)];
});

// 判斷點是否落在取景框筆畫內
function inGlyph(u, v) {
  for (const [x0, y0, x1, y1] of glyphRects) {
    if (u >= x0 && u <= x1 && v >= y0 && v <= y1) return true;
  }
  return false;
}

// 在 0..1 座標系回傳顏色 [r,g,b,a]（藍色圓角底 + 白色線稿取景框）
function shade(u, v) {
  if (!inRoundRect(u, v, 0, 0, 1, 1, 0.22)) return [0, 0, 0, 0];
  const base = [28 + 26 * v, 64 + 44 * v, 172 - 6 * v, 255];
  if (!inGlyph(u, v)) return base;
  return [248, 250, 252, 255];
}

function render(size) {
  const buf = Buffer.alloc(size * size * 4);
  const ss = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = shade((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size);
          r += c[0] * c[3]; g += c[1] * c[3]; b += c[2] * c[3]; a += c[3];
        }
      }
      const o = (y * size + x) * 4;
      if (a > 0) {
        buf[o] = Math.round(r / a);
        buf[o + 1] = Math.round(g / a);
        buf[o + 2] = Math.round(b / a);
        buf[o + 3] = Math.round(a / (ss * ss));
      }
    }
  }
  return buf;
}

mkdirSync('icons', { recursive: true });
for (const s of [16, 32, 48, 128]) {
  writeFileSync(`icons/icon${s}.png`, encodePng(s, render(s)));
  console.log('icon' + s + '.png');
}
