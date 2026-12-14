export function sameGeometry(a, b) {
  return a.viewportW === b.viewportW && a.viewportH === b.viewportH && a.clientW === b.clientW &&
    a.clientH === b.clientH && a.pageH === b.pageH && a.pixelRatio === b.pixelRatio;
}

export function scrollPositions(total, visible) {
  const last = Math.max(0, total - visible);
  // 保留少量重疊，避免分數 DPR 的實際捲動位置取整後留下接縫。
  const step = Math.max(1, visible - 2);
  const positions = [];
  for (let y = 0; y < last; y += step) positions.push(y);
  // 請瀏覽器自己夾住底部，避免整數 CSS 高度低估最多一個捲動像素。
  positions.push(last === 0 ? 0 : last + 1);
  return positions;
}

export function frameRows(y, sourceHeight, sourceScale, scale) {
  return [Math.round(y * scale), Math.round((y + sourceHeight / sourceScale) * scale)];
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
