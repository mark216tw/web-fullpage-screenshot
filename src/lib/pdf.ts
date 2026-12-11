// 最小化 PDF 產生器：把一張 JPEG 放進單一頁面（頁面大小 = 圖片大小，即「單頁長 PDF」）。
// 不需要任何第三方套件，全部在本機完成。

const PX_TO_PT = 0.75; // 96 dpi -> 72 pt
const MAX_PAGE_PT = 14400; // PDF 規格建議的頁面邊長上限（200 英吋）

export function buildPdf(jpeg: Uint8Array, widthPx: number, heightPx: number): Blob {
  const k = Math.min(PX_TO_PT, MAX_PAGE_PT / Math.max(widthPx, heightPx));
  const pw = (widthPx * k).toFixed(2);
  const ph = (heightPx * k).toFixed(2);

  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let pos = 0;

  const push = (d: string | Uint8Array) => {
    const b = typeof d === 'string' ? enc.encode(d) : d;
    parts.push(b);
    pos += b.length;
  };
  const beginObj = (n: number) => {
    offsets[n] = pos;
    push(`${n} 0 obj\n`);
  };

  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  beginObj(1);
  push('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  beginObj(2);
  push('<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');

  beginObj(3);
  push(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] ` +
      `/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`,
  );

  beginObj(4);
  push(
    `<< /Type /XObject /Subtype /Image /Width ${widthPx} /Height ${heightPx} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
  );
  push(jpeg);
  push('\nendstream\nendobj\n');

  const content = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
  beginObj(5);
  push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`);

  const xrefPos = pos;
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  push(xref);
  push(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

  return new Blob(parts as BlobPart[], { type: 'application/pdf' });
}
