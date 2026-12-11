// 在目標文件的隔離環境執行，捲動、暫存樣式和還原皆由此處管理。
// （型別宣告會在編譯時移除，可以自由使用。）

import type { PageRequest, PageReply, PageSample, PrepareResult, Progress } from './capture-protocol';

(() => {
const scope = globalThis as typeof globalThis & { __fpsCaptureInstalled?: boolean };
if (scope.__fpsCaptureInstalled) return;
scope.__fpsCaptureInstalled = true;

let overlay: HTMLElement | undefined;
let captureState: FpsState | undefined;
const viewportElement = () => document.scrollingElement ?? document.documentElement;
const pageHeight = () => viewportElement().scrollHeight;
const pageSample = (): PageSample => ({
  viewportW: window.innerWidth,
  viewportH: window.innerHeight,
  clientW: viewportElement().clientWidth,
  clientH: viewportElement().clientHeight,
  pageH: pageHeight(),
  pixelRatio: window.devicePixelRatio,
  x: window.scrollX,
  y: window.scrollY,
});

interface FpsState {
  x: number;
  y: number;
  sb: string;
  sbPri: string;
  /** 暫時以 visibility:hidden 隱藏的元素（每一段重新計算）。 */
  hidden: { el: HTMLElement; vis: string; pri: string }[];
  /** 以 display:none 收合的廣告（整個擷取期間維持隱藏）。 */
  ads: { el: HTMLElement; display: string; pri: string }[];
  adSet: WeakSet<Element>;
  /** sticky 元素在 scrollY=0 時的文件座標。 */
  sticky: Map<HTMLElement, number>;
  /** 監聽擷取期間新插入的節點，供增量廣告檢查使用。 */
  adObserver: MutationObserver | null;
  pendingAdNodes: Set<Element>;
  findAds: (incremental?: boolean) => HTMLElement[];
  restore: () => void;
}

/** 量測頁面、移除廣告、觸發 lazy-load、記錄 sticky 元素基準位置。 */
async function pagePrepare(maxHeight: number): Promise<PrepareResult | null> {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const root = document.documentElement;
  const setProp = (el: HTMLElement, prop: string, val: string, pri: string) => {
    if (val) el.style.setProperty(prop, val, pri);
    else el.style.removeProperty(prop);
  };

  const state: FpsState = {
    x: window.scrollX,
    y: window.scrollY,
    sb: root.style.getPropertyValue('scroll-behavior'),
    sbPri: root.style.getPropertyPriority('scroll-behavior'),
    hidden: [],
    ads: [],
    adSet: new WeakSet<Element>(),
    sticky: new Map<HTMLElement, number>(),
    adObserver: null,
    pendingAdNodes: new Set<Element>(),
    findAds: () => [],
    restore: () => {},
  };
  captureState = state;

  // ---- 廣告偵測 ----
  const AD_SELECTORS = [
    'ins.adsbygoogle',
    '.adsbygoogle',
    'iframe[src*="doubleclick.net"]',
    'iframe[src*="googlesyndication.com"]',
    'iframe[src*="googleadservices.com"]',
    'iframe[src*="adservice.google"]',
    'iframe[src*="taboola.com"]',
    'iframe[src*="outbrain.com"]',
    'iframe[src*="adnxs.com"]',
    'iframe[id^="google_ads_iframe"]',
    '[id^="google_ads"]',
    '[id^="div-gpt-ad"]',
    '[id^="taboola-"]',
    '[id^="outbrain"]',
    '[data-ad-slot]',
    '[data-ad-client]',
    '[data-google-query-id]',
    '[aria-label="Advertisement" i]',
    '[aria-label="Sponsored" i]',
    '[aria-label="廣告"]',
    '[aria-label="广告"]',
  ].join(',');
  // 以 - _ 空白 . : 分隔後完整比對，避免誤傷 header / loading / shadow 等字詞
  const AD_TOKENS = new Set([
    'ad',
    'ads',
    'adv',
    'advert',
    'adverts',
    'advertisement',
    'advertisements',
    'advertising',
    'adsbygoogle',
    'adslot',
    'adunit',
    'sponsored',
  ]);

  const STRONG_AD_CHILD = 'iframe,ins,[data-ad-slot],[data-ad-client],[data-google-query-id]';
  // 純靠 class/id token 命中時，排除常見語意內容與非版面標籤，降低誤殺
  const SAFE_HEURISTIC_TAGS = new Set([
    'MAIN',
    'ARTICLE',
    'NAV',
    'HEADER',
    'FOOTER',
    'FORM',
    'TABLE',
    'THEAD',
    'TBODY',
    'TR',
    'TD',
    'TH',
    'PRE',
    'CODE',
    'P',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'SVG',
    'SCRIPT',
    'STYLE',
    'LINK',
    'META',
    'NOSCRIPT',
    'TEMPLATE',
  ]);

  const hasAdToken = (el: Element): boolean => {
    const cls = typeof (el as HTMLElement).className === 'string'
      ? (el as HTMLElement).className
      : (el.getAttribute('class') ?? '');
    if (!el.id && !cls) return false;
    const tokens = `${el.id} ${cls}`.toLowerCase().split(/[\s\-_:.]+/);
    return tokens.some((t) => AD_TOKENS.has(t));
  };

  state.findAds = (incremental = false) => {
    const explicit = new Set<HTMLElement>();
    const heuristic = new Set<HTMLElement>();

    if (incremental) {
      if (state.pendingAdNodes.size === 0) return [];
      const nodes = Array.from(state.pendingAdNodes);
      state.pendingAdNodes.clear();
      for (const node of nodes) {
        if (!node.isConnected) continue;
        try {
          if (node instanceof HTMLElement && node.matches(AD_SELECTORS)) explicit.add(node);
          node.querySelectorAll<HTMLElement>(AD_SELECTORS).forEach((e) => explicit.add(e));
        } catch {
          /* selector 不支援時略過 */
        }
        if (node instanceof HTMLElement && hasAdToken(node)) heuristic.add(node);
        node.querySelectorAll<HTMLElement>('[id],[class]').forEach((el) => {
          if (hasAdToken(el)) heuristic.add(el);
        });
      }
    } else {
      state.pendingAdNodes.clear();
      try {
        document.querySelectorAll<HTMLElement>(AD_SELECTORS).forEach((e) => explicit.add(e));
      } catch {
        /* selector 不支援時略過 */
      }
      document.querySelectorAll<HTMLElement>('[id],[class]').forEach((el) => {
        if (hasAdToken(el)) heuristic.add(el);
      });
    }

    const vh = window.innerHeight;
    const out: HTMLElement[] = [];
    const check = (el: HTMLElement, isHeuristic: boolean) => {
      if (el === document.body || el === root || el === overlay) return;
      if (state.adSet.has(el)) return;
      // 已被隱藏的祖先涵蓋
      for (let p = el.parentElement; p; p = p.parentElement) {
        if (state.adSet.has(p)) return;
      }
      // 過大或含主要內容的容器，多半是命名巧合，不處理
      if (el.offsetHeight > vh * 1.5) return;
      if (el.querySelector('main,article')) return;
      // 純 token 比對的額外保護：避免誤殺文章或主內容區內的正常元素
      if (isHeuristic) {
        if (SAFE_HEURISTIC_TAGS.has(el.tagName)) return;
        if (el.closest('article,main') && !el.querySelector(STRONG_AD_CHILD)) return;
      }
      out.push(el);
    };

    for (const el of explicit) check(el, false);
    for (const el of heuristic) {
      if (!explicit.has(el)) check(el, true);
    }
    return out;
  };

  state.restore = () => {
    if (state.adObserver) {
      state.adObserver.disconnect();
      state.adObserver = null;
    }
    state.pendingAdNodes.clear();
    for (const s of state.hidden) setProp(s.el, 'visibility', s.vis, s.pri);
    state.hidden = [];
    for (const a of state.ads) setProp(a.el, 'display', a.display, a.pri);
    state.ads = [];
    window.scrollTo(state.x, state.y);
    setProp(root, 'scroll-behavior', state.sb, state.sbPri);
  };

  const collapseAds = () => {
    for (const el of state.findAds()) {
      state.ads.push({
        el,
        display: el.style.getPropertyValue('display'),
        pri: el.style.getPropertyPriority('display'),
      });
      state.adSet.add(el);
      el.style.setProperty('display', 'none', 'important');
    }
  };

  // 關閉平滑捲動，避免捲動動畫造成截圖位置不準
  root.style.setProperty('scroll-behavior', 'auto', 'important');

  const vh = window.innerHeight;

  // 先移除廣告（讓高度先收合），再由上往下捲動一遍觸發 lazy-load，之後再清一次晚載入的廣告
  collapseAds();
  window.scrollTo(0, 0);
  let y = 0;
  let guard = 0;
  while (y < Math.min(pageHeight(), maxHeight) && guard++ < 200) {
    y += Math.max(200, Math.floor(vh * 0.8));
    window.scrollTo(0, y);
    await sleep(100);
    if (captureState !== state) return null;
  }
  collapseAds();
  window.scrollTo(0, 0);
  await sleep(300);
  if (captureState !== state) return null;
  collapseAds();

  // 記錄 sticky 元素的原始位置（此時捲動位置為 0），跳過 SVG / script 等非版面子樹
  if (document.body) {
    const skipTags = new Set(['SVG', 'SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE', 'BR', 'WBR']);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        const el = node as Element;
        if (el === overlay || skipTags.has(el.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
      const el = cur as HTMLElement;
      if (getComputedStyle(el).position === 'sticky') {
        state.sticky.set(el, el.getBoundingClientRect().top + window.scrollY);
      }
    }
  }

  // 啟動 MutationObserver，後續每段只針對新插入的節點做增量廣告檢查
  state.adObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of Array.from(m.addedNodes)) {
        if (node instanceof Element && node !== overlay) {
          state.pendingAdNodes.add(node);
        }
      }
    }
  });
  state.adObserver.observe(root, { childList: true, subtree: true });

  return {
    ...pageSample(),
    title: document.title,
    url: location.href,
  };
}

