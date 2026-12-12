import './preview.css';
import { deleteShots, getShot, listShots } from '../lib/db';
import type { ShotRecord } from '../lib/db';
import { buildPdf } from '../lib/pdf';

const t = (key: string, subs?: string | string[]) => chrome.i18n.getMessage(key, subs) || key;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const img = $<HTMLImageElement>('shot');
const statusEl = $<HTMLParagraphElement>('status');
const stage = $<HTMLElement>('stage');
const toastEl = $<HTMLDivElement>('toast');
const zoomLabel = $<HTMLSpanElement>('zoom-label');
const quality = $<HTMLInputElement>('quality');
const qualityOut = $<HTMLOutputElement>('quality-out');
const metaDim = $<HTMLSpanElement>('meta-dim');
const badgeScaled = $<HTMLSpanElement>('badge-scaled');
const badgeTruncated = $<HTMLSpanElement>('badge-truncated');
const saveBtn = $<HTMLButtonElement>('btn-save');
const saveMenu = $<HTMLDivElement>('save-menu');
const fullscreenBtn = $<HTMLButtonElement>('btn-fullscreen');
const buttons = {
  copy: $<HTMLButtonElement>('btn-copy'),
  save: saveBtn,
  png: $<HTMLButtonElement>('btn-png'),
  jpeg: $<HTMLButtonElement>('btn-jpeg'),
  webp: $<HTMLButtonElement>('btn-webp'),
  pdf: $<HTMLButtonElement>('btn-pdf'),
  zoomIn: $<HTMLButtonElement>('zoom-in'),
  zoomOut: $<HTMLButtonElement>('zoom-out'),
  zoomFit: $<HTMLButtonElement>('zoom-fit'),
  zoomAll: $<HTMLButtonElement>('zoom-all'),
};

// ---- i18n ----
document.documentElement.lang = chrome.i18n.getUILanguage();
document.title = t('pvTitle');
document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
  el.textContent = t(el.dataset.i18n!);
});
document.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach((el) => {
  const label = t(el.dataset.i18nTitle!);
  el.title = label;
  el.setAttribute('aria-label', label);
});

// ---- 狀態 ----
let shot: ShotRecord | null = null;
let objectUrl = '';
let zoom = 1; // 以「截圖像素」為基準的顯示倍率
type FitMode = 'all' | 'width' | null;
let fitMode: FitMode = 'all'; // 預設顯示整張截圖
const MIN_ZOOM = 0.005;
let toastTimer = 0;

function showToast(msg: string, isError = false, ms = 2500) {
  toastEl.textContent = msg;
  toastEl.classList.toggle('error', isError);
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  if (ms > 0) toastTimer = window.setTimeout(() => (toastEl.hidden = true), ms);
}

function showError(key: string) {
  statusEl.textContent = t(key);
  statusEl.classList.add('error');
  statusEl.hidden = false;
}

$<HTMLButtonElement>('btn-close').onclick = async () => {
  try {
    const tab = await chrome.tabs.getCurrent();
    if (tab?.id !== undefined) {
      await chrome.tabs.remove(tab.id);
      return;
    }
  } catch (e) {
    console.error(e);
  }
  showToast(t('toastClosePreviewFailed'), true);
};

// ---- 儲存選單 ----
let menuOpen = false;

function setMenuOpen(open: boolean) {
  if (menuOpen === open) return;
  menuOpen = open;
  saveMenu.hidden = !open;
  saveBtn.setAttribute('aria-expanded', String(open));
}

function closeMenu() {
  setMenuOpen(false);
}

saveBtn.onclick = (e) => {
  e.stopPropagation();
  setMenuOpen(!menuOpen);
};
saveMenu.addEventListener('click', (e) => {
  if ((e.target as HTMLElement).closest('button')) closeMenu();
});
document.addEventListener('click', (e) => {
  if (menuOpen && !(e.target as HTMLElement).closest('.menu-wrap')) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && menuOpen) {
    closeMenu();
    saveBtn.focus();
    return;
  }
  if (!shot || buttons.copy.disabled) return;

  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 'c' && !window.getSelection()?.toString()) {
      e.preventDefault();
      buttons.copy.click();
    } else if (k === 's') {
      e.preventDefault();
      buttons.png.click();
    }
    return;
  }

  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

  if (e.key === '+' || e.key === '=') {
    e.preventDefault();
    setZoom(zoom * 1.25);
  } else if (e.key === '-' || e.key === '_') {
    e.preventDefault();
    setZoom(zoom / 1.25);
  } else if (e.key === '0') {
    e.preventDefault();
    buttons.zoomAll.click();
  }
});

