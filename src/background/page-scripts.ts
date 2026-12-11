// 這些函式會被序列化後注入目標頁面執行（chrome.scripting.executeScript），
// 因此必須是完全自包含的：不能引用此檔案中的任何外部「值」或函式。
// （型別宣告會在編譯時移除，可以自由使用。）

export interface PrepareResult {
  viewportW: number; // window.innerWidth（CSS px）
  viewportH: number; // window.innerHeight（CSS px）
  clientW: number; // documentElement.clientWidth，不含垂直捲軸
  totalH: number; // 實際要擷取的高度（CSS px，已套用上限）
  truncated: boolean;
  title: string;
  url: string;
  adsRemoved: number;
}

export interface ScrollResult {
  y: number; // 實際捲動位置（CSS px）
}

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
export async function pagePrepare(maxHeight: number): Promise<PrepareResult | null> {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const root = document.documentElement;
  const getTotal = () =>
    Math.max(
      root.scrollHeight,
      document.body ? document.body.scrollHeight : 0,
      root.offsetHeight,
    );
  const setProp = (el: HTMLElement, prop: string, val: string, pri: string) => {
    if (val) el.style.setProperty(prop, val, pri);
    else el.style.removeProperty(prop);
  };

  const w = window as unknown as { __fps?: FpsState };

  // 若上一次異常中斷，先還原
  if (w.__fps) {
    try {
      w.__fps.restore();
    } catch {
      /* ignore */
    }
  }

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
  w.__fps = state;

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
      if (el === document.body || el === root || el.id === '__fps_overlay') return;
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
    let n = 0;
    for (const el of state.findAds()) {
      state.ads.push({
        el,
        display: el.style.getPropertyValue('display'),
        pri: el.style.getPropertyPriority('display'),
      });
      state.adSet.add(el);
      el.style.setProperty('display', 'none', 'important');
      n++;
    }
    return n;
  };

  // 關閉平滑捲動，避免捲動動畫造成截圖位置不準
  root.style.setProperty('scroll-behavior', 'auto', 'important');

  const vh = window.innerHeight;

  // 先移除廣告（讓高度先收合），再由上往下捲動一遍觸發 lazy-load，之後再清一次晚載入的廣告
  let adsRemoved = collapseAds();
  window.scrollTo(0, 0);
  let y = 0;
  let guard = 0;
  while (y < Math.min(getTotal(), maxHeight) && guard++ < 200) {
    y += Math.max(200, Math.floor(vh * 0.8));
    window.scrollTo(0, y);
    await sleep(100);
    if (w.__fps !== state) return null;
  }
  adsRemoved += collapseAds();
  window.scrollTo(0, 0);
  await sleep(300);
  if (w.__fps !== state) return null;
  adsRemoved += collapseAds();

  // 記錄 sticky 元素的原始位置（此時捲動位置為 0），跳過 SVG / script 等非版面子樹
  if (document.body) {
    const skipTags = new Set(['SVG', 'SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE', 'BR', 'WBR']);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        const el = node as Element;
        if (el.id === '__fps_overlay' || skipTags.has(el.tagName)) return NodeFilter.FILTER_REJECT;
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
        if (node instanceof Element && node.id !== '__fps_overlay') {
          state.pendingAdNodes.add(node);
        }
      }
    }
  });
  state.adObserver.observe(root, { childList: true, subtree: true });

  const total = getTotal();
  return {
    viewportW: window.innerWidth,
    viewportH: vh,
    clientW: root.clientWidth,
    totalH: Math.min(total, maxHeight),
    truncated: total > maxHeight,
    title: document.title,
    url: location.href,
    adsRemoved,
  };
}

/**
 * 捲動到指定位置並隱藏會跟著畫面移動的元素，避免每一段重複出現。
 *
 * - fixed 元素：靠上者只保留在第一段、靠下者只保留在最後一段，其餘隱藏。
 *   每一段都重新掃描，所以捲動後才出現/變成 fixed 的元素也能處理。
 * - 實際上會隨內容捲動的元素（例如位於 transform 容器內）不隱藏。
 * - sticky 元素：目前位置與原始位置不同（正被黏住）時隱藏。
 * - 完成後隱藏進度提示，確保不會被拍進截圖。
 */
export async function pageScrollTo(
  y: number,
  index: number,
  count: number,
  progressText?: string,
  progressRatio?: number,
): Promise<ScrollResult> {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const w = window as unknown as { __fps?: FpsState };
  const st = w.__fps;
  const isFirst = index === 0;
  const isLast = index === count - 1;
  const body = document.body;

  // 若有傳入進度資訊，先更新進度提示（省去一次獨立的 executeScript IPC）
  const overlay = document.getElementById('__fps_overlay');
  if (overlay && progressText !== undefined) {
    const sr = overlay.shadowRoot;
    const label = sr?.getElementById('l');
    const fill = sr?.getElementById('f');
    if (label) label.textContent = progressText;
    if (fill && progressRatio !== undefined) {
      fill.style.width = `${Math.round(Math.max(0, Math.min(1, progressRatio)) * 100)}%`;
    }
  }

  // 上一段的隱藏先還原，才能正確量測
  if (st) {
    for (const s of st.hidden) {
      if (s.vis) s.el.style.setProperty('visibility', s.vis, s.pri);
      else s.el.style.removeProperty('visibility');
    }
    st.hidden = [];
  }

  const skipTags = new Set(['SVG', 'SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE', 'BR', 'WBR']);
  const walkElements = (cb: (el: HTMLElement) => void) => {
    if (!body) return;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        const el = node as Element;
        if (el.id === '__fps_overlay' || skipTags.has(el.tagName)) return NodeFilter.FILTER_REJECT;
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
  if (st && body && count > 1) {
    walkElements((el) => {
      if (getComputedStyle(el).position === 'fixed') {
        before.set(el, el.getBoundingClientRect().top);
      }
    });
  }

  window.scrollTo(0, y);
  await sleep(60);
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

  if (st && body && count > 1) {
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
  if (st) {
    for (const el of st.findAds(true)) {
      markHide(el);
    }
  }

  // 批次寫入隱藏樣式
  if (st && toHide.length > 0) {
    for (const el of toHide) {
      st.hidden.push({
        el,
        vis: el.style.getPropertyValue('visibility'),
        pri: el.style.getPropertyPriority('visibility'),
      });
      el.style.setProperty('visibility', 'hidden', 'important');
    }
  }

  // 截圖前先隱藏進度提示
  if (overlay) overlay.style.setProperty('visibility', 'hidden', 'important');

  // 背景分頁會暫停 requestAnimationFrame，不能阻止擷取中止與復原。
  await Promise.race([
    new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))).then(() => sleep(120)),
    sleep(300),
  ]);
  return { y: window.scrollY };
}

/** 還原頁面狀態（不含進度提示）。 */
export function pageRestore(): void {
  const w = window as unknown as { __fps?: FpsState };
  const st = w.__fps;
  if (!st) return;
  st.restore();
  delete w.__fps;
}

/** 在頁面右下角顯示/更新進度提示（動畫 + 進度條）。ratio 為 0~1。 */
export function pageProgress(text: string, ratio: number, nextStep: string): void {
  const ID = '__fps_overlay';
  let host = document.getElementById(ID);
  if (!host) {
    host = document.createElement('div');
    host.id = ID;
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

/** 移除進度提示。 */
export function pageCloseProgress(): void {
  document.getElementById('__fps_overlay')?.remove();
}
