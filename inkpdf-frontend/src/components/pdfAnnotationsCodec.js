import { PDFArray, PDFName, PDFNumber, PDFString } from "pdf-lib";

const RGB_PALETTE = {
  yellow: [0.98, 0.8, 0.08],
  green: [0.2, 0.83, 0.6],
  pink: [0.96, 0.45, 0.71],
};

function rgbArrayFromColor(colorId) {
  return RGB_PALETTE[colorId] || RGB_PALETTE.yellow;
}

/**
 * Converts a normalized top-left box { x, y, w, h } (0..1) on a pdf-lib PDFPage
 * into PDF bottom-left user-space [x1, y1, x2, y2] and counter-clockwise QuadPoints.
 */
function toPdfRectAndQuads(box, pageWidth, pageHeight) {
  const x1 = Math.max(0, Math.min(pageWidth, box.x * pageWidth));
  const x2 = Math.max(x1 + 1, Math.min(pageWidth, (box.x + box.w) * pageWidth));

  // Top-left normalized y -> bottom-left PDF y
  const yTop = Math.max(0, Math.min(pageHeight, box.y * pageHeight));
  const yBottom = Math.max(0, Math.min(pageHeight, (box.y + box.h) * pageHeight));

  const pdfY1 = pageHeight - yBottom;
  const pdfY2 = pageHeight - yTop;

  // PDF spec 12.5.6.10: QuadPoints order is BL, BR, TR, TL
  const quadPoints = [
    x1, pdfY1,
    x2, pdfY1,
    x2, pdfY2,
    x1, pdfY2,
  ];

  return {
    rect: [x1, pdfY1, x2, pdfY2],
    quadPoints,
  };
}

function appendAnnotationToPage(pdfDoc, pdfPage, annotDict) {
  const annotRef = pdfDoc.context.register(annotDict);
  const annotsKey = PDFName.of("Annots");
  const existingAnnots = pdfPage.node.lookup(annotsKey);

  if (existingAnnots instanceof PDFArray) {
    existingAnnots.push(annotRef);
  } else {
    const arr = pdfDoc.context.obj([annotRef]);
    pdfPage.node.set(annotsKey, arr);
  }
}

/**
 * Writes real Highlight (/Subtype /Highlight) and Note (/Subtype /Text)
 * annotations into a pdf-lib PDFDocument so Acrobat, Preview, and InkPDF can read/edit them.
 */
export function embedStandardsAnnotations(
  pdfDoc,
  { highlightsByPage = {}, notesByPage = {}, author = "InkPDF" }
) {
  const pages = pdfDoc.getPages();

  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const pageNum = pageIndex + 1;
    const pdfPage = pages[pageIndex];
    const { width, height } = pdfPage.getSize();
    const pageHighlights = highlightsByPage[pageNum] || [];
    const pageNotes = notesByPage[pageNum] || [];

    const noteByHighlightId = new Map();
    const pageLevelNotes = [];

    for (const note of pageNotes) {
      if (note.targetType === "highlight" && note.highlightId) {
        noteByHighlightId.set(note.highlightId, note);
      } else {
        pageLevelNotes.push(note);
      }
    }

    for (const hl of pageHighlights) {
      const { rect, quadPoints } = toPdfRectAndQuads(hl, width, height);
      const [r, g, b] = rgbArrayFromColor(hl.color);
      const linkedNote = noteByHighlightId.get(hl.id);

      const highlightAnnot = pdfDoc.context.obj({
        Type: PDFName.of("Annot"),
        Subtype: PDFName.of("Highlight"),
        Rect: rect.map((n) => PDFNumber.of(Number(n.toFixed(2)))),
        QuadPoints: quadPoints.map((n) => PDFNumber.of(Number(n.toFixed(2)))),
        C: [PDFNumber.of(r), PDFNumber.of(g), PDFNumber.of(b)],
        CA: PDFNumber.of(0.35),
        T: PDFString.of(author),
        Contents: PDFString.of(linkedNote?.text || ""),
        F: PDFNumber.of(4), // Print flag
        P: pdfPage.ref,
      });

      appendAnnotationToPage(pdfDoc, pdfPage, highlightAnnot);
    }

    pageLevelNotes.forEach((note, idx) => {
      const iconSize = 20;
      const margin = 18;
      const x1 = Math.max(margin, width - margin - iconSize);
      const y2 = Math.max(margin + iconSize, height - margin - idx * 28);
      const x2 = x1 + iconSize;
      const y1 = y2 - iconSize;

      const textAnnot = pdfDoc.context.obj({
        Type: PDFName.of("Annot"),
        Subtype: PDFName.of("Text"),
        Rect: [x1, y1, x2, y2].map((n) => PDFNumber.of(Number(n.toFixed(2)))),
        Contents: PDFString.of(note.text || ""),
        T: PDFString.of(author),
        Name: PDFName.of("Comment"),
        Open: false,
        C: [PDFNumber.of(0.98), PDFNumber.of(0.8), PDFNumber.of(0.08)],
        F: PDFNumber.of(4),
        P: pdfPage.ref,
      });

      appendAnnotationToPage(pdfDoc, pdfPage, textAnnot);
    });
  }
}

