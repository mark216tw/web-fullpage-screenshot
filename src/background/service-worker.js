import { saveShot } from '../lib/db.js';
import { covers, frameRows, sameGeometry, scrollPositions, snapBottom } from './coverage.js';

const MAX_CSS_HEIGHT = 30000; // 頁面高度上限，避免無限捲動頁面失控
const MAX_CANVAS_DIM = 16384; // Chrome canvas 單邊上限
const MAX_CANVAS_AREA = 100_000_000; // 面積上限，同時控制記憶體用量
const MIN_CAPTURE_INTERVAL = 510; // captureVisibleTab 每秒最多 2 次，搭配重試機制縮短等待

const INNER_EDGE = 8; // 內層容器邊緣略過的 CSS px，避免固定列的陰影在每段重複出現

const MENU_ID = 'fullpage-capture';
const VIEWPORT_MENU_ID = 'viewport-capture';
const RECENT_MENU_ID = 'recent-captures';

class CaptureError extends Error {
  constructor(key) {
    super(key);
    this.key = key;
  }
}

let current = null;
const cancelledBadges = new Map();

function stop(job, reason) {
  if (job.stopped || job.phase === 'saving') return;
  job.stopped = reason;
  job.page?.close();
}

function checkStopped(job) {
  if (job.stopped) throw new CaptureError(job.stopped);
}

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  if (current?.windowId === windowId && current.tabId !== tabId &&
      (current.phase === 'preparing' || current.phase === 'capturing')) stop(current, 'errTabChanged');
});
chrome.tabs.onRemoved.addListener((tabId) => {
  if (current?.tabId === tabId) stop(current, 'errTabClosed');
});
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (current?.tabId === tabId && info.status === 'loading' &&
      (current.phase === 'preparing' || current.phase === 'capturing')) stop(current, 'errPageChanged');
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: chrome.i18n.getMessage('menuCapture'),
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: VIEWPORT_MENU_ID,
      title: chrome.i18n.getMessage('menuViewport'),
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: RECENT_MENU_ID,
      title: chrome.i18n.getMessage('recentTitle'),
      contexts: ['action'],
    });
  });
});

chrome.action.onClicked.addListener((tab) => void startCapture(tab));
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === RECENT_MENU_ID) {
    void chrome.tabs.create({ url: chrome.runtime.getURL('preview.html?recent') });
  }
  if (info.menuItemId === MENU_ID && tab) void startCapture(tab);
  if (info.menuItemId === VIEWPORT_MENU_ID && tab) void startCapture(tab, 'viewport');
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startCapture(tab, mode = 'full') {
  if (tab.id === undefined) return;
  // 只允許在原分頁再次觸發來取消，不影響其他分頁的工作。
  if (current) {
    if (current.tabId === tab.id && current.windowId === tab.windowId) stop(current, 'cancelled');
    return;
  }
  const job = { id: crypto.randomUUID(), tabId: tab.id, windowId: tab.windowId, phase: 'capturing' };
  current = job;
  clearTimeout(cancelledBadges.get(job.tabId));
  cancelledBadges.delete(job.tabId);
  const setBadge = (text) => chrome.action.setBadgeText({ tabId: job.tabId, text }).catch(() => {});
  const setTitle = (title) => chrome.action.setTitle({ tabId: job.tabId, title }).catch(() => {});
  void chrome.action.setBadgeBackgroundColor({ tabId: job.tabId, color: '#2563eb' }).catch(() => {});
  void setBadge('…');
  void setTitle(chrome.i18n.getMessage('progressHint'));
  try {
    const id = mode === 'viewport' ? await captureViewport(tab, job) : await capture(job);
    await openPreview(job, `id=${encodeURIComponent(id)}`);
  } catch (e) {
    const key = job.stopped ?? (e instanceof CaptureError ? e.key : 'errCapture');
    if (key === 'cancelled') {
      void setBadge('×');
      void setTitle(chrome.i18n.getMessage('progressCancelled'));
      cancelledBadges.set(job.tabId, setTimeout(() => {
        cancelledBadges.delete(job.tabId);
        void setBadge('');
        void setTitle(chrome.i18n.getMessage('extName'));
      }, 2500));
      return;
    }
    if (!(e instanceof CaptureError)) console.error(e);
    await openPreview(job, `error=${encodeURIComponent(key)}&mode=${mode}`).catch(console.error);
  } finally {
    current = null;
    if (!cancelledBadges.has(job.tabId)) {
      void setBadge('');
      void setTitle(chrome.i18n.getMessage('extName'));
    }
  }
}