// ---- 縮放 ----
function fitZoom(mode: 'all' | 'width'): number {
  if (!shot) return 1;
  const cs = getComputedStyle(stage);
  const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
  const availW = stage.clientWidth - padX;
  let z = availW / shot.width;
  if (mode === 'all') {
    // 預留少量空間，避免因捲軸或邊框而出現捲動
    const availH = stage.clientHeight - padY - 4;
    z = Math.min(z, availH / shot.height);
  }
  return Math.min(1, Math.max(MIN_ZOOM, z));
}

function updateActive() {
  buttons.zoomFit.classList.toggle('active', fitMode === 'width');
  buttons.zoomAll.classList.toggle('active', fitMode === 'all');
}

function applyZoom() {
  if (!shot) return;
  if (fitMode) zoom = fitZoom(fitMode);
  img.style.width = `${Math.max(1, Math.round(shot.width * zoom))}px`;
  img.style.height = 'auto';
  zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
  updateActive();
  requestAnimationFrame(updatePannable);
}

function setZoom(z: number) {
  fitMode = null;
  zoom = Math.min(4, Math.max(MIN_ZOOM, z));
  applyZoom();
}

/** 以游標位置為錨點縮放（用於 Ctrl/⌘ + 滾輪）。 */
function zoomAt(clientX: number, clientY: number, factor: number) {
  if (!shot) return;
  const old = zoom;
  const next = Math.min(4, Math.max(MIN_ZOOM, old * factor));
  if (next === old) return;
  const rect = stage.getBoundingClientRect();
  const offsetX = clientX - rect.left;
  const offsetY = clientY - rect.top;
  const contentX = offsetX + stage.scrollLeft;
  const contentY = offsetY + stage.scrollTop;
  const ratio = next / old;
  fitMode = null;
  zoom = next;
  applyZoom();
  stage.scrollLeft = contentX * ratio - offsetX;
  stage.scrollTop = contentY * ratio - offsetY;
}

buttons.zoomIn.onclick = () => setZoom(zoom * 1.25);
buttons.zoomOut.onclick = () => setZoom(zoom / 1.25);
buttons.zoomFit.onclick = () => {
  fitMode = 'width';
  applyZoom();
};
buttons.zoomAll.onclick = () => {
  fitMode = 'all';
  stage.scrollTo(0, 0);
  applyZoom();
};

// ---- 全螢幕 ----
const iconEnter = fullscreenBtn.querySelector<SVGElement>('.icon-enter')!;
const iconExit = fullscreenBtn.querySelector<SVGElement>('.icon-exit')!;

function isFullscreen(): boolean {
  return document.fullscreenElement !== null;
}

function updateFullscreenButton() {
  const active = isFullscreen();
  fullscreenBtn.classList.toggle('active', active);
  iconEnter.toggleAttribute('hidden', active);
  iconExit.toggleAttribute('hidden', !active);
  const label = t(active ? 'fullscreenExit' : 'fullscreenEnter');
  fullscreenBtn.title = label;
  fullscreenBtn.setAttribute('aria-label', label);
}

fullscreenBtn.onclick = async () => {
  try {
    if (isFullscreen()) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch (e) {
    console.error(e);
    showToast(t('toastFullscreenFailed'), true);
  }
};

document.addEventListener('fullscreenchange', () => {
  updateFullscreenButton();
  requestAnimationFrame(() => fitMode && applyZoom());
});

updateFullscreenButton();

// Ctrl/⌘ + 滾輪縮放；純滾輪維持捲動
stage.addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    zoomAt(e.clientX, e.clientY, Math.exp(-delta * 0.002));
  },
  { passive: false },
);

// 放大超出視窗時，按住滑鼠左鍵可上下左右拖曳平移
img.draggable = false;

function updatePannable() {
  const pannable =
    stage.scrollWidth > stage.clientWidth || stage.scrollHeight > stage.clientHeight;
  stage.classList.toggle('pannable', pannable);
  if (!pannable) stage.classList.remove('dragging');
  return pannable;
}

let drag: { id: number; x: number; y: number; left: number; top: number } | null = null;

