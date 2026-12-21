import { PDFDocument } from 'pdf-lib';

/**
 * Coordinates model:
 * Each redaction box is normalized [0..1] relative to page width/height,
 * or in PDF points (origin top-left for UI overlays; converted here to canvas pixels).
 *
 * @param {object} params
 * @param {object} pdfjsDocument - Loaded pdfjs-dist PDFDocumentProxy
 * @param {Map<number, Array<{x:number, y:number, w:number, h:number, color?:string}>> | Record<number, Array>} redactionsByPage
 *   1-indexed page number -> normalized { x, y, w, h } boxes (0..1, top-left origin)
 * @param {number} [dpi=180] - Target rasterization DPI (72 is PDF base)
 * @param {'image/jpeg'|'image/png'} [imageType='image/jpeg']
 * @param {number} [jpegQuality=0.88]
 * @param {Set<number>} [onlyPagesWithRedactions] - Optional: flatten only redacted pages, copy others as-is
 * @param {Uint8Array|ArrayBuffer} [originalPdfBytes] - Required if onlyPagesWithRedactions is used
 */
export async function flattenRedactedPdf({
  pdfjsDocument,
  redactionsByPage = {},
  dpi = 180,
  imageType = 'image/jpeg',
  jpegQuality = 0.88,
  flattenAllPages = true,
  originalPdfBytes = null,
}) {
  const scale = dpi / 72;
  const outPdf = await PDFDocument.create();

  // Strip metadata on the rebuilt document
  outPdf.setTitle('');
  outPdf.setAuthor('');
  outPdf.setSubject('');
  outPdf.setKeywords([]);
  outPdf.setProducer('InkPDF Flattener');
  outPdf.setCreator('InkPDF');

  const sourceDoc =
    !flattenAllPages && originalPdfBytes
      ? await PDFDocument.load(originalPdfBytes, { ignoreEncryption: true })
      : null;

  const numPages = pdfjsDocument.numPages;

  for (let pageNum = 1; pageNum <= numPages; pageNum++) {
    const boxes =
      redactionsByPage instanceof Map
        ? redactionsByPage.get(pageNum) || []
        : redactionsByPage[pageNum] || [];

    // If flattening only pages with redactions, copy untouched pages verbatim
    if (!flattenAllPages && sourceDoc && boxes.length === 0) {
      const [copiedPage] = await outPdf.copyPages(sourceDoc, [pageNum - 1]);
      outPdf.addPage(copiedPage);
      continue;
    }

    const page = await pdfjsDocument.getPage(pageNum);
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);

    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      throw new Error('Could not initialize 2D canvas context for PDF flattening.');
    }

    // Solid white backing prevents transparent/knockout artifacts
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // 1. Render original PDF page to canvas
    await page.render({ canvasContext: ctx, viewport }).promise;

    // 2. Burn in opaque redaction masks (destroys underlying pixel data in this buffer)
    for (const box of boxes) {
      const rx = box.x * canvas.width;
      const ry = box.y * canvas.height;
      const rw = box.w * canvas.width;
      const rh = box.h * canvas.height;

      ctx.save();
      ctx.fillStyle = box.color || '#000000';
      ctx.fillRect(rx, ry, rw, rh);
      ctx.restore();
    }

    // 3. Encode flattened page image
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Canvas toBlob failed'))),
        imageType,
        imageType === 'image/jpeg' ? jpegQuality : undefined
      );
    });

    const imgBytes = new Uint8Array(await blob.arrayBuffer());
    const embeddedImage =
      imageType === 'image/png'
        ? await outPdf.embedPng(imgBytes)
        : await outPdf.embedJpg(imgBytes);

    // Restore original page dimensions in PDF points (72 DPI)
    const baseViewport = page.getViewport({ scale: 1 });
    const outPage = outPdf.addPage([baseViewport.width, baseViewport.height]);
    outPage.drawImage(embeddedImage, {
      x: 0,
      y: 0,
      width: baseViewport.width,
      height: baseViewport.height,
    });

    // Free canvas memory promptly on large multi-page PDFs
    canvas.width = 0;
    canvas.height = 0;
    page.cleanup();
  }

  return outPdf.save(); // Uint8Array
}