/**
 * 捲動到指定位置並隱藏會跟著畫面移動的元素，避免每一段重複出現。
 *
 * - fixed 元素：靠上者只保留在第一段、靠下者只保留在最後一段，其餘隱藏。
 *   每一段都重新掃描，所以捲動後才出現/變成 fixed 的元素也能處理。
 * - 實際上會隨內容捲動的元素（例如位於 transform 容器內）不隱藏。
 * - sticky 元素：目前位置與原始位置不同（正被黏住）時隱藏。
 * - 逐段擷取期間持續隱藏進度提示，避免閃爍或被拍進截圖。
 */
async function pageScrollTo(
  y: number,
  index: number,
  count: number,
): Promise<PageSample | null> {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const st = captureState;
  if (!st) return null;
  const isFirst = index === 0;
  const isLast = index === count - 1;
  const body = document.body;

  if (isFirst) overlay?.style.setProperty('visibility', 'hidden', 'important');

  // 上一段的隱藏先還原，才能正確量測
  for (const s of st.hidden) {
    if (s.vis) s.el.style.setProperty('visibility', s.vis, s.pri);
    else s.el.style.removeProperty('visibility');
  }
  st.hidden = [];

  const skipTags = new Set(['SVG', 'SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE', 'BR', 'WBR']);
  const walkElements = (cb: (el: HTMLElement) => void) => {
    if (!body) return;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        const el = node as Element;
      if (el === overlay || skipTags.has(el.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
      cb(cur as HTMLElement);
    }
  };

  // 捲動前：記錄目前為 fixed 的元素在視窗中的位置（純讀取）
  const before = new Map<HTMLElement, number>();
  const prevY = window.scrollY;
  if (body && count > 1) {
    walkElements((el) => {
      if (getComputedStyle(el).position === 'fixed') {
        before.set(el, el.getBoundingClientRect().top);
      }
    });
  }

  window.scrollTo(0, y);
  await sleep(60);
  if (captureState !== st) return null;
  const delta = window.scrollY - prevY;

  // 讀寫分離：先收集所有要隱藏的元素，最後再批次寫入 style，避免 layout thrashing
  const toHide: HTMLElement[] = [];
  const toHideSet = new Set<HTMLElement>();
  const markHide = (el: HTMLElement) => {
    if (!toHideSet.has(el)) {
      toHideSet.add(el);
      toHide.push(el);
    }
  };

  if (body && count > 1) {
    const vh = window.innerHeight;
    walkElements((el) => {
      const cs = getComputedStyle(el);
      const pos = cs.position;

      if (pos === 'fixed') {
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return;

        // 捲動後在視窗中的位置跟著移動 -> 其實是跟著內容捲動，不是真的 fixed
        const prevTop = before.get(el);
        if (prevTop !== undefined && Math.abs(delta) > 1 && Math.abs(r.top - prevTop) > 1) return;

        const atTop = r.top <= 1;
        const atBottom = r.bottom >= vh - 1;
        const zoneTop = atTop ? true : atBottom ? false : (r.top + r.bottom) / 2 < vh / 2;
        const keep = zoneTop ? isFirst : isLast;
        if (!keep) markHide(el);
      } else if (pos === 'sticky') {
        const base = st.sticky.get(el);
        if (base === undefined) return;
        const docTop = el.getBoundingClientRect().top + window.scrollY;
        if (Math.abs(docTop - base) > 1) markHide(el);
      }
    });
  }

  // 晚載入的廣告（增量檢查，僅掃描新插入的節點，用 visibility 隱藏不改變版面高度）
  for (const el of st.findAds(true)) {
    markHide(el);
  }

  // 批次寫入隱藏樣式
  for (const el of toHide) {
    st.hidden.push({
      el,
      vis: el.style.getPropertyValue('visibility'),
      pri: el.style.getPropertyPriority('visibility'),
    });
    el.style.setProperty('visibility', 'hidden', 'important');
  }

  // 背景分頁會暫停 requestAnimationFrame，不能阻止擷取中止與復原。
  await Promise.race([
    new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))).then(() => sleep(120)),
    sleep(300),
  ]);
  return captureState === st ? pageSample() : null;
}

