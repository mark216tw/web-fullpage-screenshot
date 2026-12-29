export function sameGeometry(a, b) {
  return a.viewportW === b.viewportW && a.viewportH === b.viewportH && a.clientW === b.clientW &&
    a.clientH === b.clientH && a.pageH === b.pageH && a.pixelRatio === b.pixelRatio;
}

/** band 為每段實際可用的高度；使用內層捲動容器時會小於 visible。 */
export function scrollPositions(total, visible, band = visible, overlap = 2) {
  const last = Math.max(0, total - visible);
  // 保留少量重疊，避免分數 DPR 的實際捲動位置取整後留下接縫。
  const step = Math.max(1, band - overlap);
  const positions = [];
  for (let y = 0; y < last; y += step) positions.push(y);
  // 請瀏覽器自己夾住底部，避免整數 CSS 高度低估最多一個捲動像素。
  positions.push(last === 0 ? 0 : last + 1);
  return positions;
}

export function frameRows(y, sourceHeight, sourceScale, scale) {
  return [Math.round(y * scale), Math.round((y + sourceHeight / sourceScale) * scale)];
}

/** 高分數 DPR 下最後一段可能因取整少一個 CSS px，貼齊底部；更大的缺口仍視為失敗。 */
export function snapBottom(end, height, scale) {
  return height - end <= Math.ceil(scale) ? height : end;
}

export function covers(spans, height) {
  let covered = 0;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (start > covered) return false;
    covered = Math.max(covered, end);
    if (covered >= height) return true;
  }
  return false;
}
