// 以純 Node 產生簡單的 PNG 圖示（藍底圓角方塊 + 白色線稿相機）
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

// ---- 線稿輔助：以距離場判斷描邊 ----
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

// 點到線段距離
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// 點到圓環（描邊）距離
const ringDist = (px, py, cx, cy, r) => Math.abs(Math.hypot(px - cx, py - cy) - r);

// 圓角矩形邊界的距離
function roundRectDist(px, py, x0, y0, x1, y1, r) {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const qx = Math.abs(px - cx) - ((x1 - x0) / 2 - r);
  const qy = Math.abs(py - cy) - ((y1 - y0) / 2 - r);
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return Math.abs(outside + inside - r);
}

// 相機線稿：機身外框、取景窗凸起、鏡頭雙環、閃光燈刻線
function cameraDist(u, v) {
  return Math.min(
    roundRectDist(u, v, 0.15, 0.32, 0.85, 0.8, 0.07), // 機身
    ringDist(u, v, 0.5, 0.57, 0.16), // 鏡頭外環
    ringDist(u, v, 0.5, 0.57, 0.085), // 鏡頭內環
    segDist(u, v, 0.38, 0.32, 0.42, 0.24), // 觀景窗左斜邊
    segDist(u, v, 0.42, 0.24, 0.58, 0.24), // 觀景窗上緣
    segDist(u, v, 0.58, 0.24, 0.62, 0.32), // 觀景窗右斜邊
    segDist(u, v, 0.23, 0.4, 0.32, 0.4), // 閃光燈刻線
  );
}

// 在 0..1 座標系回傳顏色 [r,g,b,a]（藍色圓角底 + 白色線稿相機）
function shade(u, v) {
  if (!inRoundRect(u, v, 0, 0, 1, 1, 0.22)) return [0, 0, 0, 0];
  const base = [28 + 26 * v, 64 + 44 * v, 172 - 6 * v, 255];

  const HALF = 0.026; // 描邊半寬
  const FEATHER = 0.012; // 邊緣羽化
  const cov = clamp01((HALF + FEATHER - cameraDist(u, v)) / FEATHER);
  if (cov <= 0) return base;

  const stroke = [248, 250, 252];
  return [
    Math.round(base[0] * (1 - cov) + stroke[0] * cov),
    Math.round(base[1] * (1 - cov) + stroke[1] * cov),
    Math.round(base[2] * (1 - cov) + stroke[2] * cov),
    255,
  ];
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

mkdirSync('public/icons', { recursive: true });
for (const s of [16, 32, 48, 128]) {
  writeFileSync(`public/icons/icon${s}.png`, encodePng(s, render(s)));
  console.log('icon' + s + '.png');
}
