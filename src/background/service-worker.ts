import { saveShot } from '../lib/db';
import type { CaptureMode } from '../lib/db';
import { pageCloseProgress, pagePrepare, pageProgress, pageRestore, pageScrollTo } from './page-scripts';
import type { PrepareResult, ScrollResult } from './page-scripts';

const MAX_CSS_HEIGHT = 30000; // 頁面高度上限，避免無限捲動頁面失控
const MAX_CANVAS_DIM = 16384; // Chrome canvas 單邊上限
const MAX_CANVAS_AREA = 100_000_000; // 面積上限，同時控制記憶體用量
const MIN_CAPTURE_INTERVAL = 510; // captureVisibleTab 每秒最多 2 次，搭配重試機制縮短等待

const MENU_ID = 'fullpage-capture';
const VIEWPORT_MENU_ID = 'viewport-capture';
const RECENT_MENU_ID = 'recent-captures';

class CaptureError extends Error {
  constructor(public key: string) {
    super(key);
  }
}

interface CaptureJob {
  tabId: number;
  windowId: number;
  phase: 'capturing' | 'preparing' | 'encoding' | 'saving';
  stopped?: 'cancelled' | 'errTabChanged' | 'errTabClosed' | 'errPageChanged';
}

let current: CaptureJob | null = null;
const cancelledBadges = new Map<number, ReturnType<typeof setTimeout>>();

function stop(job: CaptureJob, reason: NonNullable<CaptureJob['stopped']>) {
  if (job.stopped || job.phase === 'saving') return;
  job.stopped = reason;
  if (job.phase === 'preparing') void injectRestore(job.tabId);
}

function checkStopped(job: CaptureJob) {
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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function startCapture(tab: chrome.tabs.Tab, mode: CaptureMode = 'full'): Promise<void> {
  if (tab.id === undefined) return;
  // 只允許在原分頁再次觸發來取消，不影響其他分頁的工作。
  if (current) {
    if (current.tabId === tab.id && current.windowId === tab.windowId) stop(current, 'cancelled');
    return;
  }
  const job: CaptureJob = { tabId: tab.id, windowId: tab.windowId, phase: 'capturing' };
  current = job;
  clearTimeout(cancelledBadges.get(job.tabId));
  cancelledBadges.delete(job.tabId);
  const setBadge = (text: string) => chrome.action.setBadgeText({ tabId: job.tabId, text }).catch(() => {});
  const setTitle = (title: string) => chrome.action.setTitle({ tabId: job.tabId, title }).catch(() => {});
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

async function openPreview(job: CaptureJob, query: string) {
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

function injectRestore(tabId: number) {
  return chrome.scripting.executeScript({ target: { tabId }, func: pageRestore }).catch(() => {});
}

async function ensureSameTab(job: CaptureJob): Promise<void> {
  checkStopped(job);
  let t: chrome.tabs.Tab;
  try {
    t = await chrome.tabs.get(job.tabId);
  } catch {
    throw new CaptureError('errTabClosed');
  }
  checkStopped(job);
  if (!t.active || t.windowId !== job.windowId) throw new CaptureError('errTabChanged');
}

let lastCaptureAt = 0;
async function captureFrame(job: CaptureJob): Promise<Blob> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const wait = lastCaptureAt + MIN_CAPTURE_INTERVAL - Date.now();
    if (wait > 0) await sleep(wait);
    await ensureSameTab(job);
    try {
      lastCaptureAt = Date.now();
      const dataUrl = await chrome.tabs.captureVisibleTab(job.windowId, { format: 'png' });
      await ensureSameTab(job);
      return await (await fetch(dataUrl)).blob();
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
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

async function captureViewport(tab: chrome.tabs.Tab, job: CaptureJob): Promise<string> {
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

async function capture(job: CaptureJob): Promise<string> {
  const { tabId } = job;
  const setBadge = (text: string) => chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  const hint = chrome.i18n.getMessage('progressHint');
  const showProgress = (text: string, ratio: number, nextStep = hint) =>
    chrome.scripting
      .executeScript({ target: { tabId }, func: pageProgress, args: [text, ratio, nextStep] })
      .catch(() => {});

  const closeProgress = async () => {
    await chrome.scripting
      .executeScript({ target: { tabId }, func: pageCloseProgress })
      .catch(() => {});
  };
  try {
    let info: PrepareResult;
    await ensureSameTab(job);
    await showProgress(chrome.i18n.getMessage('progressPreparing'), 0);
    checkStopped(job);
    try {
      job.phase = 'preparing';
      const [res] = await chrome.scripting.executeScript({
        target: { tabId }, func: pagePrepare, args: [MAX_CSS_HEIGHT],
      });
      checkStopped(job);
      if (!res?.result) throw new CaptureError('errCapture');
      info = res.result;
    } catch (e) {
      checkStopped(job);
      if (e instanceof CaptureError) throw e;
      throw new CaptureError('errRestricted');
    }
    job.phase = 'capturing';
    const { viewportW, viewportH, clientW, totalH, truncated } = info;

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
      await ensureSameTab(job);
      void setBadge(`${i + 1}/${unique.length}`);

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
      checkStopped(job);
      const scroll = res?.result as ScrollResult | undefined;
      if (!scroll) throw new CaptureError('errCapture');

      const bitmap = await createImageBitmap(await captureFrame(job));
      try {
        checkStopped(job);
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
        const dy = Math.round(scroll.y * outScale);
        ctx.drawImage(bitmap, 0, 0, srcW, bitmap.height, 0, dy, Math.round(srcW * k), Math.ceil(bitmap.height * k));
      } finally {
        bitmap.close();
      }
      await showProgress(progressText, (i + 1) / unique.length);
    }

    if (!canvas) throw new CaptureError('errCapture');
    // 先還原頁面狀態，保留進度提示顯示「正在產生圖片…」，避免長圖編碼期間畫面無反應
    checkStopped(job);
    job.phase = 'encoding';
    await injectRestore(tabId);
    await showProgress(chrome.i18n.getMessage('progressEncoding'), 1, chrome.i18n.getMessage('progressEncodingHint'));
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
    await closeProgress();
    await injectRestore(tabId);
  }
}