async function openPreview(job, query) {
  const url = chrome.runtime.getURL(`preview.html?${query}`);
  const source = await chrome.tabs.get(job.tabId).catch(() => undefined);
  if (source?.windowId === job.windowId) {
    try {
      await chrome.tabs.create({ url, windowId: job.windowId, index: source.index + 1, openerTabId: job.tabId });
      return;
    } catch {
      // 原分頁可能在查詢後關閉，仍顯示結果。
    }
  }
  await chrome.tabs.create({ url });
}

class CapturePage {
  closed = false;
  pending;

  constructor(port) {
    this.port = port;
    port.onMessage.addListener((reply) => this.pending?.(reply));
    port.onDisconnect.addListener(() => {
      // 讀取 lastError 避免未處理的 Chrome API 錯誤。
      void chrome.runtime.lastError;
      this.closed = true;
      this.pending?.();
    });
  }

  request(command, input) {
    return new Promise((resolve, reject) => {
      if (this.closed || this.pending) return reject(new CaptureError('errCapture'));
      this.pending = (reply) => {
        this.pending = undefined;
        if (!reply?.ok) reject(new CaptureError('errCapture'));
        else resolve(reply.output);
      };
      try {
        this.port.postMessage({ command, input });
      } catch {
        this.close();
      }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pending?.();
    this.port.disconnect();
  }
}

async function connectPage(job) {
  await ensureSameTab(job);
  const [injected] = await chrome.scripting.executeScript({
    target: { tabId: job.tabId }, files: ['src/background/page-scripts.js'],
  }).catch(() => { throw new CaptureError('errRestricted'); });
  await ensureSameTab(job);
  if (!injected?.documentId) throw new CaptureError('errCapture');
  return new CapturePage(chrome.tabs.connect(job.tabId, {
    documentId: injected.documentId, name: `fps-capture:${job.id}`,
  }));
}

async function ensureSameTab(job) {
  checkStopped(job);
  let t;
  try {
    t = await chrome.tabs.get(job.tabId);
  } catch {
    throw new CaptureError('errTabClosed');
  }
  checkStopped(job);
  if (!t.active || t.windowId !== job.windowId) throw new CaptureError('errTabChanged');
}

let lastCaptureAt = 0;
async function captureFrame(job, validate) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const wait = lastCaptureAt + MIN_CAPTURE_INTERVAL - Date.now();
    if (wait > 0) await sleep(wait);
    await ensureSameTab(job);
    await validate?.();
    checkStopped(job);
    try {
      lastCaptureAt = Date.now();
      const dataUrl = await chrome.tabs.captureVisibleTab(job.windowId, { format: 'png' });
      await ensureSameTab(job);
      await validate?.();
      return await (await fetch(dataUrl)).blob();
    } catch (e) {
      const msg = String(e?.message ?? e);
      if (/cannot (access|capture)|not allowed|permission/i.test(msg)) throw new CaptureError('errRestricted');
      if (/MAX_CAPTURE|quota|rate/i.test(msg)) {
        await sleep(800);
        continue;
      }
      throw e;
    }
  }
  throw new CaptureError('errCapture');
}

async function captureViewport(tab, job) {
  if (tab.url && !/^(https?|file):/i.test(tab.url)) {
    throw new CaptureError('errRestricted');
  }
  const blob = await captureFrame(job);
  checkStopped(job);
  job.phase = 'encoding';
  const bitmap = await createImageBitmap(blob);
  const { width, height } = bitmap;
  bitmap.close();
  checkStopped(job);
  job.phase = 'saving';
  const id = crypto.randomUUID();
  await saveShot({
    id, blob, width, height, title: tab.title ?? '', url: tab.url ?? '',
    createdAt: Date.now(), scaled: false, truncated: false, mode: 'viewport',
  });
  return id;
}

