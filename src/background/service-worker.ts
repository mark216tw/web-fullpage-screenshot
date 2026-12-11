import { saveShot } from '../lib/db';
import { pageCloseProgress, pagePrepare, pageProgress, pageRestore, pageScrollTo } from './page-scripts';
import type { PrepareResult, ScrollResult } from './page-scripts';

const MAX_CSS_HEIGHT = 30000; // 頁面高度上限，避免無限捲動頁面失控
const MAX_CANVAS_DIM = 16384; // Chrome canvas 單邊上限
const MAX_CANVAS_AREA = 100_000_000; // 面積上限，同時控制記憶體用量
const MIN_CAPTURE_INTERVAL = 510; // captureVisibleTab 每秒最多 2 次，搭配重試機制縮短等待

const MENU_ID = 'fullpage-capture';

class CaptureError extends Error {
  constructor(public key: string) {
    super(key);
  }
}

let current: { cancelled: boolean } | null = null;

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: chrome.i18n.getMessage('menuCapture'),
      contexts: ['page'],
    });
  });
});

chrome.action.onClicked.addListener((tab) => void startCapture(tab));
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_ID && tab) void startCapture(tab);
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function startCapture(tab: chrome.tabs.Tab): Promise<void> {
  // 擷取中再按一次 = 取消
  if (current) {
    current.cancelled = true;
    return;
  }
  const job = { cancelled: false };
  current = job;
  try {
    const id = await capture(tab, job);
    if (id) {
      await chrome.tabs.create({
        url: chrome.runtime.getURL(`preview.html?id=${encodeURIComponent(id)}`),
        index: tab.index + 1,
        openerTabId: tab.id,
      });
    }
  } catch (e) {
    const key = e instanceof CaptureError ? e.key : 'errCapture';
    if (!(e instanceof CaptureError)) console.error(e);
    await chrome.tabs.create({
      url: chrome.runtime.getURL(`preview.html?error=${encodeURIComponent(key)}`),
      index: tab.index + 1,
    });
  } finally {
    current = null;
    if (tab.id !== undefined) void chrome.action.setBadgeText({ tabId: tab.id, text: '' }).catch(() => {});
  }
}

async function ensureSameTab(tabId: number, windowId: number): Promise<void> {
  let t: chrome.tabs.Tab;
  try {
    t = await chrome.tabs.get(tabId);
  } catch {
    throw new CaptureError('errTabChanged');
  }
  if (!t.active || t.windowId !== windowId) throw new CaptureError('errTabChanged');
}

async function captureFrame(windowId: number, lastAt: { v: number }): Promise<ImageBitmap> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const wait = lastAt.v + MIN_CAPTURE_INTERVAL - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      lastAt.v = Date.now();
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
      const blob = await (await fetch(dataUrl)).blob();
      return await createImageBitmap(blob);
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (/MAX_CAPTURE|quota|rate/i.test(msg)) {
        await sleep(800);
        continue;
      }
      throw e;
    }
  }
  throw new CaptureError('errCapture');
}

async function capture(tab: chrome.tabs.Tab, job: { cancelled: boolean }): Promise<string | null> {
  if (tab.id === undefined || tab.windowId === undefined) throw new CaptureError('errRestricted');
  const tabId = tab.id;
  const windowId = tab.windowId;

  const setBadge = (text: string) => chrome.action.setBadgeText({ tabId, text });
  void chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' });
  void setBadge('…');

  const showProgress = (text: string, ratio: number) =>
    chrome.scripting
      .executeScript({ target: { tabId }, func: pageProgress, args: [text, ratio] })
      .catch(() => {});

  // 1) 量測頁面
  let info: PrepareResult;
  try {
    await showProgress(chrome.i18n.getMessage('progressPreparing'), 0);
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: pagePrepare,
      args: [MAX_CSS_HEIGHT],
    });
    if (!res?.result) throw new Error('no result');
    info = res.result;
  } catch {
    throw new CaptureError('errRestricted');
  }

  const closeProgress = async () => {
    await chrome.scripting
      .executeScript({ target: { tabId }, func: pageCloseProgress })
      .catch(() => {});
  };
  const restorePage = async () => {
    await chrome.scripting.executeScript({ target: { tabId }, func: pageRestore }).catch(() => {});
  };
  const restore = async () => {
    await closeProgress();
    await restorePage();
  };

  try {
    const { viewportW, viewportH, clientW, totalH, truncated } = info;
    const lastAt = { v: 0 };

    // 要擷取的捲動位置
    const maxY = Math.max(0, totalH - viewportH);
    const positions: number[] = [];
    for (let y = 0; y < totalH; y += viewportH) positions.push(Math.min(y, maxY));
    const unique = [...new Set(positions)];

    let canvas: OffscreenCanvas | null = null;
    let ctx: OffscreenCanvasRenderingContext2D | null = null;
    let outScale = 1; // 輸出像素 / CSS px
    let scaled = false;

    for (let i = 0; i < unique.length; i++) {
      if (job.cancelled) {
        await restore();
        return null;
      }
      void setBadge(`${i + 1}/${unique.length}`);
      await ensureSameTab(tabId, windowId);

      const progressText = chrome.i18n.getMessage('progressCapturing', [
        String(i + 1),
        String(unique.length),
      ]);
      // pageScrollTo 會先更新進度文字，捲動完成後於截圖前隱藏進度提示，避免被拍進去
      const [res] = await chrome.scripting.executeScript({
        target: { tabId },
        func: pageScrollTo,
        args: [unique[i], i, unique.length, progressText, i / unique.length],
      });
      const scroll = res?.result as ScrollResult | undefined;
      const actualY = scroll?.y ?? unique[i];

      await ensureSameTab(tabId, windowId);
      const bitmap = await captureFrame(windowId, lastAt);
      // 截圖完成，立刻把進度提示顯示回來
      void showProgress(progressText, (i + 1) / unique.length);
      const deviceScale = bitmap.width / viewportW; // 每個 CSS px 對應的實體像素

      if (!canvas || !ctx) {
        // 依第一張實際取得的解析度決定輸出尺寸
        let s = deviceScale;
        const w0 = clientW * s;
        const h0 = totalH * s;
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
        canvas = new OffscreenCanvas(Math.max(1, Math.round(clientW * s)), Math.max(1, Math.round(totalH * s)));
        const c = canvas.getContext('2d');
        if (!c) throw new CaptureError('errCapture');
        ctx = c;
        ctx.imageSmoothingQuality = 'high';
      }

      // 只取不含捲軸的寬度，並貼到實際捲動位置（最後一段會自然蓋掉重疊區）
      const srcW = Math.min(bitmap.width, Math.round(clientW * deviceScale));
      const k = outScale / deviceScale;
      const dy = Math.round(actualY * outScale);
      ctx.drawImage(bitmap, 0, 0, srcW, bitmap.height, 0, dy, Math.round(srcW * k), Math.ceil(bitmap.height * k));
      bitmap.close();
    }

    if (!canvas) throw new CaptureError('errCapture');
    // 先還原頁面狀態，保留進度提示顯示「正在產生圖片…」，避免長圖編碼期間畫面無反應
    await restorePage();
    await showProgress(chrome.i18n.getMessage('progressEncoding'), 1);

    void setBadge('…');
    const blob = await canvas.convertToBlob({ type: 'image/png' });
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
    });
    await closeProgress();
    return id;
  } catch (e) {
    await restore();
    throw e;
  }
}