stage.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !stage.classList.contains('pannable')) return;
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: stage.scrollLeft, top: stage.scrollTop };
  stage.setPointerCapture(e.pointerId);
  stage.classList.add('dragging');
  e.preventDefault();
});

stage.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  stage.scrollLeft = drag.left - (e.clientX - drag.x);
  stage.scrollTop = drag.top - (e.clientY - drag.y);
});

function endDrag(e: PointerEvent) {
  if (!drag || e.pointerId !== drag.id) return;
  drag = null;
  stage.classList.remove('dragging');
  if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
}

stage.addEventListener('pointerup', endDrag);
stage.addEventListener('pointercancel', endDrag);

// 雙擊畫布在「顯示全部」與「符合寬度」之間切換
stage.addEventListener('dblclick', () => {
  if (!shot) return;
  if (fitMode === 'all') {
    fitMode = 'width';
    applyZoom();
  } else {
    fitMode = 'all';
    stage.scrollTo(0, 0);
    applyZoom();
  }
});

window.addEventListener('resize', () => {
  if (fitMode) applyZoom();
  updatePannable();
});

// ---- 檔名 ----
function fileBase(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const title = (shot?.title ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 60);
  return `${title || 'screenshot'}_${stamp}`;
}

// ---- 輸出 ----
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  showToast(t('toastSaved'));
}

async function decode(): Promise<ImageBitmap> {
  return createImageBitmap(shot!.blob);
}

/** 轉成 JPEG（透明區域以白色墊底）。 */
async function toJpeg(q: number): Promise<Blob> {
  const bmp = await decode();
  const canvas = document.createElement('canvas');
  try {
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', q));
    if (!blob) throw new Error('jpeg encode failed');
    return blob;
  } finally {
    bmp.close();
    canvas.width = canvas.height = 0;
  }
}

/** 轉成 WebP（保留透明區域）。 */
async function toWebp(q: number): Promise<Blob> {
  const bmp = await decode();
  const canvas = document.createElement('canvas');
  try {
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bmp, 0, 0);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/webp', q));
    if (!blob || blob.type !== 'image/webp') throw new Error('webp encode failed');
    return blob;
  } finally {
    bmp.close();
    canvas.width = canvas.height = 0;
  }
}

async function run(label: HTMLButtonElement, fn: () => Promise<void>) {
  closeMenu();
  const all = Object.values(buttons);
  all.forEach((b) => (b.disabled = true));
  showToast(t('toastWorking'), false, 0);
  try {
    await fn();
  } catch (e) {
    console.error(e);
    showToast(t('toastFailed'), true);
  } finally {
    all.forEach((b) => (b.disabled = false));
    label.blur();
  }
}

buttons.copy.onclick = () =>
  run(buttons.copy, async () => {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': shot!.blob })]);
      showToast(t('toastCopied'));
    } catch (e) {
      console.error(e);
      showToast(t('toastCopyFailed'), true, 4000);
    }
  });

buttons.png.onclick = () =>
  run(buttons.png, async () => download(shot!.blob, `${fileBase()}.png`));

buttons.jpeg.onclick = () =>
  run(buttons.jpeg, async () => {
    const blob = await toJpeg(Number(quality.value) / 100);
    download(blob, `${fileBase()}.jpg`);
  });

buttons.webp.onclick = () =>
  run(buttons.webp, async () => {
    const blob = await toWebp(Number(quality.value) / 100);
    download(blob, `${fileBase()}.webp`);
  });

buttons.pdf.onclick = () =>
  run(buttons.pdf, async () => {
    // PDF 內嵌 JPEG，套用工具列的品質設定
    const jpeg = await toJpeg(Number(quality.value) / 100);
    const bytes = new Uint8Array(await jpeg.arrayBuffer());
    download(buildPdf(bytes, shot!.width, shot!.height), `${fileBase()}.pdf`);
  });

quality.oninput = () => (qualityOut.textContent = quality.value);

