import { createWorker } from 'tesseract.js';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

/**
 * Runs client-side OCR on a PDF file, producing a searchable PDF blob
 * plus extracted per-page text for in-app search and annotation indexing.
 *
 * @param {File|Blob} pdfFile
 * @param {Object} [opts]
 * @param {Function} [opts.getPdfJsDocument] - e.g. (data) => pdfjsLib.getDocument({ data }).promise
 * @param {string} [opts.lang='eng']
 * @param {number} [opts.scale=2] - 2x render scale improves OCR accuracy on scans
 * @param {boolean} [opts.skipIfTextExists=true]
 * @param {Function} [opts.onProgress] - ({ page, totalPages, stage, percent }) => void
 */
export async function runSearchablePdfOcr(pdfFile, opts = {}) {
  const {
    getPdfJsDocument,
    lang = 'eng',
    scale = 2,
    skipIfTextExists = true,
    onProgress,
  } = opts;

  if (typeof getPdfJsDocument !== 'function') {
    throw new Error('Provide getPdfJsDocument using your configured pdfjs-dist getDocument.');
  }

  const sourceBuffer = await pdfFile.arrayBuffer();
  const pdfJsDoc = await getPdfJsDocument(new Uint8Array(sourceBuffer));
  const totalPages = pdfJsDoc.numPages;

  const pdfLibDoc = await PDFDocument.load(sourceBuffer);
  const font = await pdfLibDoc.embedFont(StandardFonts.Helvetica);

  let worker = null;
  const pageResults = [];

  const ensureWorker = async () => {
    if (!worker) {
      onProgress?.({
        page: 1,
        totalPages,
        stage: 'Initializing OCR engine...',
        percent: 5,
      });
      worker = await createWorker(lang);
    }
    return worker;
  };

  try {
    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      const page = await pdfJsDoc.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });

      // Optional check: avoid re-OCRing pages that already have selectable text
      if (skipIfTextExists) {
        const textContent = await page.getTextContent();
        const existingText = textContent.items
          .map((item) => ('str' in item ? item.str : ''))
          .join(' ')
          .trim();

        if (existingText.length > 15) {
          pageResults.push({ pageNumber: pageNum, text: existingText, skippedOcr: true });
          onProgress?.({
            page: pageNum,
            totalPages,
            stage: `Page ${pageNum}/${totalPages}: native text detected`,
            percent: Math.round((pageNum / totalPages) * 100),
          });
          continue;
        }
      }

      const renderViewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(renderViewport.width);
      canvas.height = Math.ceil(renderViewport.height);

      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;

      const ocrWorker = await ensureWorker();
      const {
        data: { text: rawText },
      } = await ocrWorker.recognize(canvas);

      const cleanedText = (rawText || '').replace(/\s+/g, ' ').trim();
      pageResults.push({ pageNumber: pageNum, text: cleanedText, skippedOcr: false });

      // Add invisible text layer onto the matching pdf-lib page so text is selectable/searchable
      const targetPdfPage = pdfLibDoc.getPage(pageNum - 1);
      if (cleanedText && targetPdfPage) {
        const lines = (rawText || '')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);

        const pageHeight = baseViewport.height;
        const pageWidth = baseViewport.width;
        const marginX = 24;
        const topMargin = 28;
        const lineHeight = Math.max(8, Math.min(12, (pageHeight - topMargin * 2) / Math.max(lines.length, 1)));

        lines.forEach((line, idx) => {
          const yPos = pageHeight - topMargin - idx * lineHeight;
          if (yPos < 16) return;

          // Sanitize to WinAnsi-safe characters for standard Helvetica embedding
          const safeLine = line.replace(/[^\x20-\x7E]/g, ' ').slice(0, 140);
          if (!safeLine.trim()) return;

          const fontSize = Math.min(10, Math.max(6, lineHeight * 0.75));
          const maxWidth = Math.max(40, pageWidth - marginX * 2);
          const textWidth = font.widthOfTextAtSize(safeLine, fontSize);
          const scaleX = textWidth > maxWidth ? maxWidth / textWidth : 1;

          targetPdfPage.drawText(safeLine, {
            x: marginX,
            y: yPos,
            size: fontSize,
            font,
            color: rgb(0, 0, 0),
            opacity: 0, // Invisible layer over scanned image for search & selection
            ...(scaleX < 1 ? { xSkew: undefined } : {}),
          });
        });
      }

      // Release canvas memory promptly
      canvas.width = 0;
      canvas.height = 0;

      onProgress?.({
        page: pageNum,
        totalPages,
        stage: `Recognized page ${pageNum} of ${totalPages}`,
        percent: Math.round((pageNum / totalPages) * 100),
      });
    }

    const updatedPdfBytes = await pdfLibDoc.save();
    const pdfBlob = new Blob([updatedPdfBytes], { type: 'application/pdf' });
    const fullText = pageResults
      .map((p) => `--- Page ${p.pageNumber} ---\n${p.text}`)
      .join('\n\n');

    return {
      pdfBlob,
      fullText,
      pages: pageResults,
    };
  } finally {
    if (worker) {
      await worker.terminate().catch(() => {});
    }
  }
}

/**
 * Simple helper to search OCR-extracted pages and return matching page numbers + snippets.
 */
export function searchOcrPages(pages, query) {
  const q = (query || '').trim().toLowerCase();
  if (!q) return [];

  return pages
    .filter((p) => (p.text || '').toLowerCase().includes(q))
    .map((p) => {
      const lower = p.text.toLowerCase();
      const idx = lower.indexOf(q);
      const start = Math.max(0, idx - 45);
      const end = Math.min(p.text.length, idx + q.length + 45);
      return {
        pageNumber: p.pageNumber,
        snippet: `${start > 0 ? '...' : ''}${p.text.slice(start, end)}${end < p.text.length ? '...' : ''}`,
      };
    });
}