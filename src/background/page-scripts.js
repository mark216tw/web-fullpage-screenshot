// 在目標文件的隔離環境執行，捲動、暫存樣式和還原皆由此處管理。

(() => {
const scope = globalThis;
if (scope.__fpsCaptureInstalled) return;
scope.__fpsCaptureInstalled = true;

let overlay;
let captureState;
const viewportElement = () => document.scrollingElement ?? document.documentElement;
const pageHeight = () => viewportElement().scrollHeight;

// ---- 內層捲動容器 ----
// 許多網站的文件本身不捲動，而是由頁面內的容器捲動；此時改為捲動該容器。
const composedParent = (node) => node.assignedSlot ?? node.parentNode ?? node.host ?? null;
const isInside = (node, ancestor) => {
  for (let p = node; p; p = composedParent(p)) if (p === ancestor) return true;
  return false;
};
const shadowRootOf = (el) => {
  try {
    return chrome.dom?.openOrClosedShadowRoot(el) ?? null;
  } catch {
    return el.shadowRoot;
  }
};

/** 容器內容區（不含邊框與捲軸）在視窗中的可見範圍。 */
const visibleBox = (el) => {
  const r = el.getBoundingClientRect();
  const root = viewportElement();
  const left = r.left + el.clientLeft;
  const top = r.top + el.clientTop;
  return {
    left: Math.max(0, left),
    top: Math.max(0, top),
    right: Math.min(root.clientWidth, left + el.clientWidth),
    bottom: Math.min(root.clientHeight, top + el.clientHeight),
  };
};

/** 找出佔據畫面主要區域的捲動容器；文件本身可明顯捲動時回傳 null。 */
function findScroller() {
  const root = viewportElement();
  const vw = root.clientWidth;
  const vh = root.clientHeight;
  const rootMax = root.scrollHeight - vh;
  if (rootMax > vh / 2) return null;
  let best = null;
  let bestArea = 0;
  const visit = (scopeNode) => {
    for (const el of scopeNode.querySelectorAll('*')) {
      const shadow = shadowRootOf(el);
      if (shadow && el !== overlay) visit(shadow);
      if (el === root || el === document.documentElement || el.tagName === 'TEXTAREA') continue;
      if (el.clientHeight < vh * 0.4 || el.clientWidth < vw * 0.4) continue;
      if (el.scrollHeight - el.clientHeight <= Math.max(8, rootMax)) continue;
      const cs = getComputedStyle(el);
      if (!/^(auto|scroll|overlay)$/.test(cs.overflowY) || cs.visibility === 'hidden') continue;
      const box = visibleBox(el);
      const w = box.right - box.left;
      const h = box.bottom - box.top;
      if (w < vw * 0.4 || h < vh * 0.4 || w * h <= bestArea) continue;
      // body 的 overflow 可能已套用到視窗，實際試捲才能確定是否為捲動容器。
      const before = el.scrollTop;
      const behavior = el.style.getPropertyValue('scroll-behavior');
      const priority = el.style.getPropertyPriority('scroll-behavior');
      el.style.setProperty('scroll-behavior', 'auto', 'important');
      el.scrollTop = before + 4;
      let moved = el.scrollTop !== before;
      if (!moved) {
        el.scrollTop = before - 4;
        moved = el.scrollTop !== before;
      }
      el.scrollTop = before;
      if (behavior) el.style.setProperty('scroll-behavior', behavior, priority);
      else el.style.removeProperty('scroll-behavior');
      if (!moved) continue;
      best = el;
      bestArea = w * h;
    }
  };
  visit(document);
  return best;
}

/** 目前捲動位置；有內層容器時為視窗與容器捲動量的總和。 */
const scrollPosition = () => {
  const inner = captureState?.inner;
  return window.scrollY + (inner ? inner.el.scrollTop - inner.min : 0);
};

/** 先捲完內層容器，再捲動文件剩餘的部分。 */
const scrollToPosition = (y) => {
  const inner = captureState?.inner;
  if (!inner) return window.scrollTo(0, y);
  inner.el.scrollTop = y >= inner.max ? inner.min + inner.max + 1 : inner.min + y;
  window.scrollTo(0, Math.max(0, y - inner.max));
};

/** 重新量測容器的捲動範圍（column-reverse 的 scrollTop 為負值），並回到頂端。 */
const measureInner = (inner) => {
  inner.el.scrollTop = -1e7;
  inner.min = inner.el.scrollTop;
  inner.el.scrollTop = 1e7;
  inner.max = inner.el.scrollTop - inner.min;
  inner.el.scrollTop = inner.min;
};

const captureClip = () => {
  const inner = captureState?.inner;
  if (!inner) return null;
  const root = viewportElement();
  const box = visibleBox(inner.el);
  // 窄邊（容器邊距或捲軸）併入容器，避免切開同寬的頁尾。
  if (box.left < 48) box.left = 0;
  if (root.clientWidth - box.right < 48) box.right = root.clientWidth;
  // 容器捲到底後，下方的固定區塊才接在內容後面。
  if (inner.el.scrollTop - inner.min >= inner.max - 0.5) box.bottom = root.clientHeight;
  return box;
};

const innerOverflow = () => {
  const el = captureState?.inner?.el;
  return el ? el.scrollHeight - el.clientHeight : 0;
};

const pageSample = () => ({
  viewportW: window.innerWidth,
  viewportH: window.innerHeight,
  clientW: viewportElement().clientWidth,
  clientH: viewportElement().clientHeight,
  pageH: pageHeight() + innerOverflow(),
  pixelRatio: window.devicePixelRatio,
  x: window.scrollX,
  y: scrollPosition(),
  clip: captureClip(),
});

/** 換算 sticky 元素內容座標用的捲動量；容器外的元素只受視窗捲動影響。 */
const stickyOffset = (el) => {
  const inner = captureState?.inner;
  return inner && !isInside(el, inner.el) ? window.scrollY : scrollPosition();
};

/** 量測頁面、移除廣告、觸發 lazy-load、記錄 sticky 元素基準位置。 */
async function pagePrepare(maxHeight) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const root = document.documentElement;
  const setProp = (el, prop, val, pri) => {
    if (val) el.style.setProperty(prop, val, pri);
    else el.style.removeProperty(prop);
  };

  const state = {
    x: window.scrollX,
    y: window.scrollY,
    sb: root.style.getPropertyValue('scroll-behavior'),
    sbPri: root.style.getPropertyPriority('scroll-behavior'),
    /** 暫時以 visibility:hidden 隱藏的元素（每一段重新計算）。 */
    hidden: [],
    /** 以 display:none 收合的廣告（整個擷取期間維持隱藏）。 */
    ads: [],
    adSet: new WeakSet(),
    /** sticky 元素在 scrollY=0 時的文件座標。 */
    sticky: new Map(),
    /** 內層捲動容器與其原始狀態；使用文件捲動時為 null。 */
    inner: null,
    /** 監聽擷取期間新插入的節點，供增量廣告檢查使用。 */
    adObserver: null,
    pendingAdNodes: new Set(),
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

  const hasAdToken = (el) => {
    const cls = typeof el.className === 'string'
      ? el.className
      : (el.getAttribute('class') ?? '');
    if (!el.id && !cls) return false;
    const tokens = `${el.id} ${cls}`.toLowerCase().split(/[\s\-_:.]+/);
    return tokens.some((t) => AD_TOKENS.has(t));
  };

  state.findAds = (incremental = false) => {
    const explicit = new Set();
    const heuristic = new Set();

    if (incremental) {
      if (state.pendingAdNodes.size === 0) return [];
      const nodes = Array.from(state.pendingAdNodes);
      state.pendingAdNodes.clear();
      for (const node of nodes) {
        if (!node.isConnected) continue;
        try {
          if (node instanceof HTMLElement && node.matches(AD_SELECTORS)) explicit.add(node);
          node.querySelectorAll(AD_SELECTORS).forEach((e) => explicit.add(e));
        } catch {
          /* selector 不支援時略過 */
        }
        if (node instanceof HTMLElement && hasAdToken(node)) heuristic.add(node);
        node.querySelectorAll('[id],[class]').forEach((el) => {
          if (hasAdToken(el)) heuristic.add(el);
        });
      }
    } else {
      state.pendingAdNodes.clear();
      try {
        document.querySelectorAll(AD_SELECTORS).forEach((e) => explicit.add(e));
      } catch {
        /* selector 不支援時略過 */
      }
      document.querySelectorAll('[id],[class]').forEach((el) => {
        if (hasAdToken(el)) heuristic.add(el);
      });
    }

    const vh = window.innerHeight;
    const out = [];
    const check = (el, isHeuristic) => {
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
    const { inner } = state;
    if (inner) {
      for (const s of inner.styles.slice(1)) setProp(inner.el, s.prop, s.val, s.pri);
      inner.el.scrollTop = inner.top;
      const [behavior] = inner.styles;
      setProp(inner.el, behavior.prop, behavior.val, behavior.pri);
    }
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

  const useInner = () => {
    const el = findScroller();
    if (!el) return;
    const props = [['scroll-behavior', 'auto'], ['scroll-snap-type', 'none'], ['scrollbar-width', 'none']];
    const ancestors = new Set();
    for (let p = el; p; p = composedParent(p)) ancestors.add(p);
    state.inner = {
      el,
      ancestors,
      top: el.scrollTop,
      min: 0,
      max: 0,
      styles: props.map(([prop]) => ({
        prop, val: el.style.getPropertyValue(prop), pri: el.style.getPropertyPriority(prop),
      })),
    };
    for (const [prop, val] of props) el.style.setProperty(prop, val, 'important');
    measureInner(state.inner);
  };
  /** 由上往下捲動一遍觸發 lazy-load；工作已中止時回傳 false。 */
  const preScroll = async () => {
    const { inner } = state;
    const height = () => inner ? inner.el.scrollHeight : pageHeight();
    const step = Math.max(200, Math.floor((inner ? inner.el.clientHeight : vh) * 0.8));
    let y = 0;
    let guard = 0;
    while (y < Math.min(height(), maxHeight) && guard++ < 200) {
      y += step;
      if (inner) inner.el.scrollTop = inner.min + y;
      else window.scrollTo(0, y);
      await sleep(100);
      if (captureState !== state) return false;
    }
    return true;
  };

  // 先移除廣告（讓高度先收合），再由上往下捲動一遍觸發 lazy-load，之後再清一次晚載入的廣告
  collapseAds();
  window.scrollTo(0, 0);
  useInner();
  if (!await preScroll()) return null;
  if (!state.inner) {
    // 內容可能在準備期間才載入，再檢查一次。
    useInner();
    if (state.inner && !await preScroll()) return null;
  }
  collapseAds();
  scrollToPosition(0);
  await sleep(300);
  if (captureState !== state) return null;
  collapseAds();

  // 等待高度穩定（例如捲到頂端才載入的內容），最多約 1.5 秒
  let lastHeight = pageHeight() + innerOverflow();
  for (let i = 0; i < 10; i++) {
    await sleep(150);
    if (captureState !== state) return null;
    const height = pageHeight() + innerOverflow();
    if (height === lastHeight) break;
    lastHeight = height;
  }
  if (state.inner) measureInner(state.inner);
  scrollToPosition(0);

  // 記錄 sticky 元素的原始位置（此時捲動位置為 0），跳過 SVG / script 等非版面子樹
  if (document.body) {
    const skipTags = new Set(['SVG', 'SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE', 'BR', 'WBR']);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        const el = node;
        if (el === overlay || skipTags.has(el.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
      const el = cur;
      if (getComputedStyle(el).position === 'sticky') {
        state.sticky.set(el, el.getBoundingClientRect().top + stickyOffset(el));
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
    // 容器的可捲動量可能帶小數，拼接總高以實際量測值為準。
    rootH: pageHeight(),
    totalH: pageHeight() + (state.inner?.max ?? 0),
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
 * - sticky 元素：目前位置與原始位置不同（正被黏住）時隱藏；黏在底部者只保留在最後一段。
 * - 使用內層容器時，疊在容器上方的 absolute 元素比照 fixed 處理。
 * - 逐段擷取期間持續隱藏進度提示，避免閃爍或被拍進截圖。
 */
async function pageScrollTo(y, index, count) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  const walkElements = (cb) => {
    if (!body) return;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        const el = node;
      if (el === overlay || skipTags.has(el.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
      cb(cur);
    }
  };

  // 捲動前：記錄目前為 fixed 的元素在視窗中的位置（純讀取）
  const before = new Map();
  const prevY = scrollPosition();
  const inner = st.inner;
  const box = inner ? visibleBox(inner.el) : null;
  // 不隨捲動移動的元素：fixed，或疊在內層容器上方的 absolute。
  const isPinned = (el, pos) => {
    if (inner?.ancestors.has(el)) return false;
    if (pos === 'fixed') return true;
    if (pos !== 'absolute' || !inner || isInside(el, inner.el)) return false;
    const r = el.getBoundingClientRect();
    return r.right > box.left && r.left < box.right && r.bottom > box.top + 1 && r.top < box.bottom - 1;
  };
  if (body && count > 1) {
    walkElements((el) => {
      if (isPinned(el, getComputedStyle(el).position)) {
        before.set(el, el.getBoundingClientRect().top);
      }
    });
  }

  scrollToPosition(y);
  await sleep(60);
  if (captureState !== st) return null;
  const delta = scrollPosition() - prevY;

  // 讀寫分離：先收集所有要隱藏的元素，最後再批次寫入 style，避免 layout thrashing
  const toHide = [];
  const toHideSet = new Set();
  const markHide = (el) => {
    if (!toHideSet.has(el)) {
      toHideSet.add(el);
      toHide.push(el);
    }
  };

  if (body && count > 1) {
    const areaTop = box ? box.top : 0;
    const areaBottom = box ? box.bottom : window.innerHeight;
    walkElements((el) => {
      const cs = getComputedStyle(el);
      const pos = cs.position;

      if (isPinned(el, pos)) {
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return;

        // 捲動後在視窗中的位置跟著移動 -> 其實是跟著內容捲動，不是真的 fixed
        const prevTop = before.get(el);
        if (prevTop !== undefined && Math.abs(delta) > 1 && Math.abs(r.top - prevTop) > 1) return;

        const atTop = r.top <= areaTop + 1;
        const atBottom = r.bottom >= areaBottom - 1;
        const zoneTop = atTop ? true : atBottom ? false : r.top + r.bottom < areaTop + areaBottom;
        const keep = zoneTop ? isFirst : isLast;
        if (!keep) markHide(el);
      } else if (pos === 'sticky' && !inner?.ancestors.has(el)) {
        if (cs.top === 'auto' && cs.bottom !== 'auto') {
          // 黏在底部：捲動位置為 0 時就已離開原位，不能用基準位置判斷。
          const edge = (box && isInside(el, inner.el) ? box.bottom : viewportElement().clientHeight) -
            (parseFloat(cs.bottom) || 0);
          if (!isLast && Math.abs(el.getBoundingClientRect().bottom - edge) <= 1) markHide(el);
          return;
        }
        const base = st.sticky.get(el);
        if (base === undefined) return;
        const docTop = el.getBoundingClientRect().top + stickyOffset(el);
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
    new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))).then(() => sleep(120)),
    sleep(300),
  ]);
  return captureState === st ? pageSample() : null;
}

/** 還原頁面狀態（不含進度提示）。 */
function pageRestore() {
  const st = captureState;
  captureState = undefined;
  st?.restore();
}

/** 在頁面右下角顯示/更新進度提示（動畫 + 進度條）。ratio 為 0~1。 */
function pageProgress({ text, ratio, hint: nextStep }) {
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

let closeActive;

chrome.runtime.onConnect.addListener((port) => {
  if (!port.name.startsWith('fps-capture:') || port.sender?.id !== chrome.runtime.id) return;
  closeActive?.();
  let closed = false;
  let timer;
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
  const renew = (ms) => {
    window.clearTimeout(timer);
    timer = window.setTimeout(close, ms);
  };
  const run = async (request) => {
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
  port.onMessage.addListener(async (request) => {
    if (closed || inFlight) return;
    inFlight = true;
    // 預捲需要較長時間；其他步驟若不再收到指令，頁面也會自行復原。
    renew(request.command === 'prepare' ? 30_000 : 15_000);
    let reply;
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
