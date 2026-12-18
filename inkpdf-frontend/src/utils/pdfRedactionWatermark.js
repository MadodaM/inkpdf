import * as pdfjsLib from 'pdfjs-dist';
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';

const DEFAULT_WATERMARK = {
  enabled: false,
  text: 'CONFIDENTIAL',
  layout: 'diagonal', // 'diagonal' | 'header' | 'footer' | 'corner'
  opacity: 0.16,
  fontSize: 42,
  color: '#0f172a',
  pages: 'all', // 'all' | number[] (1-based)
};

function hexToRgb(hex = '#0f172a') {
  const clean = String(hex).replace('#', '').trim();
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(6, '0').slice(0, 6);
  const num = Number.parseInt(full, 16);
  if (Number.isNaN(num)) return rgb(0.06, 0.09, 0.16);
  return rgb(
    ((num >> 16) & 255) / 255,
    ((num >> 8) & 255) / 255,
    (num & 255) / 255
  );
}

function shouldApplyToPage(pageConfig, pageNumber) {
  if (!pageConfig || pageConfig === 'all') return true;
  if (Array.isArray(pageConfig)) return pageConfig.includes(pageNumber);
  return true;
}

function cloneBytes(input) {
  if (input instanceof Uint8Array) return new Uint8Array(input.slice());
  if (input instanceof ArrayBuffer) return new Uint8Array(input.slice(0));
  throw new Error('Expected Uint8Array or ArrayBuffer for PDF input.');
}

async function renderRedactedPageToJpegBytes(pdfJsDoc, pageNumber, boxes, options) {
  const {
    dpiScale = 2.5,
    jpegQuality = 0.88,
    defaultFill = '#000000',
  } = options;

  const page = await pdfJsDoc.getPage(pageNumber);
  const baseViewport = page.getViewport({ scale: 1 });
  const renderViewport = page.getViewport({ scale: dpiScale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(renderViewport.width));
  canvas.height = Math.max(1, Math.ceil(renderViewport.height));

  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  try {
    await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;

    // Burn solid redaction masks directly into rasterized pixels
    for (const box of boxes) {
      const x = Math.max(0, box.x) * canvas.width;
      const y = Math.max(0, box.y) * canvas.height;
      const w = Math.min(1 - Math.max(0, box.x), box.w) * canvas.width;
      const h = Math.min(1 - Math.max(0, box.y), box.h) * canvas.height;
      if (w <= 0 || h <= 0) continue;

      ctx.fillStyle = box.fill || defaultFill;
      ctx.fillRect(x, y, w, h);

      if (box.label) {
        const labelSize = Math.max(10, Math.min(18, h * 0.55));
        ctx.font = `700 ${labelSize}px sans-serif`;
        ctx.fillStyle = box.fill === '#ffffff' ? '#334155' : '#f8fafc';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(box.label).slice(0, 32), x + 6, y + h / 2);
      }
    }

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Failed to encode redacted page.'))),
        'image/jpeg',
        jpegQuality
      );
    });

    return {
      bytes: new Uint8Array(await blob.arrayBuffer()),
      width: baseViewport.width,
      height: baseViewport.height,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    if (typeof page.cleanup === 'function') page.cleanup();
  }
}

function drawPageWatermark(page, font, watermark) {
  const cfg = { ...DEFAULT_WATERMARK, ...watermark };
  if (!cfg.enabled || !cfg.text?.trim()) return;

  const { width, height } = page.getSize();
  const color = hexToRgb(cfg.color);
  const opacity = Math.min(1, Math.max(0.05, Number(cfg.opacity) || 0.16));
  const text = String(cfg.text).trim();

  if (cfg.layout === 'header') {
    const size = Math.min(14, cfg.fontSize || 12);
    const textWidth = font.widthOfTextAtSize(text, size);
    page.drawText(text, {
      x: Math.max(24, (width - textWidth) / 2),
      y: height - 24,
      size,
      font,
      color,
      opacity,
    });
    return;
  }

  if (cfg.layout === 'footer') {
    const size = Math.min(14, cfg.fontSize || 12);
    const textWidth = font.widthOfTextAtSize(text, size);
    page.drawText(text, {
      x: Math.max(24, (width - textWidth) / 2),
      y: 16,
      size,
      font,
      color,
      opacity,
    });
    return;
  }

  if (cfg.layout === 'corner') {
    const size = Math.min(16, cfg.fontSize || 13);
    const textWidth = font.widthOfTextAtSize(text, size);
    page.drawText(text, {
      x: Math.max(24, width - textWidth - 28),
      y: height - 30,
      size,
      font,
      color,
      opacity,
    });
    return;
  }

  // Default: diagonal watermark across the center of the page
  const size = Number(cfg.fontSize) || 42;
  const textWidth = font.widthOfTextAtSize(text, size);
  page.drawText(text, {
    x: Math.max(36, (width - textWidth * 0.7) / 2),
    y: height * 0.35,
    size,
    font,
    color,
    opacity,
    rotate: degrees(35),
  });
}