/** 還原頁面狀態（不含進度提示）。 */
function pageRestore(): void {
  const st = captureState;
  captureState = undefined;
  st?.restore();
}

/** 在頁面右下角顯示/更新進度提示（動畫 + 進度條）。ratio 為 0~1。 */
function pageProgress({ text, ratio, hint: nextStep }: Progress): void {
  let host = overlay;
  if (!host) {
    host = document.createElement('div');
    host.dataset.fpsOverlay = '';
    host.style.cssText =
      'all:initial;position:fixed;right:20px;bottom:20px;z-index:2147483647;pointer-events:none;';
    const shadow = host.attachShadow({ mode: 'open' });

    const card = document.createElement('div');
    card.style.cssText =
      'display:flex;flex-direction:column;gap:8px;width:max-content;max-width:min(340px,calc(100vw - 72px));' +
      'padding:12px 16px;border-radius:12px;' +
      'background:rgba(15,23,42,0.92);color:#fff;box-shadow:0 6px 24px rgba(0,0,0,0.35);' +
      'font:600 13px/1.4 system-ui,"Segoe UI","Microsoft JhengHei",sans-serif;';

    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:10px;';
    const spinner = document.createElement('div');
    spinner.style.cssText =
      'width:16px;height:16px;flex:none;border-radius:50%;' +
      'border:3px solid rgba(255,255,255,0.3);border-top-color:#fbbf24;';
    spinner.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], {
      duration: 800,
      iterations: Infinity,
    });
    const label = document.createElement('span');
    label.id = 'l';
    label.setAttribute('role', 'status');
    row.append(spinner, label);

    const hint = document.createElement('div');
    hint.id = 'h';
    hint.style.cssText = 'font-weight:400;color:#e2e8f0;';

    const track = document.createElement('div');
    track.style.cssText = 'height:6px;border-radius:3px;background:rgba(255,255,255,0.2);overflow:hidden;';
    const fill = document.createElement('div');
    fill.id = 'f';
    fill.style.cssText =
      'height:100%;width:0%;border-radius:3px;background:#f59e0b;transition:width 0.25s ease;';
    track.appendChild(fill);

    card.append(row, track, hint);
    shadow.appendChild(card);
    document.documentElement.appendChild(host);
    overlay = host;
  }

  const sr = host.shadowRoot;
  const label = sr?.getElementById('l');
  const fill = sr?.getElementById('f');
  const hint = sr?.getElementById('h');
  if (label && label.textContent !== text) label.textContent = text;
  if (fill) fill.style.width = `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
  if (hint && hint.textContent !== nextStep) hint.textContent = nextStep;
  host.style.setProperty('visibility', 'visible', 'important');
}

let closeActive: (() => void) | undefined;

chrome.runtime.onConnect.addListener((port) => {
  if (!port.name.startsWith('fps-capture:') || port.sender?.id !== chrome.runtime.id) return;
  closeActive?.();
  let closed = false;
  let timer: number;
  let inFlight = false;
  const onVisibility = () => { if (document.hidden) close(); };
  const close = () => {
    if (closed) return;
    closed = true;
    closeActive = undefined;
    window.clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', close);
    try {
      pageRestore();
    } finally {
      overlay?.remove();
      overlay = undefined;
      port.disconnect();
    }
  };
  const renew = (ms: number) => {
    window.clearTimeout(timer);
    timer = window.setTimeout(close, ms);
  };
  const run = async (request: PageRequest): Promise<PageReply> => {
    switch (request.command) {
      case 'prepare': {
        if (captureState) return { ok: false };
        pageProgress(request.input.progress);
        const output = await pagePrepare(request.input.maxHeight);
        return output ? { ok: true, output } : { ok: false };
      }
      case 'scroll': {
        const { y, index, count } = request.input;
        const output = await pageScrollTo(y, index, count);
        return output ? { ok: true, output } : { ok: false };
      }
      case 'sample':
        return { ok: true, output: pageSample() };
      case 'restore':
        pageRestore();
        pageProgress(request.input);
        return { ok: true, output: undefined };
    }
  };

  closeActive = close;
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    close();
  });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', close);
  if (document.hidden) return close();
  renew(15_000);
  port.onMessage.addListener(async (request: PageRequest) => {
    if (closed || inFlight) return;
    inFlight = true;
    // 預捲需要較長時間；其他步驟若不再收到指令，頁面也會自行復原。
    renew(request.command === 'prepare' ? 30_000 : 15_000);
    let reply: PageReply;
    try {
      reply = await run(request);
    } catch (error) {
      if (closed) return;
      console.error(error);
      reply = { ok: false };
    } finally {
      inFlight = false;
    }
    if (!closed) {
      renew(15_000);
      try {
        port.postMessage(reply);
      } catch {
        close();
      }
    }
  });
});
})();