/** 取得像素列中最常見的顏色，用來延伸側欄背景。 */
function dominantColor(ctx, x, y, width) {
  const { data } = ctx.getImageData(x, y, width, 1);
  const counts = new Map();
  let best = '#fff';
  let most = 0;
  for (let i = 0; i < data.length; i += 4) {
    const color = `rgb(${data[i]},${data[i + 1]},${data[i + 2]})`;
    const count = (counts.get(color) ?? 0) + 1;
    counts.set(color, count);
    if (count > most) [best, most] = [color, count];
  }
  return best;
}

async function capture(job) {
  const { tabId } = job;
  const setBadge = (text) => chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  const hint = chrome.i18n.getMessage('progressHint');
  const progress = (text, ratio, nextStep = hint) => ({ text, ratio, hint: nextStep });
  job.phase = 'preparing';
  try {
    const page = job.page = await connectPage(job);
    checkStopped(job);
    const info = await page.request('prepare', {
      maxHeight: MAX_CSS_HEIGHT, progress: progress(chrome.i18n.getMessage('progressPreparing'), 0),
    });
    checkStopped(job);
    job.phase = 'capturing';
    const { viewportW, viewportH, clientW, clientH, clip } = info;
    const totalH = Math.min(info.totalH, MAX_CSS_HEIGHT);
    const truncated = info.totalH > MAX_CSS_HEIGHT;
    if (viewportW <= 0 || viewportH <= 0 || clientW <= 0 || clientH <= 0 || totalH <= 0) throw new CaptureError('errCaptureUnstable');
    // 內層容器被截斷時不會捲到底，最後一段只到容器下緣。
    const positions = clip
      ? scrollPositions(totalH, truncated ? clip.bottom : clientH, clip.bottom - clip.top, INNER_EDGE * 2)
      : scrollPositions(totalH, clientH);
    const spans = [];
    const validateSample = (sample, expected) => {
      if (!sameGeometry(info, sample) || sample.x !== 0 || !Number.isFinite(sample.y) || sample.y < 0 ||
          (expected && expected.y !== sample.y)) throw new CaptureError('errCaptureUnstable');
    };

    let canvas = null;
    let ctx = null;
    let outScale = 1; // 輸出像素 / CSS px
    let scaled = false;
    let frameWidth = 0;
    let frameHeight = 0;

    for (let i = 0; i < positions.length; i++) {
      await ensureSameTab(job);
      void setBadge(`${i + 1}/${positions.length}`);

      const scroll = await page.request('scroll', {
        y: positions[i], index: i, count: positions.length,
      });
      checkStopped(job);
      validateSample(scroll);

      const bitmap = await createImageBitmap(await captureFrame(job, async () => {
        validateSample(await page.request('sample', undefined), scroll);
      }));
      try {
        checkStopped(job);
        const deviceScale = bitmap.width / viewportW; // 每個 CSS px 對應的實體像素
        // 有水平捲軸時才依 CSS 尺寸裁切；否則保留截圖的實際像素高度。
        const srcW = Math.min(bitmap.width, Math.round(clientW * deviceScale));
        const srcH = Math.min(bitmap.height, Math.round(clientH * bitmap.height / viewportH));
        if (!canvas || !ctx) {
          frameWidth = bitmap.width;
          frameHeight = bitmap.height;
          // 依第一張實際取得的解析度決定輸出尺寸
          let s = deviceScale;
          const w0 = clientW * s;
          const h0 = totalH === clientH ? srcH : totalH * s;
          const limit = Math.min(
            1,
            MAX_CANVAS_DIM / w0,
            MAX_CANVAS_DIM / h0,
            Math.sqrt(MAX_CANVAS_AREA / (w0 * h0)),
          );
          if (limit < 1) {
            s *= limit;
            scaled = true;
          }
          outScale = s;
          canvas = new OffscreenCanvas(Math.max(1, Math.round(w0 * limit)), Math.max(1, Math.round(h0 * limit)));
          const c = canvas.getContext('2d');
          if (!c) throw new CaptureError('errCapture');
          ctx = c;
          ctx.imageSmoothingQuality = 'high';
        } else if (bitmap.width !== frameWidth || bitmap.height !== frameHeight) {
          throw new CaptureError('errCaptureUnstable');
        }

        // 裁除捲軸，並以實際捲動位置計算目標像素列。
        // 使用內層容器時，第一段畫整個畫面，之後只接上容器所在的欄位。
        const area = clip && scroll.clip;
        const bottom = area && area.bottom < clientH ? Math.min(srcH, Math.round(area.bottom * deviceScale)) : srcH;
        const top = area && i > 0 ? Math.round((area.top + INNER_EDGE) * deviceScale) : 0;
        let [start, end] = frameRows(scroll.y + top / deviceScale, bottom - top, deviceScale, outScale);
        if (i === positions.length - 1) end = snapBottom(end, canvas.height, outScale);
        if (srcW <= 0 || bottom <= top || end <= start) throw new CaptureError('errCaptureUnstable');
        const drawColumn = (x0, x1, sy, sh, dy, dh) => {
          const sx = Math.round(x0 * deviceScale);
          const sw = Math.min(srcW, Math.round(x1 * deviceScale)) - sx;
          const dx = Math.round(x0 * outScale);
          const dw = (x1 >= clientW ? canvas.width : Math.round(x1 * outScale)) - dx;
          if (sw > 0 && dw > 0) ctx.drawImage(bitmap, sx, sy, sw, sh, dx, dy, dw, dh);
        };
        if (!area) {
          ctx.drawImage(bitmap, 0, 0, srcW, srcH, 0, start, canvas.width, end - start);
        } else {
          // 兩側欄位只隨文件捲動；其下方以背景色延伸，不留透明空白。
          const windowY = Math.max(0, scroll.y - (info.totalH - info.rootH));
          if (i === 0 || windowY > 0) {
            const [sideStart, sideEnd] = frameRows(windowY, srcH, deviceScale, outScale);
            for (const [x0, x1] of [[0, clip.left], [clip.right, clientW]]) {
              if (x1 <= x0) continue;
              drawColumn(x0, x1, 0, srcH, sideStart, sideEnd - sideStart);
              const dx = Math.round(x0 * outScale);
              const dw = (x1 >= clientW ? canvas.width : Math.round(x1 * outScale)) - dx;
              if (dw <= 0 || sideEnd >= canvas.height) continue;
              ctx.fillStyle = dominantColor(ctx, dx, sideEnd - 1, dw);
              ctx.fillRect(dx, sideEnd, dw, canvas.height - sideEnd);
            }
          }
          drawColumn(clip.left, clip.right, top, bottom - top, start, end - start);
        }
        spans.push([start, end]);
      } finally {
        bitmap.close();
      }
    }

    if (!canvas) throw new CaptureError('errCapture');
    if (!covers(spans, canvas.height)) throw new CaptureError('errCaptureUnstable');
    // 先還原頁面狀態，保留進度提示顯示「正在產生圖片…」，避免長圖編碼期間畫面無反應
    checkStopped(job);
    job.phase = 'encoding';
    await page.request('restore', progress(chrome.i18n.getMessage('progressEncoding'), 1, chrome.i18n.getMessage('progressEncodingHint')));
    checkStopped(job);

    void setBadge('…');
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    checkStopped(job);
    job.phase = 'saving';
    const id = crypto.randomUUID();
    await saveShot({
      id,
      blob,
      width: canvas.width,
      height: canvas.height,
      title: info.title,
      url: info.url,
      createdAt: Date.now(),
      scaled,
      truncated,
      mode: 'full',
    });
    return id;
  } finally {
    job.page?.close();
    job.page = undefined;
  }
}