/**
 * Applies true burn-in redaction on pages that contain redaction boxes,
 * then applies watermarks and optional metadata scrubbing.
 *
 * @param {Uint8Array|ArrayBuffer} sourceBytes
 * @param {{
 *   redactionsByPage?: Record<number, Array<{ x: number, y: number, w: number, h: number, fill?: string, label?: string }>>,
 *   watermark?: Partial<typeof DEFAULT_WATERMARK>,
 *   stripMetadata?: boolean,
 *   dpiScale?: number,
 *   jpegQuality?: number,
 * }} [options]
 * @returns {Promise<{ bytes: Uint8Array, redactedPages: number[] }>}
 */
export async function applyRedactionsAndWatermark(sourceBytes, options = {}) {
  const {
    redactionsByPage = {},
    watermark = DEFAULT_WATERMARK,
    stripMetadata = false,
    dpiScale = 2.5,
    jpegQuality = 0.88,
  } = options;

  const pdfLibInput = cloneBytes(sourceBytes);
  const pdfJsInput = cloneBytes(sourceBytes);

  const sourceDoc = await PDFDocument.load(pdfLibInput, { ignoreEncryption: true });
  const totalPages = sourceDoc.getPageCount();

  const redactedPageNumbers = Object.entries(redactionsByPage)
    .filter(([, boxes]) => Array.isArray(boxes) && boxes.length > 0)
    .map(([pageKey]) => Number(pageKey))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= totalPages);

  const redactedSet = new Set(redactedPageNumbers);
  const outputDoc = await PDFDocument.create();

  let pdfJsDoc = null;
  if (redactedSet.size > 0) {
    const loadingTask = pdfjsLib.getDocument({ data: pdfJsInput });
    pdfJsDoc = await loadingTask.promise;
  }

  try {
    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      const pageIndex = pageNum - 1;

      if (redactedSet.has(pageNum) && pdfJsDoc) {
        const boxes = redactionsByPage[pageNum] || [];
        const raster = await renderRedactedPageToJpegBytes(pdfJsDoc, pageNum, boxes, {
          dpiScale,
          jpegQuality,
        });
        const embeddedImg = await outputDoc.embedJpg(raster.bytes); //
        const outPage = outputDoc.addPage([raster.width, raster.height]);
        outPage.drawImage(embeddedImg, {
          x: 0,
          y: 0,
          width: raster.width,
          height: raster.height,
        }); //
      } else {
        const [copied] = await outputDoc.copyPages(sourceDoc, [pageIndex]);
        outputDoc.addPage(copied);
      }
    }
  } finally {
    if (pdfJsDoc && typeof pdfJsDoc.destroy === 'function') {
      await pdfJsDoc.destroy().catch(() => {});
    }
  }

  const font = await outputDoc.embedFont(StandardFonts.HelveticaBold); //
  const outputPages = outputDoc.getPages();

  outputPages.forEach((page, idx) => {
    const pageNum = idx + 1;
    if (shouldApplyToPage(watermark?.pages, pageNum)) {
      drawPageWatermark(page, font, watermark);
    }
  });

  if (stripMetadata) {
    outputDoc.setTitle('');
    outputDoc.setAuthor('');
    outputDoc.setSubject('');
    outputDoc.setKeywords([]);
    outputDoc.setProducer('');
    outputDoc.setCreator('');
  }

  const bytes = await outputDoc.save({ useObjectStreams: true });
  return {
    bytes,
    redactedPages: Array.from(redactedSet).sort((a, b) => a - b),
  };
}