// ---- 最近截圖 ----
async function initHistory() {
  const list = $<HTMLUListElement>('history-list');
  const message = $<HTMLParagraphElement>('history-status');
  const clear = $<HTMLButtonElement>('history-clear');
  const heading = $<HTMLHeadingElement>('history-title');
  const date = new Intl.DateTimeFormat(document.documentElement.lang, {
    dateStyle: 'medium', timeStyle: 'short',
  });

  document.title = t('recentTitle');
  document.body.classList.add('history-view');
  $('history').hidden = false;
  statusEl.hidden = true;

  async function refresh() {
    const shots = await listShots();
    list.replaceChildren();
    clear.hidden = shots.length === 0;
    clear.disabled = false;
    message.textContent = shots.length ? '' : t('recentEmpty');
    for (const item of shots) {
      const row = document.createElement('li');
      const link = document.createElement('a');
      const details = document.createElement('small');
      const remove = document.createElement('button');
      const name = item.title || t('recentUntitled');
      link.href = `?id=${encodeURIComponent(item.id)}`;
      link.textContent = name;
      const mode = t(item.mode === 'viewport' ? 'menuViewport' : 'menuCapture');
      details.textContent = `${mode} · ${date.format(item.createdAt)} · ${item.width} × ${item.height} px`;
      link.append(details);
      remove.textContent = t('recentDelete');
      remove.setAttribute('aria-label', t('recentDeleteNamed', name));
      remove.onclick = () => void removeShots(item.id);
      row.append(link, remove);
      list.append(row);
    }
  }

  async function removeShots(id?: string) {
    const controls = [clear, ...list.querySelectorAll('button')];
    controls.forEach((button) => (button.disabled = true));
    try {
      await deleteShots(id);
      await refresh();
      heading.focus();
    } catch (e) {
      console.error(e);
      message.textContent = t('recentFailed');
      controls.forEach((button) => (button.disabled = false));
    }
  }

  clear.onclick = () => {
    if (window.confirm(t('recentConfirmClear'))) void removeShots();
  };
  message.textContent = t('pvLoading');
  try {
    await refresh();
  } catch (e) {
    console.error(e);
    message.textContent = t('recentFailed');
  }
}

async function showCaptureError(key: string, viewport: boolean) {
  showError(key);
  if (!['errTabChanged', 'errPageChanged', 'errCapture', 'errCaptureUnstable'].includes(key)) return;
  const previewTab = await chrome.tabs.getCurrent().catch(() => undefined);
  const sourceId = previewTab?.openerTabId;
  if (sourceId === undefined) return;

  const hint = $('retry-hint');
  const back = $<HTMLButtonElement>('back-to-source');
  hint.textContent = t(viewport ? 'retryViewportHint' : 'retryFullHint');
  hint.hidden = false;
  back.hidden = false;
  back.onclick = async () => {
    back.disabled = true;
    try {
      const source = await chrome.tabs.update(sourceId, { active: true });
      if (!source) throw new Error('Source tab unavailable');
      await chrome.windows.update(source.windowId, { focused: true });
    } catch (e) {
      console.error(e);
      showError('errSourceUnavailable');
      hint.hidden = true;
      back.hidden = true;
    } finally {
      back.disabled = false;
    }
  };
}

// ---- 載入 ----
async function init() {
  const params = new URLSearchParams(location.search);
  if (params.has('recent')) return initHistory();
  const err = params.get('error');
  if (err) return showCaptureError(err, params.get('mode') === 'viewport');

  const id = params.get('id');
  if (!id) return showError('errNotFound');

  try {
    shot = (await getShot(id)) ?? null;
  } catch (e) {
    console.error(e);
  }
  if (!shot) return showError('errNotFound');

  document.title = `${shot.title || t('pvTitle')} - ${t('pvTitle')}`;
  objectUrl = URL.createObjectURL(shot.blob);
  img.src = objectUrl;
  try {
    await img.decode();
  } catch {
    /* 仍嘗試顯示 */
  }

  statusEl.hidden = true;
  img.hidden = false;

  metaDim.textContent = `${shot.width} × ${shot.height} px`;
  metaDim.hidden = false;
  badgeScaled.hidden = !shot.scaled;
  badgeTruncated.hidden = !shot.truncated;
  $('notice-truncated').hidden = !shot.truncated;
  const scaledNotice = $('notice-scaled');
  scaledNotice.hidden = !shot.scaled;
  if (shot.scaled && !shot.truncated) scaledNotice.textContent = t('noticeScaledOnly');
  $('capture-notices').hidden = !shot.truncated && !shot.scaled;

  Object.values(buttons).forEach((b) => (b.disabled = false));
  fitMode = 'all';
  applyZoom();
  // 顯示圖片後捲軸可能消失，再算一次
  requestAnimationFrame(() => fitMode && applyZoom());
}

window.addEventListener('pagehide', () => objectUrl && URL.revokeObjectURL(objectUrl));
void init();
