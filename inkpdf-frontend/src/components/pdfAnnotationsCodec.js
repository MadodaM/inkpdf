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
 * (accounting for page rotation of 0, 90, 180, or 270 degrees) into PDF
 * bottom-left user-space [x1, y1, x2, y2] and counter-clockwise QuadPoints.
 */
function toPdfRectAndQuads(box, pageWidth, pageHeight, pageRotationDeg = 0) {
  const rot = ((pageRotationDeg % 360) + 360) % 360;
  const nx = Math.max(0, Math.min(1, box.x ?? 0));
  const ny = Math.max(0, Math.min(1, box.y ?? 0));
  const nw = Math.max(0.005, Math.min(1 - nx, box.w ?? 0));
  const nh = Math.max(0.005, Math.min(1 - ny, box.h ?? 0));

  let rawX1;
  let rawX2;
  let yTop;
  let yBottom;

  if (rot === 90) {
    rawX1 = ny * pageWidth;
    rawX2 = (ny + nh) * pageWidth;
    yTop = nx * pageHeight;
    yBottom = (nx + nw) * pageHeight;
  } else if (rot === 180) {
    rawX1 = (1 - nx - nw) * pageWidth;
    rawX2 = (1 - nx) * pageWidth;
    yTop = (1 - ny - nh) * pageHeight;
    yBottom = (1 - ny) * pageHeight;
  } else if (rot === 270) {
    rawX1 = (1 - ny - nh) * pageWidth;
    rawX2 = (1 - ny) * pageWidth;
    yTop = (1 - nx - nw) * pageHeight;
    yBottom = (1 - nx) * pageHeight;
  } else {
    rawX1 = nx * pageWidth;
    rawX2 = (nx + nw) * pageWidth;
    yTop = ny * pageHeight;
    yBottom = (ny + nh) * pageHeight;
  }

  const x1 = Math.max(0, Math.min(pageWidth, Math.min(rawX1, rawX2)));
  const x2 = Math.max(x1 + 1, Math.min(pageWidth, Math.max(rawX1, rawX2)));

  const clampedTop = Math.max(0, Math.min(pageHeight, Math.min(yTop, yBottom)));
  const clampedBottom = Math.max(
    clampedTop + 1,
    Math.min(pageHeight, Math.max(yTop, yBottom))
  );

  // Convert top-down y to bottom-up PDF user space y
  const pdfY1 = pageHeight - clampedBottom;
  const pdfY2 = pageHeight - clampedTop;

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
    const pageRot = pdfPage.getRotation()?.angle || 0;
    const normRot = ((pageRot % 360) + 360) % 360;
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
      const { rect, quadPoints } = toPdfRectAndQuads(hl, width, height, normRot);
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

    const isSwappedAxis = normRot === 90 || normRot === 270;
    const viewW = Math.max(1, isSwappedAxis ? height : width);
    const viewH = Math.max(1, isSwappedAxis ? width : height);

    const iconPx = 20;
    const marginPx = 18;
    const stepPx = 28;

    const nw = Math.min(0.25, iconPx / viewW);
    const nh = Math.min(0.25, iconPx / viewH);
    const mx = Math.min(0.25, marginPx / viewW);
    const my = Math.min(0.25, marginPx / viewH);
    const stepY = stepPx / viewH;

    pageLevelNotes.forEach((note, idx) => {
      const nx = Math.max(0, 1 - mx - nw);
      const ny = Math.min(Math.max(0, 1 - my - nh), my + idx * stepY);

      const { rect } = toPdfRectAndQuads(
        { x: nx, y: ny, w: nw, h: nh },
        width,
        height,
        normRot
      );

      const textAnnot = pdfDoc.context.obj({
        Type: PDFName.of("Annot"),
        Subtype: PDFName.of("Text"),
        Rect: rect.map((n) => PDFNumber.of(Number(n.toFixed(2)))),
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

function extractAnnotationText(annot) {
  if (!annot) return "";

  if (typeof annot.contents === "string" && annot.contents.trim()) {
    return annot.contents.trim();
  }

  if (Array.isArray(annot.textContent) && annot.textContent.length > 0) {
    const joined = annot.textContent
      .map((item) => (typeof item === "string" ? item : item?.str || ""))
      .join("\n")
      .trim();
    if (joined) return joined;
  }

  if (typeof annot.textContent === "string" && annot.textContent.trim()) {
    return annot.textContent.trim();
  }

  return "";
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
    if (
      Array.isArray(p1) &&
      Array.isArray(p2) &&
      p1.length >= 2 &&
      p2.length >= 2
    ) {
      return [p1[0], p1[1], p2[0], p2[1]];
    }
  }

  // Fallback using viewport.transform [a, b, c, d, e, f]
  const [a, b, c, d, e, f] = viewport.transform || [
    1,
    0,
    0,
    -1,
    0,
    viewport.height,
  ];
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

      const annotText = extractAnnotationText(annot);
      const isHighlight =
        annot.subtype === "Highlight" || annot.annotationType === 9;
      const isTextNote =
        annot.subtype === "Text" || annot.annotationType === 1;

      if (isHighlight) {
        const hlId = `imp-hl-${pageNum}-${pageHighlights.length}-${Math.random()
          .toString(36)
          .slice(2, 7)}`;

        pageHighlights.push({
          id: hlId,
          color: inferColorFromPdfRgb(annot.color),
          ...normBox,
        });

        if (annotText) {
          pageNotes.push({
            id: `imp-note-${hlId}`,
            targetType: "highlight",
            highlightId: hlId,
            text: annotText,
            updatedAt: annot.title || "Imported",
          });
        }
      } else if (isTextNote) {
        if (annotText) {
          pageNotes.push({
            id: `imp-page-note-${pageNum}-${pageNotes.length}-${Math.random()
              .toString(36)
              .slice(2, 7)}`,
            targetType: "page",
            highlightId: null,
            text: annotText,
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