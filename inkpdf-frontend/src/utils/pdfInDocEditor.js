import { PDFDocument, PDFName, StandardFonts, rgb } from "pdf-lib";

/**
 * Converts a drag box drawn in a rotated viewer viewport (0, 90, 180, 270)
 * back into unrotated normalized coordinates [0..1] relative to the PDF page.
 */
export function normalizeBoxForPageRotation(box, rotationDeg = 0) {
  const rot = (((Number(rotationDeg) % 360) + 360) % 360);
  const x = Math.max(0, Math.min(1, Number(box.x) || 0));
  const y = Math.max(0, Math.min(1, Number(box.y) || 0));
  const w = Math.max(0.005, Math.min(1 - x, Number(box.w) || 0.05));
  const h = Math.max(0.005, Math.min(1 - y, Number(box.h) || 0.02));

  if (rot === 90) {
    return { x: y, y: 1 - x - w, w: h, h: w };
  }
  if (rot === 180) {
    return { x: 1 - x - w, y: 1 - y - h, w, h };
  }
  if (rot === 270) {
    return { x: 1 - y - h, y: x, w: h, h: w };
  }
  return { x, y, w, h };
}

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

function escapePdfLiteral(str) {
  return String(str)
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function tryReflowLiteralTj(streamText, originalText, replacementText) {
  if (!originalText || typeof streamText !== "string") {
    return { replaced: false, streamText };
  }
  const escapedOld = escapePdfLiteral(originalText).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\(${escapedOld}\\)\\s*Tj`);
  if (!pattern.test(streamText)) {
    return { replaced: false, streamText };
  }
  return {
    replaced: true,
    streamText: streamText.replace(pattern, `(${escapePdfLiteral(replacementText)}) Tj`),
  };
}

/**
 * Applies in-document text edits and image replacements using pdf-lib.
 *
 * @param {Uint8Array|ArrayBuffer} pdfBytes
 * @param {{
 *   textEditsByPage?: Record<number, Array<{id:string, x:number, y:number, w:number, h:number, text:string, fontSize?:number, color?:string, bgFill?:string, viewerRotation?:number, mode?:'overlay'|'reflow', originalText?:string}>>,
 *   imageReplacementsByPage?: Record<number, Array<{id:string, x:number, y:number, w:number, h:number, bytes:Uint8Array, mimeType?:string, bgFill?:string, viewerRotation?:number}>>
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
  let reflowedStreamCount = 0;
  let imageReplacementCount = 0;

  for (let i = 0; i < pages.length; i++) {
    const pageNum = i + 1;
    const page = pages[i];
    const pageRotation = page.getRotation()?.angle || 0;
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
      const normBox = normalizeBoxForPageRotation(
        item,
        item.viewerRotation ?? pageRotation
      );
      const rect = toPdfRect(normBox, width, height);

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

    // 2. Text edits (content-stream reflow attempt -> white-out + redraw fallback)
    for (const edit of pageTextEdits) {
      const normBox = normalizeBoxForPageRotation(
        edit,
        edit.viewerRotation ?? pageRotation
      );
      const text = String(edit.text || "");

      if (
        edit.mode === "reflow" &&
        edit.originalText &&
        !text.includes("\n") &&
        /^[\x20-\x7e]+$/.test(edit.originalText) &&
        /^[\x20-\x7e]+$/.test(text)
      ) {
        const rawContents = page.node.Contents();
        if (rawContents && typeof rawContents.getContents === "function") {
          const decoded = new TextDecoder("latin1").decode(
            rawContents.getContents()
          );
          const attempt = tryReflowLiteralTj(decoded, edit.originalText, text);
          if (attempt.replaced) {
            const context = pdfDoc.context;
            const nextStream = context.flateStream(
              new TextEncoder().encode(attempt.streamText)
            );
            const ref = context.register(nextStream);
            page.node.set(PDFName.of("Contents"), ref);
            reflowedStreamCount += 1;
            textEditCount += 1;
            editedPages.add(pageNum);
            continue;
          }
        }
      }

      const rect = toPdfRect(normBox, width, height);

      page.drawRectangle({
        x: rect.x,
        y: rect.y,
        width: rect.w,
        height: rect.h,
        color: parseHexColor(edit.bgFill || "#ffffff"),
      });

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
    reflowedStreamCount,
    imageReplacementCount,
  };
}