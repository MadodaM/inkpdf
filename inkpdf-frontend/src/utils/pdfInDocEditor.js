import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

function parseHexColor(hex = "#0f172a") {
  const clean = String(hex).replace("#", "").trim();
  if (clean.length !== 6) return rgb(0.06, 0.09, 0.16);
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return rgb(
    Number.isFinite(r) ? r : 0,
    Number.isFinite(g) ? g : 0,
    Number.isFinite(b) ? b : 0
  );
}

function toPdfRect(box, pageWidth, pageHeight) {
  const x = Math.max(0, Math.min(1, box.x || 0)) * pageWidth;
  const w = Math.max(0.01, Math.min(1, box.w || 0.1)) * pageWidth;
  const h = Math.max(0.01, Math.min(1, box.h || 0.04)) * pageHeight;
  const topY = Math.max(0, Math.min(1, box.y || 0)) * pageHeight;
  const y = pageHeight - topY - h;
  return { x, y, w, h };
}

/**
 * Applies in-document text edits and image replacements using pdf-lib.
 *
 * @param {Uint8Array|ArrayBuffer} pdfBytes
 * @param {{
 *   textEditsByPage?: Record<number, Array<{id:string, x:number, y:number, w:number, h:number, text:string, fontSize?:number, color?:string, bgFill?:string}>>,
 *   imageReplacementsByPage?: Record<number, Array<{id:string, x:number, y:number, w:number, h:number, bytes:Uint8Array, mimeType?:string, bgFill?:string}>>
 * }} edits
 */
export async function applyInDocTextAndImageEdits(pdfBytes, edits = {}) {
  const { textEditsByPage = {}, imageReplacementsByPage = {} } = edits;
  const inputBytes =
    pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);

  const pdfDoc = await PDFDocument.load(inputBytes.slice(), {
    ignoreEncryption: false,
  });
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const pages = pdfDoc.getPages();

  const editedPages = new Set();
  let textEditCount = 0;
  let imageReplacementCount = 0;

  for (let i = 0; i < pages.length; i++) {
    const pageNum = i + 1;
    const page = pages[i];
    const { width, height } = page.getSize();

    const pageTextEdits =
      textEditsByPage[pageNum] || textEditsByPage[String(pageNum)] || [];
    const pageImageEdits =
      imageReplacementsByPage[pageNum] ||
      imageReplacementsByPage[String(pageNum)] ||
      [];

    // 1. Image replacements
    for (const item of pageImageEdits) {
      if (!item?.bytes || item.bytes.byteLength === 0) continue;
      const rect = toPdfRect(item, width, height);

      page.drawRectangle({
        x: rect.x,
        y: rect.y,
        width: rect.w,
        height: rect.h,
        color: parseHexColor(item.bgFill || "#ffffff"),
      });

      const isPng =
        item.mimeType === "image/png" ||
        (item.bytes[0] === 0x89 && item.bytes[1] === 0x50);

      const embedded = isPng
        ? await pdfDoc.embedPng(item.bytes)
        : await pdfDoc.embedJpg(item.bytes);

      page.drawImage(embedded, {
        x: rect.x,
        y: rect.y,
        width: rect.w,
        height: rect.h,
      });

      editedPages.add(pageNum);
      imageReplacementCount += 1;
    }

    // 2. Text edits (white-out + redraw)
    for (const edit of pageTextEdits) {
      const rect = toPdfRect(edit, width, height);

      page.drawRectangle({
        x: rect.x,
        y: rect.y,
        width: rect.w,
        height: rect.h,
        color: parseHexColor(edit.bgFill || "#ffffff"),
      });

      const text = String(edit.text || "");
      if (text.trim().length > 0) {
        const fontSize = Math.max(
          6,
          Math.min(72, Number(edit.fontSize) || Math.max(10, rect.h * 0.72))
        );
        const textColor = parseHexColor(edit.color || "#0f172a");
        const lines = text.split("\n");
        const lineHeight = fontSize * 1.2;

        lines.forEach((line, idx) => {
          const baselineY = rect.y + rect.h - fontSize - idx * lineHeight;
          if (baselineY < rect.y - fontSize) return;
          page.drawText(line, {
            x: rect.x + 2,
            y: Math.max(rect.y + 1, baselineY),
            size: fontSize,
            font,
            color: textColor,
            maxWidth: Math.max(10, rect.w - 4),
          });
        });
      }

      editedPages.add(pageNum);
      textEditCount += 1;
    }
  }

  const outBytes = await pdfDoc.save();
  return {
    bytes: outBytes,
    editedPages: Array.from(editedPages).sort((a, b) => a - b),
    textEditCount,
    imageReplacementCount,
  };
}