function inferColorFromPdfRgb(colorArr) {
  if (!Array.isArray(colorArr) || colorArr.length < 3) return "yellow";
  const [r, g, b] = colorArr;
  if (g > 0.7 && r < 0.5) return "green";
  if (r > 0.85 && b > 0.55 && g < 0.65) return "pink";
  return "yellow";
}

function toViewportRectFromPdfRect(rect, viewport) {
  const [x1, y1, x2, y2] = rect;

  if (typeof viewport.convertToViewportRectangle === "function") {
    const res = viewport.convertToViewportRectangle(rect);
    return Array.isArray(res) && res.length >= 4 ? res : null;
  }

  if (typeof viewport.convertToViewportPoint === "function") {
    const p1 = viewport.convertToViewportPoint(x1, y1);
    const p2 = viewport.convertToViewportPoint(x2, y2);
    if (Array.isArray(p1) && Array.isArray(p2) && p1.length >= 2 && p2.length >= 2) {
      return [p1[0], p1[1], p2[0], p2[1]];
    }
  }

  // Fallback using viewport.transform [a, b, c, d, e, f]
  const [a, b, c, d, e, f] = viewport.transform || [1, 0, 0, -1, 0, viewport.height];
  const vx1 = a * x1 + c * y1 + e;
  const vy1 = b * x1 + d * y1 + f;
  const vx2 = a * x2 + c * y2 + e;
  const vy2 = b * x2 + d * y2 + f;
  return [vx1, vy1, vx2, vy2];
}

/**
 * Reads Highlight and Text annotations from a pdfjs-dist PDFDocument
 * and converts them into normalized page coordinates for InkPDF.
 */
export async function importAnnotationsFromPdfJs(pdfDoc) {
  const highlightsByPage = {};
  const notesByPage = {};

  if (!pdfDoc?.numPages) {
    return { highlightsByPage, notesByPage };
  }

  for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum += 1) {
    const page = await pdfDoc.getPage(pageNum);
    const viewport = page.getViewport({ scale: 1, rotation: 0 });
    const rawAnnots = await page.getAnnotations({ intent: "display" });

    const pageHighlights = [];
    const pageNotes = [];

    for (const annot of rawAnnots || []) {
      if (!Array.isArray(annot.rect) || annot.rect.length < 4) continue;

      const converted = toViewportRectFromPdfRect(annot.rect, viewport);
      if (!converted) continue;

      const [vx1, vy1, vx2, vy2] = converted;
      const left = Math.min(vx1, vx2);
      const right = Math.max(vx1, vx2);
      const top = Math.min(vy1, vy2);
      const bottom = Math.max(vy1, vy2);

      const normBox = {
        x: Math.max(0, Math.min(1, left / viewport.width)),
        y: Math.max(0, Math.min(1, top / viewport.height)),
        w: Math.max(0.005, Math.min(1, (right - left) / viewport.width)),
        h: Math.max(0.005, Math.min(1, (bottom - top) / viewport.height)),
      };

      if (annot.subtype === "Highlight") {
        const hlId = `imp-hl-${pageNum}-${pageHighlights.length}-${Math.random()
          .toString(36)
          .slice(2, 7)}`;

        pageHighlights.push({
          id: hlId,
          color: inferColorFromPdfRgb(annot.color),
          ...normBox,
        });

        if (annot.contents && String(annot.contents).trim()) {
          pageNotes.push({
            id: `imp-note-${hlId}`,
            targetType: "highlight",
            highlightId: hlId,
            text: String(annot.contents).trim(),
            updatedAt: annot.title || "Imported",
          });
        }
      } else if (annot.subtype === "Text") {
        if (annot.contents && String(annot.contents).trim()) {
          pageNotes.push({
            id: `imp-page-note-${pageNum}-${pageNotes.length}-${Math.random()
              .toString(36)
              .slice(2, 7)}`,
            targetType: "page",
            highlightId: null,
            text: String(annot.contents).trim(),
            updatedAt: annot.title || "Imported",
          });
        }
      }
    }

    if (pageHighlights.length > 0) {
      highlightsByPage[pageNum] = pageHighlights;
    }
    if (pageNotes.length > 0) {
      notesByPage[pageNum] = pageNotes;
    }
  }

  return { highlightsByPage, notesByPage };
}