import React, { useCallback, useEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import { PDFDocument } from "pdf-lib";
import {
  embedStandardsAnnotations,
  importAnnotationsFromPdfJs,
} from "./pdfAnnotationsCodec";
import { applyRedactionsAndWatermark } from "../utils/pdfRedactionWatermark";
import {
  applyInDocTextAndImageEdits,
  normalizeBoxForPageRotation,
} from "../utils/pdfInDocEditor";

// Configure worker if your bundler doesn't inline it automatically
if (
  pdfjsLib.GlobalWorkerOptions &&
  !pdfjsLib.GlobalWorkerOptions.workerSrc
) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
    "pdfjs-dist/build/pdf.worker.min.mjs",
    import.meta.url
  ).toString();
}

const HIGHLIGHT_COLORS = [
  {
    id: "yellow",
    label: "Yellow",
    swatchClass: "bg-amber-300 border-amber-500",
    overlayClass: "bg-amber-300/45",
    draftClass: "border-amber-500 bg-amber-300/35",
  },
  {
    id: "green",
    label: "Green",
    swatchClass: "bg-emerald-300 border-emerald-500",
    overlayClass: "bg-emerald-300/45",
    draftClass: "border-emerald-500 bg-emerald-300/35",
  },
  {
    id: "pink",
    label: "Pink",
    swatchClass: "bg-pink-300 border-pink-500",
    overlayClass: "bg-pink-300/45",
    draftClass: "border-pink-500 bg-pink-300/35",
  },
];

const COLOR_MAP = Object.fromEntries(
  HIGHLIGHT_COLORS.map((c) => [c.id, c])
);

const REDACTION_PRESETS = [
  {
    id: "popia_id",
    label: "POPIA ID / Account",
    fill: "#000000",
    labelText: "REDACTED",
    watermark: {
      enabled: true,
      text: "FOR VIEWING ONLY • MANDATE COPY",
      layout: "diagonal",
      opacity: 0.14,
      fontSize: 38,
      color: "#0f172a",
      pages: "all",
    },
    stripMetadata: false,
  },
  {
    id: "blind_cv",
    label: "Blind CV Header",
    fill: "#ffffff",
    labelText: "CANDIDATE REDACTED",
    watermark: {
      enabled: true,
      text: "BLIND SUBMISSION",
      layout: "header",
      opacity: 0.55,
      fontSize: 12,
      color: "#334155",
      pages: "all",
    },
    stripMetadata: true,
  },
];

const DEFAULT_FREE_QUOTAS = {
  maxNotes: 5,
  maxPdfExports: 2,
};

function isPdfFile(file) {
  if (!file) return false;
  const hasPdfMime = file.type === "application/pdf";
  const hasPdfExt = file.name.toLowerCase().endsWith(".pdf");
  return hasPdfMime || hasPdfExt;
}

function mergeHorizontalBoxes(boxes, stageRect) {
  const sorted = [...boxes].sort((a, b) =>
    Math.abs(a.top - b.top) > 6 ? a.top - b.top : a.left - b.left
  );
  const merged = [];

  for (const box of sorted) {
    const prev = merged[merged.length - 1];
    const sameLine =
      prev &&
      Math.abs(prev.top - box.top) <=
        Math.max(8, Math.min(prev.height, box.height) * 0.6);
    const closeHorizontally = prev && box.left <= prev.right + 10;

    if (sameLine && closeHorizontally) {
      prev.left = Math.min(prev.left, box.left);
      prev.top = Math.min(prev.top, box.top);
      prev.right = Math.max(prev.right, box.right);
      prev.bottom = Math.max(prev.bottom, box.bottom);
      prev.height = prev.bottom - prev.top;
    } else {
      merged.push({ ...box });
    }
  }

  return merged
    .filter((b) => b.right - b.left > 3 && b.bottom - b.top > 3)
    .map((b) => ({
      x: Math.max(0, (b.left - stageRect.left) / stageRect.width),
      y: Math.max(0, (b.top - stageRect.top) / stageRect.height),
      w: Math.min(1, (b.right - b.left) / stageRect.width),
      h: Math.min(1, (b.bottom - b.top) / stageRect.height),
    }));
}

function buildEditApplyFormData({
  sourceBytes,
  fileName,
  rotation = 0,
  textEditsByPage,
  imageReplacementsByPage,
}) {
  const formData = new FormData();
  const pdfBlob = new Blob([new Uint8Array(sourceBytes.slice())], {
    type: "application/pdf",
  });
  formData.append("file", pdfBlob, fileName || "document.pdf");
  formData.append("viewerRotation", String(rotation || 0));
  formData.append("textEdits", JSON.stringify(textEditsByPage || {}));

  const serializedImagesByPage = {};
  for (const [pageKey, items] of Object.entries(imageReplacementsByPage || {})) {
    const list = [];
    for (const item of items || []) {
      if (!item?.bytes?.byteLength) continue;
      const ext = item.mimeType === "image/jpeg" ? "jpg" : "png";
      const uniqueName = `${item.id || Date.now()}.${ext}`;

      formData.append(
        "images",
        new Blob([new Uint8Array(item.bytes.slice())], {
          type: item.mimeType || "image/png",
        }),
        uniqueName
      );

      list.push({
        id: item.id,
        x: item.x,
        y: item.y,
        w: item.w,
        h: item.h,
        viewerRotation: item.viewerRotation,
        bgFill: item.bgFill || "#ffffff",
        fileName: uniqueName,
      });
    }
    if (list.length > 0) {
      serializedImagesByPage[pageKey] = list;
    }
  }

  formData.append("imageReplacements", JSON.stringify(serializedImagesByPage));
  return formData;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("Export cancelled.", "AbortError");
  }
}

function postEditApplyWithProgress({
  endpoint,
  headers = {},
  formData,
  signal,
  timeoutMs = 35000,
  onProgress,
}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        // ignore abort errors
      }
      fail(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("Export cancelled.", "AbortError")
      );
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }

    xhr.open("POST", endpoint, true);
    xhr.responseType = "arraybuffer";
    xhr.timeout = timeoutMs;

    for (const [k, v] of Object.entries(headers)) {
      if (v) xhr.setRequestHeader(k, v);
    }

    if (xhr.upload && typeof onProgress === "function") {
      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          const pct = Math.min(90, Math.round((evt.loaded / evt.total) * 90));
          onProgress({ phase: "uploading", pct });
        }
      };
    }

    xhr.upload.onload = () => {
      onProgress?.({ phase: "processing", pct: 92 });
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    xhr.onerror = () => fail(new Error("Network error while uploading edited PDF."));
    xhr.ontimeout = () =>
      fail(
        new DOMException(
          `Server edit timed out after ${Math.round(timeoutMs / 1000)}s.`,
          "TimeoutError"
        )
      );

    xhr.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();

      const status = xhr.status;
      const buf = xhr.response;

      if (status === 402 || status === 403) {
        let parsed = {};
        try {
          parsed = JSON.parse(new TextDecoder().decode(buf || new ArrayBuffer(0)));
        } catch {
          parsed = {};
        }
        resolve({ status, data: parsed, buffer: null });
        return;
      }

      if (status < 200 || status >= 300) {
        let message = `Server edit failed (${status}).`;
        try {
          const parsed = JSON.parse(new TextDecoder().decode(buf || new ArrayBuffer(0)));
          if (parsed?.error) message = parsed.error;
        } catch {
          // non-JSON response
        }
        fail(new Error(message));
        return;
      }

      if (!buf || buf.byteLength === 0) {
        fail(new Error("Server edit returned an empty PDF response."));
        return;
      }

      onProgress?.({ phase: "done", pct: 100 });
      resolve({ status, data: null, buffer: buf });
    };

    xhr.send(formData);
  });
}

async function verifyNoForbiddenTermsInBytes(pdfBytes, forbiddenTerms = [], signal) {
  throwIfAborted(signal);
  const terms = (forbiddenTerms || [])
    .map((t) => String(t || "").trim().toLowerCase())
    .filter(Boolean);
  if (terms.length === 0) return { passed: true, hits: [] };

  const task = pdfjsLib.getDocument({ data: new Uint8Array(pdfBytes.slice()) });
  const doc = await task.promise;
  try {
    const pageTexts = [];
    for (let i = 1; i <= doc.numPages; i++) {
      throwIfAborted(signal);
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      pageTexts.push(
        (content.items || [])
          .map((item) => ("str" in item ? item.str : ""))
          .join(" ")
      );
      page.cleanup();
    }
    throwIfAborted(signal);
    const hay = pageTexts.join("\n").toLowerCase();
    const hits = terms.filter((term) => hay.includes(term));
    return { passed: hits.length === 0, hits };
  } finally {
    await doc.destroy().catch(() => {});
  }
}

async function flattenRedactedDocToPdf({
  pdfDoc,
  currentPage = 1,
  redactionsByPage,
  watermarkConfig,
  stripMetadata,
  dpi = 180,
  jpegQuality = 0.88,
  signal,
  onProgress,
}) {
  throwIfAborted(signal);
  const outPdf = await PDFDocument.create();
  if (stripMetadata) {
    outPdf.setTitle("");
    outPdf.setAuthor("");
    outPdf.setSubject("");
    outPdf.setKeywords([]);
    outPdf.setProducer("InkPDF Flattener");
    outPdf.setCreator("InkPDF");
  }

  const scale = dpi / 72;
  const redactedPages = [];

  for (let p = 1; p <= pdfDoc.numPages; p++) {
    throwIfAborted(signal);
    const page = await pdfDoc.getPage(p);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);

    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) {
      page.cleanup();
      throw new Error("Could not initialize 2D canvas context for flattening.");
    }

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport }).promise;
    throwIfAborted(signal);

    const boxes = redactionsByPage[p] || [];
    if (boxes.length > 0) redactedPages.push(p);

    for (const box of boxes) {
      ctx.save();
      ctx.fillStyle = box.fill || "#000000";
      ctx.fillRect(
        box.x * canvas.width,
        box.y * canvas.height,
        box.w * canvas.width,
        box.h * canvas.height
      );
      ctx.restore();
    }

    const shouldWatermarkPage =
      watermarkConfig?.enabled &&
      watermarkConfig?.text &&
      (watermarkConfig.pages !== "current" || p === currentPage);

    if (shouldWatermarkPage) {
      ctx.save();
      ctx.globalAlpha = watermarkConfig.opacity ?? 0.16;
      ctx.fillStyle = watermarkConfig.color || "#0f172a";
      ctx.font = `700 ${Math.round(
        (watermarkConfig.fontSize || 42) * (dpi / 72)
      )}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      if (watermarkConfig.layout === "header") {
        ctx.fillText(
          watermarkConfig.text,
          canvas.width / 2,
          canvas.height * 0.04
        );
      } else {
        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(-Math.PI / 4);
        ctx.fillText(watermarkConfig.text, 0, 0);
      }
      ctx.restore();
    }

    const blob = await new Promise((resolve, reject) =>
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("Canvas flattening failed."))),
        "image/jpeg",
        jpegQuality
      )
    );
    throwIfAborted(signal);
    const imgBytes = new Uint8Array(await blob.arrayBuffer());
    const embedded = await outPdf.embedJpg(imgBytes);

    const baseViewport = page.getViewport({ scale: 1 });
    const outPage = outPdf.addPage([baseViewport.width, baseViewport.height]);
    outPage.drawImage(embedded, {
      x: 0,
      y: 0,
      width: baseViewport.width,
      height: baseViewport.height,
    });

    canvas.width = 0;
    canvas.height = 0;
    page.cleanup();

    onProgress?.(p, pdfDoc.numPages);
  }

  throwIfAborted(signal);
  return { bytes: await outPdf.save(), redactedPages };
}

function renderFormattedText(text) {
  if (!text) return null;
  const lines = text.split("\n");

  return (
    <div className="space-y-1 text-slate-700">
      {lines.map((line, lineIdx) => {
        const isBullet = /^\s*[-*]\s+/.test(line);
        const cleanLine = line.replace(/^\s*[-*]\s+/, "");
        const parts = cleanLine.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g);

        const renderedInline = parts.map((part, i) => {
          if (/^\*\*[^*]+\*\*$/.test(part)) {
            return (
              <strong key={i} className="font-semibold text-slate-900">
                {part.slice(2, -2)}
              </strong>
            );
          }
          if (/^\*[^*]+\*$/.test(part)) {
            return (
              <em key={i} className="italic">
                {part.slice(1, -1)}
              </em>
            );
          }
          return <React.Fragment key={i}>{part}</React.Fragment>;
        });

        if (isBullet) {
          return (
            <div key={lineIdx} className="flex items-start gap-1.5 pl-1">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-slate-500" />
              <span>{renderedInline}</span>
            </div>
          );
        }

        return (
          <p key={lineIdx} className="break-words">
            {renderedInline || "\u00A0"}
          </p>
        );
      })}
    </div>
  );
}

export default function PdfViewer({
  fileUrl,
  initialFile = null,
  ocrPages = [],
  ocrFullText = "",
  redactedTerms = [],
  onFileSelect,
  isPro = false,
  requireProForRedaction = true,
  maxSizeBytes = 25 * 1024 * 1024,
  freeLimits = DEFAULT_FREE_QUOTAS,
  usedPdfExportsCount = 0,
  onQuotaExceeded,
  onNoteCreated,
  onPdfExported,
  onOperationComplete,
  apiBaseUrl = "",
  authToken = "",
  redemptionToken = "",
  itemisedAmountCents = 1999,
  itemisedCurrency = "ZAR",
  onRequestItemizedCheckout,
  onConsumeRedemptionToken,
  defaultUseServerEditExport = true,
}) {
  const fileInputRef = useRef(null);
  const replacementImageInputRef = useRef(null);
  const noteTextareaRef = useRef(null);
  const dragDepthRef = useRef(0);
  const canvasRef = useRef(null);
  const textLayerRef = useRef(null);
  const pageStageRef = useRef(null);
  const renderTaskRef = useRef(null);
  const renderSeqRef = useRef(0);
  const lastInitialFileRef = useRef(null);
  const pdfDocRef = useRef(null);
  const exportJobRef = useRef({ id: 0, kind: null, controller: null });
  const progressClearTimeoutRef = useRef(null);

  const [pdfDoc, setPdfDoc] = useState(null);
  const [sourceBytes, setSourceBytes] = useState(null);
  const [fileName, setFileName] = useState("");
  const [pageNum, setPageNum] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [scale, setScale] = useState(1.2);
  const [rotation, setRotation] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(null);
  const [isDragging, setIsDragging] = useState(false);
  const [error, setError] = useState("");

  // OCR search & text state
  const [ocrSearchQuery, setOcrSearchQuery] = useState("");
  const [showFullOcrText, setShowFullOcrText] = useState(false);

  // Highlighting state
  const [highlightMode, setHighlightMode] = useState(false);
  const [highlightColor, setHighlightColor] = useState("yellow");
  const [highlightsByPage, setHighlightsByPage] = useState({});
  const [draftBox, setDraftBox] = useState(null);

  // Burn-in Redaction & Watermark state
  const [redactMode, setRedactMode] = useState(false);
  const [redactionFill, setRedactionFill] = useState("#000000");
  const [redactionLabel, setRedactionLabel] = useState("REDACTED");
  const [redactionsByPage, setRedactionsByPage] = useState({});
  const [draftRedaction, setDraftRedaction] = useState(null);
  const [stripMetadataOnRedact, setStripMetadataOnRedact] = useState(false);
  const [watermarkConfig, setWatermarkConfig] = useState({
    enabled: false,
    text: "CONFIDENTIAL",
    layout: "diagonal",
    opacity: 0.16,
    fontSize: 42,
    color: "#0f172a",
    pages: "all",
  });

  // Tier 3 In-Document Text & Image Editing state
  const [editTool, setEditTool] = useState("none"); // "none" | "text" | "image"
  const [textEditsByPage, setTextEditsByPage] = useState({});
  const [imageReplacementsByPage, setImageReplacementsByPage] = useState({});
  const [draftEditBox, setDraftEditBox] = useState(null);
  const [pendingEditBox, setPendingEditBox] = useState(null);
  const [pendingTextValue, setPendingTextValue] = useState("");
  const [editFontSize, setEditFontSize] = useState(12);
  const [editTextColor, setEditTextColor] = useState("#0f172a");
  const [editModeType, setEditModeType] = useState("overlay"); // "overlay" | "reflow"
  const [useServerEditExport, setUseServerEditExport] = useState(
    Boolean(defaultUseServerEditExport)
  );

  // Tier 1 Note-Taking & Comments state
  const [notesPanelOpen, setNotesPanelOpen] = useState(true);
  const [notesByPage, setNotesByPage] = useState({});
  const [activeNoteTarget, setActiveNoteTarget] = useState({
    type: "page",
    highlightId: null,
    noteId: null,
  });
  const [noteDraftText, setNoteDraftText] = useState("");

  useEffect(() => {
    return () => {
      exportJobRef.current.controller?.abort(
        new DOMException("Component unmounted.", "AbortError")
      );
      if (progressClearTimeoutRef.current) {
        clearTimeout(progressClearTimeoutRef.current);
      }
      if (pdfDocRef.current && typeof pdfDocRef.current.destroy === "function") {
        pdfDocRef.current.destroy().catch(() => {});
        pdfDocRef.current = null;
      }
    };
  }, []);

  const beginExportJob = useCallback((kind, timeoutMs = 45000) => {
    if (exportJobRef.current.controller) {
      exportJobRef.current.controller.abort(
        new DOMException("Superseded by a newer export.", "AbortError")
      );
    }
    if (progressClearTimeoutRef.current) {
      clearTimeout(progressClearTimeoutRef.current);
      progressClearTimeoutRef.current = null;
    }

    const id = exportJobRef.current.id + 1;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {
      controller.abort(new DOMException("Export timed out.", "TimeoutError"));
    }, timeoutMs);

    exportJobRef.current = { id, kind, controller };

    return {
      jobId: id,
      signal: controller.signal,
      isCurrent: () => exportJobRef.current.id === id,
      release: () => {
        clearTimeout(timeoutId);
        if (exportJobRef.current.id === id) {
          exportJobRef.current = { id, kind: null, controller: null };
        }
      },
    };
  }, []);

  const maxNotes = freeLimits?.maxNotes ?? DEFAULT_FREE_QUOTAS.maxNotes;
  const maxPdfExports =
    freeLimits?.maxPdfExports ?? DEFAULT_FREE_QUOTAS.maxPdfExports;

  const currentPageHighlights = highlightsByPage[pageNum] || [];
  const currentPageRedactions = redactionsByPage[pageNum] || [];
  const currentPageTextEdits = textEditsByPage[pageNum] || [];
  const currentPageImageEdits = imageReplacementsByPage[pageNum] || [];
  const currentPageNotes = notesByPage[pageNum] || [];
  const activeColorStyle = COLOR_MAP[highlightColor] || HIGHLIGHT_COLORS[0];

  const totalHighlightsCount = Object.values(highlightsByPage).reduce(
    (acc, arr) => acc + (arr?.length || 0),
    0
  );

  const totalRedactionsCount = Object.values(redactionsByPage).reduce(
    (acc, arr) => acc + (arr?.length || 0),
    0
  );

  const totalTextEditsCount = Object.values(textEditsByPage).reduce(
    (acc, arr) => acc + (arr?.length || 0),
    0
  );

  const totalImageEditsCount = Object.values(imageReplacementsByPage).reduce(
    (acc, arr) => acc + (arr?.length || 0),
    0
  );

  const totalInDocEditsCount = totalTextEditsCount + totalImageEditsCount;

  const totalNotesCount = Object.values(notesByPage).reduce(
    (acc, arr) => acc + (arr?.length || 0),
    0
  );

  const isEditingExistingNote = Boolean(activeNoteTarget.noteId);
  const noteQuotaExceeded =
    !isPro && !isEditingExistingNote && totalNotesCount >= maxNotes;
  const exportQuotaExceeded = !isPro && usedPdfExportsCount >= maxPdfExports;
  const hasValidItemisedToken = Boolean(String(redemptionToken || "").trim());
  const canUseRedactionPro =
    isPro || !requireProForRedaction || hasValidItemisedToken;
  const activeRotation = (((rotation % 360) + 360) % 360);

  const ocrMatches = React.useMemo(() => {
    const q = ocrSearchQuery.trim().toLowerCase();
    if (!q || !Array.isArray(ocrPages) || ocrPages.length === 0) return [];

    return ocrPages
      .filter((p) => (p.text || "").toLowerCase().includes(q))
      .map((p) => {
        const lower = p.text.toLowerCase();
        const idx = lower.indexOf(q);
        const start = Math.max(0, idx - 45);
        const end = Math.min(p.text.length, idx + q.length + 45);
        return {
          pageNumber: p.pageNumber,
          snippet: `${start > 0 ? "..." : ""}${p.text.slice(start, end)}${
            end < p.text.length ? "..." : ""
          }`,
        };
      });
  }, [ocrPages, ocrSearchQuery]);

  const triggerQuotaExceeded = useCallback(
    (action, currentCount, limit) => {
      onQuotaExceeded?.({
        action,
        tier: isPro ? "pro" : "free",
        currentCount,
        limit,
        fileName,
        pageNum,
      });
    },
    [onQuotaExceeded, isPro, fileName, pageNum]
  );

  const triggerItemisedCheckout = useCallback(
    (operation, feature, serverPayload = null) => {
      const detail = {
        action: operation,
        feature,
        tier: isPro ? "pro" : "free",
        amountCents: serverPayload?.amountCents ?? itemisedAmountCents,
        currency: serverPayload?.currency ?? itemisedCurrency,
        operation: serverPayload?.operation ?? operation,
        fileName,
        pageNum,
      };
      if (typeof onRequestItemizedCheckout === "function") {
        onRequestItemizedCheckout(detail);
      } else {
        onQuotaExceeded?.(detail);
      }
    },
    [
      fileName,
      isPro,
      itemisedAmountCents,
      itemisedCurrency,
      onQuotaExceeded,
      onRequestItemizedCheckout,
      pageNum,
    ]
  );

  const triggerRedactionPaywall = useCallback(
    (feature = "burn_in_redaction") => {
      triggerItemisedCheckout("redact_watermark", feature);
    },
    [triggerItemisedCheckout]
  );

  const triggerInDocEditPaywall = useCallback(
    (feature = "in_doc_edit") => {
      triggerItemisedCheckout("pdf_to_office", feature);
    },
    [triggerItemisedCheckout]
  );

  useEffect(() => {
    const onWindowDragOver = (e) => {
      e.preventDefault();
    };
    const onWindowDrop = (e) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setIsDragging(false);
    };

    window.addEventListener("dragover", onWindowDragOver);
    window.addEventListener("drop", onWindowDrop);
    return () => {
      window.removeEventListener("dragover", onWindowDragOver);
      window.removeEventListener("drop", onWindowDrop);
    };
  }, []);

  const openDocument = useCallback(async (source, label = "document.pdf") => {
    setError("");
    setIsLoading(true);
    try {
      if (renderTaskRef.current) {
        renderTaskRef.current.cancel();
        renderTaskRef.current = null;
      }

      if (pdfDocRef.current && typeof pdfDocRef.current.destroy === "function") {
        await pdfDocRef.current.destroy().catch(() => {});
        pdfDocRef.current = null;
      }

      let bytesForPdfLib = null;
      let pdfJsInput = source;

      if (source instanceof Uint8Array) {
        bytesForPdfLib = new Uint8Array(source.slice());
        pdfJsInput = { data: new Uint8Array(source.slice()) };
      } else if (source instanceof ArrayBuffer) {
        const copy = source.slice(0);
        bytesForPdfLib = new Uint8Array(copy);
        pdfJsInput = { data: new Uint8Array(copy.slice(0)) };
      } else if (typeof source === "string") {
        const res = await fetch(source);
        if (!res.ok) {
          throw new Error(`Failed to fetch PDF (${res.status}).`);
        }
        const buf = await res.arrayBuffer();
        bytesForPdfLib = new Uint8Array(buf.slice(0));
        pdfJsInput = { data: new Uint8Array(buf.slice(0)) };
      }

      const loadingTask = pdfjsLib.getDocument(pdfJsInput);
      const doc = await loadingTask.promise;

      const imported = await importAnnotationsFromPdfJs(doc);

      pdfDocRef.current = doc;
      setSourceBytes(bytesForPdfLib);
      setPdfDoc(doc);
      setNumPages(doc.numPages);
      setPageNum(1);
      setRotation(0);
      setHighlightsByPage(imported.highlightsByPage || {});
      setRedactionsByPage({});
      setTextEditsByPage({});
      setImageReplacementsByPage({});
      setEditTool("none");
      setPendingEditBox(null);
      setNotesByPage(imported.notesByPage || {});
      setActiveNoteTarget({ type: "page", highlightId: null, noteId: null });
      setNoteDraftText("");
      setDraftBox(null);
      setDraftRedaction(null);
      setDraftEditBox(null);
      setFileName(label);
    } catch (err) {
      if (err?.name !== "RenderingCancelledException") {
        setError(
          err?.message ||
            "Unable to load PDF. The file may be corrupted or encrypted."
        );
      }
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!fileUrl) return;
    lastInitialFileRef.current = null;
    openDocument(fileUrl, fileUrl.split("/").pop() || "document.pdf");
  }, [fileUrl, openDocument]);

  const handleIncomingFile = useCallback(
    async (file) => {
      setError("");
      if (!file) return;

      if (!isPdfFile(file)) {
        setError("Only PDF files (.pdf) are supported.");
        return;
      }

      if (maxSizeBytes && file.size > maxSizeBytes) {
        const mb = (maxSizeBytes / (1024 * 1024)).toFixed(0);
        setError(`PDF exceeds the ${mb} MB size limit.`);
        return;
      }

      onFileSelect?.(file);

      try {
        const arrayBuffer = await file.arrayBuffer();
        const bytesCopy = new Uint8Array(arrayBuffer.slice(0));
        await openDocument(bytesCopy, file.name);
      } catch (err) {
        setError(err?.message || "Failed to read PDF file.");
      }
    },
    [maxSizeBytes, onFileSelect, openDocument]
  );

  useEffect(() => {
    if (!initialFile) return;
    if (lastInitialFileRef.current === initialFile) return;
    lastInitialFileRef.current = initialFile;
    handleIncomingFile(initialFile);
  }, [initialFile, handleIncomingFile]);

  useEffect(() => {
    if (!pdfDoc || !canvasRef.current) return;

    const seq = ++renderSeqRef.current;
    let cancelled = false;

    const renderPage = async () => {
      try {
        if (renderTaskRef.current) {
          renderTaskRef.current.cancel();
          renderTaskRef.current = null;
        }

        const page = await pdfDoc.getPage(pageNum);
        if (cancelled || seq !== renderSeqRef.current) return;

        const viewport = page.getViewport({ scale, rotation });
        const canvas = canvasRef.current;
        if (!canvas) return;

        const ctx = canvas.getContext("2d");
        if (!ctx) {
          page.cleanup();
          throw new Error("Could not initialize 2D canvas context.");
        }

        const outputScale = window.devicePixelRatio || 1;
        const displayWidth = Math.floor(viewport.width);
        const displayHeight = Math.floor(viewport.height);

        canvas.width = Math.floor(viewport.width * outputScale);
        canvas.height = Math.floor(viewport.height * outputScale);
        canvas.style.width = `${displayWidth}px`;
        canvas.style.height = `${displayHeight}px`;

        const textLayerEl = textLayerRef.current;
        if (textLayerEl) {
          textLayerEl.innerHTML = "";
          textLayerEl.style.width = `${displayWidth}px`;
          textLayerEl.style.height = `${displayHeight}px`;
          textLayerEl.style.setProperty("--scale-factor", `${scale}`);
        }

        const transform =
          outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null;

        const task = page.render({
          canvasContext: ctx,
          viewport,
          transform,
        });
        renderTaskRef.current = task;

        await task.promise;
        if (cancelled || seq !== renderSeqRef.current) return;
        renderTaskRef.current = null;

        if (textLayerEl && typeof page.getTextContent === "function") {
          const textContent = await page.getTextContent();
          if (cancelled || seq !== renderSeqRef.current) return;

          for (const item of textContent.items || []) {
            if (!("str" in item) || !item.str) continue;
            const tx = pdfjsLib.Util.transform(
              viewport.transform,
              item.transform
            );
            const fontHeight = Math.hypot(tx[2], tx[3]) || 12;
            const span = document.createElement("span");
            span.textContent = item.str;
            span.style.position = "absolute";
            span.style.left = `${tx[4]}px`;
            span.style.top = `${tx[5] - fontHeight}px`;
            span.style.fontSize = `${fontHeight}px`;
            span.style.fontFamily = "sans-serif";
            span.style.lineHeight = "1";
            span.style.whiteSpace = "pre";
            span.style.transformOrigin = "0% 0%";
            span.style.color = "transparent";
            span.style.cursor = "text";
            textLayerEl.appendChild(span);
          }
        }
      } catch (err) {
        if (err?.name !== "RenderingCancelledException" && !cancelled) {
          setError(err?.message || "Failed to render PDF page.");
        }
      }
    };

    renderPage();

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        renderTaskRef.current.cancel();
        renderTaskRef.current = null;
      }
    };
  }, [pdfDoc, pageNum, scale, rotation]);

  const applyRolePreset = (presetId) => {
    const preset = REDACTION_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;

    setHighlightMode(false);
    setEditTool("none");
    setDraftBox(null);
    setDraftEditBox(null);
    setRedactMode(true);
    setRedactionFill(preset.fill);
    setRedactionLabel(preset.labelText);
    setStripMetadataOnRedact(preset.stripMetadata);
    setWatermarkConfig((prev) => ({
      ...prev,
      ...preset.watermark,
      pages: preset.watermark.pages || "all",
    }));

    if (preset.id === "blind_cv") {
      setRedactionsByPage((prev) => ({
        ...prev,
        [pageNum]: [
          ...(prev[pageNum] || []),
          {
            id: `${Date.now()}-${pageNum}-cv-hdr`,
            x: 0.04,
            y: 0.03,
            w: 0.92,
            h: 0.14,
            fill: "#ffffff",
            label: "CANDIDATE REDACTED",
          },
        ],
      }));
    }
  };

  const handleToggleRedactMode = () => {
    if (!canUseRedactionPro) {
      triggerRedactionPaywall("burn_in_redaction");
      return;
    }
    setRedactMode((prev) => {
      const next = !prev;
      if (next) {
        setHighlightMode(false);
        setEditTool("none");
        setDraftBox(null);
        setDraftEditBox(null);
      }
      return next;
    });
  };

  const handleSelectEditTool = (tool) => {
    if (!isPro && !hasValidItemisedToken) {
      triggerInDocEditPaywall(tool === "image" ? "replace_image" : "edit_text");
      return;
    }
    setEditTool((prev) => (prev === tool ? "none" : tool));
    setHighlightMode(false);
    setRedactMode(false);
    setDraftBox(null);
    setDraftRedaction(null);
    setDraftEditBox(null);
    setPendingEditBox(null);
  };

  const handleApplyRolePresetGated = (presetId) => {
    if (!canUseRedactionPro) {
      triggerRedactionPaywall(`preset_${presetId}`);
      return;
    }
    applyRolePreset(presetId);
  };

  const removeRedactionBox = (boxId) => {
    setRedactionsByPage((prev) => {
      const list = prev[pageNum] || [];
      const filtered = list.filter((b) => b.id !== boxId);
      const next = { ...prev };
      if (filtered.length === 0) delete next[pageNum];
      else next[pageNum] = filtered;
      return next;
    });
  };

  const removeTextEdit = (editId) => {
    setTextEditsByPage((prev) => {
      const list = prev[pageNum] || [];
      const filtered = list.filter((item) => item.id !== editId);
      const next = { ...prev };
      if (filtered.length === 0) delete next[pageNum];
      else next[pageNum] = filtered;
      return next;
    });
  };

  const removeImageReplacement = (imgId) => {
    setImageReplacementsByPage((prev) => {
      const list = prev[pageNum] || [];
      const filtered = list.filter((item) => item.id !== imgId);
      const next = { ...prev };
      if (filtered.length === 0) delete next[pageNum];
      else next[pageNum] = filtered;
      return next;
    });
  };

  const addHighlightsToCurrentPage = useCallback(
    (rects, color = highlightColor) => {
      if (!rects || rects.length === 0) return;
      const entries = rects.map((r, idx) => {
        const normalized = normalizeBoxForPageRotation(r, activeRotation);
        return {
          id: `${Date.now()}-${pageNum}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
          color,
          x: normalized.x,
          y: normalized.y,
          w: normalized.w,
          h: normalized.h,
        };
      });
      setHighlightsByPage((prev) => ({
        ...prev,
        [pageNum]: [...(prev[pageNum] || []), ...entries],
      }));
    },
    [activeRotation, highlightColor, pageNum]
  );

  const removeNotesForHighlightIds = (targetPage, removedIds) => {
    if (!removedIds || removedIds.length === 0) return;
    const removedSet = new Set(removedIds);
    setNotesByPage((prev) => {
      const list = prev[targetPage] || [];
      const filtered = list.filter(
        (n) => !(n.targetType === "highlight" && removedSet.has(n.highlightId))
      );
      if (filtered.length === list.length) return prev;
      const next = { ...prev };
      if (filtered.length === 0) delete next[targetPage];
      else next[targetPage] = filtered;
      return next;
    });
  };

  const handleUndoHighlight = () => {
    const list = currentPageHighlights;
    if (list.length === 0) return;
    const removed = list[list.length - 1];

    setHighlightsByPage((prev) => ({
      ...prev,
      [pageNum]: list.slice(0, -1),
    }));
    removeNotesForHighlightIds(pageNum, [removed.id]);
  };

  const handleClearPageHighlights = () => {
    if (currentPageHighlights.length === 0) return;
    const removedIds = currentPageHighlights.map((h) => h.id);

    setHighlightsByPage((prev) => {
      const next = { ...prev };
      delete next[pageNum];
      return next;
    });
    removeNotesForHighlightIds(pageNum, removedIds);
  };

  const handlePointerDownStage = (e) => {
    if (!pageStageRef.current) return;
    const rect = pageStageRef.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));

    if (redactMode) {
      setDraftRedaction({ startX: x, startY: y, x, y, w: 0, h: 0 });
      return;
    }

    if (editTool !== "none") {
      setDraftEditBox({ startX: x, startY: y, x, y, w: 0, h: 0 });
      return;
    }

    if (highlightMode) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        const rects = Array.from(range.getClientRects())
          .filter((r) => r.width > 2 && r.height > 2)
          .map((r) => ({
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            height: r.height,
          }));
        const merged = mergeHorizontalBoxes(rects, rect);
        if (merged.length > 0) {
          addHighlightsToCurrentPage(merged, highlightColor);
          sel.removeAllRanges();
          return;
        }
      }
      setDraftBox({ startX: x, startY: y, x, y, w: 0, h: 0 });
    }
  };

  const handlePointerMoveStage = (e) => {
    if (!pageStageRef.current) return;
    const rect = pageStageRef.current.getBoundingClientRect();
    const curX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const curY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));

    if (draftRedaction) {
      setDraftRedaction((prev) => ({
        ...prev,
        x: Math.min(prev.startX, curX),
        y: Math.min(prev.startY, curY),
        w: Math.abs(curX - prev.startX),
        h: Math.abs(curY - prev.startY),
      }));
      return;
    }

    if (draftEditBox) {
      setDraftEditBox((prev) => ({
        ...prev,
        x: Math.min(prev.startX, curX),
        y: Math.min(prev.startY, curY),
        w: Math.abs(curX - prev.startX),
        h: Math.abs(curY - prev.startY),
      }));
      return;
    }

    if (draftBox) {
      setDraftBox((prev) => ({
        ...prev,
        x: Math.min(prev.startX, curX),
        y: Math.min(prev.startY, curY),
        w: Math.abs(curX - prev.startX),
        h: Math.abs(curY - prev.startY),
      }));
    }
  };

  const handlePointerUpStage = () => {
    if (draftRedaction) {
      if (draftRedaction.w > 0.01 && draftRedaction.h > 0.01) {
        const normalized = normalizeBoxForPageRotation(
          draftRedaction,
          activeRotation
        );
        setRedactionsByPage((prev) => ({
          ...prev,
          [pageNum]: [
            ...(prev[pageNum] || []),
            {
              id: `${Date.now()}-${pageNum}-${Math.random().toString(36).slice(2, 7)}`,
              x: normalized.x,
              y: normalized.y,
              w: normalized.w,
              h: normalized.h,
              fill: redactionFill,
              label: redactionLabel,
            },
          ],
        }));
      }
      setDraftRedaction(null);
      return;
    }

    if (draftEditBox) {
      if (draftEditBox.w > 0.015 && draftEditBox.h > 0.012) {
        const box = {
          pageNum,
          x: draftEditBox.x,
          y: draftEditBox.y,
          w: draftEditBox.w,
          h: draftEditBox.h,
          viewerRotation: activeRotation,
        };
        if (editTool === "image") {
          setPendingEditBox(box);
          replacementImageInputRef.current?.click();
        } else if (editTool === "text") {
          setPendingEditBox(box);
          setPendingTextValue("");
        }
      }
      setDraftEditBox(null);
      return;
    }

    if (draftBox) {
      if (draftBox.w > 0.01 && draftBox.h > 0.01) {
        addHighlightsToCurrentPage(
          [
            {
              x: draftBox.x,
              y: draftBox.y,
              w: draftBox.w,
              h: draftBox.h,
            },
          ],
          highlightColor
        );
      }
      setDraftBox(null);
    }
  };

  const handleReplacementImagePicked = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !pendingEditBox) return;

    const bytes = new Uint8Array(await file.arrayBuffer());
    const targetPage = pendingEditBox.pageNum;
    setImageReplacementsByPage((prev) => ({
      ...prev,
      [targetPage]: [
        ...(prev[targetPage] || []),
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          x: pendingEditBox.x,
          y: pendingEditBox.y,
          w: pendingEditBox.w,
          h: pendingEditBox.h,
          viewerRotation: pendingEditBox.viewerRotation,
          bytes,
          mimeType: file.type || "image/png",
          bgFill: "#ffffff",
        },
      ],
    }));
    setPendingEditBox(null);
  };

  const handleCommitPendingTextEdit = (e) => {
    e?.preventDefault();
    if (!pendingEditBox) return;
    const trimmed = pendingTextValue.trim();
    if (trimmed) {
      const targetPage = pendingEditBox.pageNum;
      setTextEditsByPage((prev) => ({
        ...prev,
        [targetPage]: [
          ...(prev[targetPage] || []),
          {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            x: pendingEditBox.x,
            y: pendingEditBox.y,
            w: pendingEditBox.w,
            h: pendingEditBox.h,
            viewerRotation: pendingEditBox.viewerRotation,
            text: trimmed,
            fontSize: editFontSize,
            color: editTextColor,
            bgFill: "#ffffff",
            mode: editModeType,
          },
        ],
      }));
    }
    setPendingEditBox(null);
    setPendingTextValue("");
  };

  const focusNotesTextarea = useCallback(() => {
    requestAnimationFrame(() => {
      noteTextareaRef.current?.focus();
    });
  }, []);

  const handleSelectHighlightForNote = (hl) => {
    setNotesPanelOpen(true);
    const existingNote = currentPageNotes.find(
      (n) => n.targetType === "highlight" && n.highlightId === hl.id
    );
    if (existingNote) {
      setActiveNoteTarget({
        type: "highlight",
        highlightId: hl.id,
        noteId: existingNote.id,
      });
      setNoteDraftText(existingNote.text);
    } else if (noteQuotaExceeded) {
      triggerQuotaExceeded("create_note", totalNotesCount, maxNotes);
    } else {
      setActiveNoteTarget({
        type: "highlight",
        highlightId: hl.id,
        noteId: null,
      });
      setNoteDraftText("");
    }
    focusNotesTextarea();
  };

  const handleStartNewPageNote = (prefillText = "") => {
    if (noteQuotaExceeded) {
      triggerQuotaExceeded("create_note", totalNotesCount, maxNotes);
      return;
    }
    setNotesPanelOpen(true);
    setActiveNoteTarget({ type: "page", highlightId: null, noteId: null });
    setNoteDraftText(prefillText);
    focusNotesTextarea();
  };

  const handleEditNote = (note) => {
    setNotesPanelOpen(true);
    setActiveNoteTarget({
      type: note.targetType,
      highlightId: note.highlightId || null,
      noteId: note.id,
    });
    setNoteDraftText(note.text);
    focusNotesTextarea();
  };

  const handleSaveNote = (e) => {
    e?.preventDefault();
    const trimmed = noteDraftText.trim();
    if (!trimmed) return;

    if (noteQuotaExceeded) {
      triggerQuotaExceeded("create_note", totalNotesCount, maxNotes);
      return;
    }

    const nowLabel = new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });

    if (activeNoteTarget.noteId) {
      setNotesByPage((prev) => {
        const list = prev[pageNum] || [];
        const updated = list.map((n) =>
          n.id === activeNoteTarget.noteId
            ? { ...n, text: trimmed, updatedAt: nowLabel }
            : n
        );
        return { ...prev, [pageNum]: updated };
      });
    } else {
      const newNote = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        targetType: activeNoteTarget.type || "page",
        highlightId:
          activeNoteTarget.type === "highlight"
            ? activeNoteTarget.highlightId
            : null,
        text: trimmed,
        updatedAt: nowLabel,
      };

      setNotesByPage((prev) => {
        const list = prev[pageNum] || [];
        return { ...prev, [pageNum]: [...list, newNote] };
      });

      onNoteCreated?.({
        note: newNote,
        pageNum,
        fileName,
        totalNotesCount: totalNotesCount + 1,
      });
    }

    setNoteDraftText("");
    setActiveNoteTarget({ type: "page", highlightId: null, noteId: null });
  };

  const handleDeleteNote = (noteId) => {
    setNotesByPage((prev) => {
      const list = prev[pageNum] || [];
      const filtered = list.filter((n) => n.id !== noteId);
      const next = { ...prev };
      if (filtered.length === 0) delete next[pageNum];
      else next[pageNum] = filtered;
      return next;
    });

    if (activeNoteTarget.noteId === noteId) {
      setActiveNoteTarget({ type: "page", highlightId: null, noteId: null });
      setNoteDraftText("");
    }
  };

  const applyFormatSnippet = (prefix, suffix = "") => {
    if (noteQuotaExceeded) {
      triggerQuotaExceeded("create_note", totalNotesCount, maxNotes);
      return;
    }
    setNoteDraftText((prev) => {
      if (!prev) return `${prefix}text${suffix}`;
      return `${prev}${
        prev.endsWith("\n") || prev.endsWith(" ") ? "" : " "
      }${prefix}text${suffix}`;
    });
  };

  const handleCancelExport = useCallback(() => {
    const active = exportJobRef.current;
    if (!active.controller) return;
    active.controller.abort(
      new DOMException("Export cancelled by user.", "AbortError")
    );
  }, []);

  const handleDownloadHighlightedPdf = async (timeoutMs = 30000) => {
    setError("");

    const canBypassFreeExportQuota = isPro || hasValidItemisedToken;
    if (!canBypassFreeExportQuota && exportQuotaExceeded) {
      triggerItemisedCheckout("export_pdf", "export_annotated_pdf");
      return;
    }

    if (!sourceBytes) {
      setError("Original PDF bytes are unavailable for export.");
      return;
    }

    const job = beginExportJob("annotated", timeoutMs);
    setIsExporting(true);
    setExportProgress({ phase: "loading", pct: 15 });

    try {
      throwIfAborted(job.signal);
      const pdfLibDoc = await PDFDocument.load(
        new Uint8Array(sourceBytes.slice())
      );
      throwIfAborted(job.signal);

      if (!job.isCurrent()) return;
      setExportProgress({ phase: "embedding", pct: 50 });

      embedStandardsAnnotations(pdfLibDoc, {
        highlightsByPage,
        notesByPage,
        author: "InkPDF",
      });
      throwIfAborted(job.signal);

      if (!job.isCurrent()) return;
      setExportProgress({ phase: "saving", pct: 80 });

      const exportedBytes = await pdfLibDoc.save();
      throwIfAborted(job.signal);

      if (!job.isCurrent()) return;
      setExportProgress({ phase: "downloading", pct: 95 });

      const blob = new Blob([exportedBytes], { type: "application/pdf" });
      const blobUrl = URL.createObjectURL(blob);

      const baseName = (fileName || "document.pdf").replace(/\.pdf$/i, "");
      const outName = `${baseName}-annotated.pdf`;
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = outName;
      document.body.appendChild(link);
      link.click();
      link.remove();

      setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);

      if (!job.isCurrent()) return;
      setExportProgress({ phase: "done", pct: 100 });

      if (redemptionToken && !isPro) {
        onConsumeRedemptionToken?.(redemptionToken, {
          status: 200,
          operation: "export_annotated_pdf",
        });
      }

      onPdfExported?.({
        fileName: outName,
        mode: "annotated_pdf",
        totalHighlightsCount,
        totalNotesCount,
      });
      onOperationComplete?.();
    } catch (err) {
      if (!job.isCurrent()) return;
      if (err?.name === "TimeoutError") {
        setError(
          `Annotated PDF export timed out after ${Math.round(timeoutMs / 1000)}s.`
        );
      } else if (err?.name === "AbortError") {
        setError("Annotated PDF export was cancelled.");
      } else {
        setError(
          err?.message ||
            "Failed to export PDF with annotations. Encrypted files may not be editable."
        );
      }
    } finally {
      const wasCurrent = job.isCurrent();
      job.release();
      if (wasCurrent) {
        setIsExporting(false);
        progressClearTimeoutRef.current = setTimeout(() => {
          setExportProgress(null);
        }, 900);
      }
    }
  };

  const handleExportEditedPdf = async (timeoutMs = 35000) => {
    setError("");

    const canExportEdited = isPro || hasValidItemisedToken;
    if (!canExportEdited) {
      triggerItemisedCheckout("pdf_to_office", "export_edited_pdf");
      return;
    }

    if (!sourceBytes) {
      setError("Original PDF bytes are unavailable for export.");
      return;
    }

    const job = beginExportJob("edited", timeoutMs);
    setIsExporting(true);
    setExportProgress({ phase: "uploading", pct: 5 });

    try {
      const baseName = (fileName || "document.pdf").replace(/\.pdf$/i, "");
      const outName = `${baseName}-edited.pdf`;
      let bytes;
      let exportMeta = { fileName: outName, mode: "in_doc_edit" };

      if (useServerEditExport) {
        const token =
          authToken ||
          (typeof window !== "undefined"
            ? window.localStorage?.getItem("inkpdf_token") || ""
            : "");

        const formData = buildEditApplyFormData({
          sourceBytes,
          fileName,
          rotation: activeRotation,
          textEditsByPage,
          imageReplacementsByPage,
        });

        const endpoint = `${apiBaseUrl.replace(/\/$/, "")}/api/edit/apply`;
        const headers = {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(redemptionToken ? { "X-Redemption-Token": redemptionToken } : {}),
        };

        const result = await postEditApplyWithProgress({
          endpoint,
          headers,
          formData,
          signal: job.signal,
          timeoutMs,
          onProgress: (p) => {
            if (job.isCurrent()) setExportProgress(p);
          },
        });

        if (!job.isCurrent()) return;

        if (
          result.status === 402 &&
          result.data?.code === "ITEMISED_PAYMENT_REQUIRED"
        ) {
          onConsumeRedemptionToken?.(redemptionToken, {
            status: 402,
            operation: "pdf_to_office",
          });
          triggerItemisedCheckout("pdf_to_office", "export_edited_pdf", result.data);
          return;
        }

        if (result.status === 403 && result.data?.code === "PRO_REQUIRED") {
          triggerInDocEditPaywall("export_edited_pdf");
          return;
        }

        if (redemptionToken && !isPro) {
          onConsumeRedemptionToken?.(redemptionToken, {
            status: result.status,
            operation: "pdf_to_office",
          });
        }

        bytes = new Uint8Array(result.buffer);
        exportMeta = { ...exportMeta, target: "server" };
      } else {
        setExportProgress({ phase: "processing", pct: 55 });
        const result = await applyInDocTextAndImageEdits(
          new Uint8Array(sourceBytes.slice()),
          { textEditsByPage, imageReplacementsByPage }
        );
        throwIfAborted(job.signal);
        bytes = result.bytes;
        setExportProgress({ phase: "done", pct: 100 });
        if (redemptionToken && !isPro) {
          onConsumeRedemptionToken?.(redemptionToken, {
            status: 200,
            operation: "pdf_to_office",
          });
        }
        exportMeta = {
          ...exportMeta,
          target: "client",
          editedPages: result.editedPages,
          textEditCount: result.textEditCount,
          reflowedStreamCount: result.reflowedStreamCount,
          imageReplacementCount: result.imageReplacementCount,
        };
      }

      const blob = new Blob([bytes], { type: "application/pdf" });
      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = outName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);

      if (!job.isCurrent()) return;
      onPdfExported?.(exportMeta);
      onOperationComplete?.();
    } catch (err) {
      if (!job.isCurrent()) return;
      if (err?.name === "TimeoutError") {
        setError(`Export timed out after ${Math.round(timeoutMs / 1000)}s.`);
      } else if (err?.name === "AbortError") {
        setError("Export was cancelled.");
      } else {
        setError(err?.message || "Failed to export edited PDF.");
      }
    } finally {
      const wasCurrent = job.isCurrent();
      job.release();
      if (wasCurrent) {
        setIsExporting(false);
        progressClearTimeoutRef.current = setTimeout(() => {
          setExportProgress(null);
        }, 900);
      }
    }
  };

  const handleExportRedactedPdf = async (timeoutMs = 45000) => {
    setError("");

    const hasRedactionOrWatermark =
      totalRedactionsCount > 0 ||
      Boolean(watermarkConfig.enabled) ||
      Boolean(stripMetadataOnRedact);

    if (hasRedactionOrWatermark && !canUseRedactionPro) {
      triggerRedactionPaywall("export_redacted_pdf");
      return;
    }

    const canBypassFreeExportQuota = isPro || hasValidItemisedToken;
    if (!canBypassFreeExportQuota && exportQuotaExceeded) {
      triggerItemisedCheckout("redact_watermark", "export_redacted_pdf");
      return;
    }

    if (!sourceBytes) {
      setError("Original PDF bytes are unavailable for redaction export.");
      return;
    }

    const job = beginExportJob("redacted", timeoutMs);
    setIsExporting(true);
    setExportProgress({ phase: "flattening", pct: 5 });

    try {
      let bytes;
      let redactedPages = [];
      let flattenedPermanent = false;
      let auditPassed = true;

      if (totalRedactionsCount > 0 && pdfDocRef.current) {
        const result = await flattenRedactedDocToPdf({
          pdfDoc: pdfDocRef.current,
          currentPage: pageNum,
          redactionsByPage,
          watermarkConfig,
          stripMetadata: stripMetadataOnRedact,
          dpi: 180,
          jpegQuality: 0.88,
          signal: job.signal,
          onProgress: (donePages, total) => {
            if (!job.isCurrent()) return;
            const pct = Math.min(
              75,
              5 + Math.round((donePages / Math.max(1, total)) * 70)
            );
            setExportProgress({ phase: "flattening", pct });
          },
        });
        throwIfAborted(job.signal);

        bytes = result.bytes;
        redactedPages = result.redactedPages;
        flattenedPermanent = true;

        setExportProgress({ phase: "verifying", pct: 85 });
        const audit = await verifyNoForbiddenTermsInBytes(
          bytes,
          redactedTerms,
          job.signal
        );
        auditPassed = audit.passed;
        if (!audit.passed) {
          throw new Error(
            `Redaction audit failed; residual text found: ${audit.hits.join(", ")}`
          );
        }
      } else {
        setExportProgress({ phase: "processing", pct: 50 });
        const result = await applyRedactionsAndWatermark(
          new Uint8Array(sourceBytes.slice()),
          {
            redactionsByPage,
            watermark: watermarkConfig,
            stripMetadata: stripMetadataOnRedact,
          }
        );
        throwIfAborted(job.signal);
        bytes = result.bytes;
        redactedPages = result.redactedPages;
      }

      setExportProgress({ phase: "downloading", pct: 96 });
      const blob = new Blob([bytes], { type: "application/pdf" });
      const blobUrl = URL.createObjectURL(blob);
      const baseName = (fileName || "document.pdf").replace(/\.pdf$/i, "");
      const outName = `${baseName}-redacted.pdf`;

      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = outName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);

      if (!job.isCurrent()) return;
      setExportProgress({ phase: "done", pct: 100 });

      if (redemptionToken && !isPro) {
        onConsumeRedemptionToken?.(redemptionToken, {
          status: 200,
          operation: "redact_watermark",
        });
      }

      onPdfExported?.({
        fileName: outName,
        mode: "redact_watermark",
        flattenedPermanent,
        auditPassed,
        redactedPages,
        totalRedactionsCount,
        watermarkEnabled: Boolean(watermarkConfig.enabled),
        metadataStripped: Boolean(stripMetadataOnRedact),
      });
      onOperationComplete?.();
    } catch (err) {
      if (!job.isCurrent()) return;
      if (err?.name === "TimeoutError") {
        setError(
          `Redaction export timed out after ${Math.round(timeoutMs / 1000)}s.`
        );
      } else if (err?.name === "AbortError") {
        setError("Redaction export was cancelled.");
      } else {
        setError(
          err?.message ||
            "Failed to export redacted PDF. Encrypted files may not be editable."
        );
      }
    } finally {
      const wasCurrent = job.isCurrent();
      job.release();
      if (wasCurrent) {
        setIsExporting(false);
        progressClearTimeoutRef.current = setTimeout(() => {
          setExportProgress(null);
        }, 900);
      }
    }
  };

  return (
    <div
      className="flex h-full flex-col bg-slate-100 text-slate-900"
      onDragEnter={(e) => {
        e.preventDefault();
        dragDepthRef.current += 1;
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setIsDragging(false);
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setIsDragging(false);
        const file = e.dataTransfer?.files?.[0];
        if (file) handleIncomingFile(file);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf,.pdf"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) handleIncomingFile(f);
        }}
      />
      <input
        ref={replacementImageInputRef}
        type="file"
        accept="image/png,image/jpeg,.png,.jpg,.jpeg"
        className="hidden"
        onChange={handleReplacementImagePicked}
      />

      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="rounded border border-slate-300 bg-white px-2.5 py-1 font-medium hover:bg-slate-50"
          >
            Open PDF
          </button>

          <button
            type="button"
            disabled={pageNum <= 1}
            onClick={() => setPageNum((p) => Math.max(1, p - 1))}
            className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40"
          >
            Prev
          </button>
          <span className="px-1 font-medium">
            {numPages ? `${pageNum} / ${numPages}` : "0 / 0"}
          </span>
          <button
            type="button"
            disabled={pageNum >= numPages}
            onClick={() => setPageNum((p) => Math.min(numPages, p + 1))}
            className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40"
          >
            Next
          </button>

          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.6, +(s - 0.15).toFixed(2)))}
            className="rounded border border-slate-300 px-2 py-1"
          >
            -
          </button>
          <span className="w-11 text-center">{Math.round(scale * 100)}%</span>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(2.5, +(s + 0.15).toFixed(2)))}
            className="rounded border border-slate-300 px-2 py-1"
          >
            +
          </button>
          <button
            type="button"
            onClick={() => setRotation((r) => (r + 90) % 360)}
            className="rounded border border-slate-300 px-2 py-1"
          >
            Rotate ({activeRotation}°)
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              setHighlightMode((m) => !m);
              setRedactMode(false);
              setEditTool("none");
            }}
            className={`rounded border px-2 py-1 font-medium ${
              highlightMode
                ? "border-amber-600 bg-amber-100 text-amber-950"
                : "border-slate-300 bg-white"
            }`}
          >
            Highlight
          </button>

          {HIGHLIGHT_COLORS.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-label={c.label}
              onClick={() => setHighlightColor(c.id)}
              className={`h-5 w-5 rounded-full border ${c.swatchClass} ${
                highlightColor === c.id ? "ring-2 ring-slate-900" : ""
              }`}
            />
          ))}

          <button
            type="button"
            onClick={handleUndoHighlight}
            disabled={currentPageHighlights.length === 0}
            className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40"
          >
            Undo
          </button>
          <button
            type="button"
            onClick={handleClearPageHighlights}
            disabled={currentPageHighlights.length === 0}
            className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40"
          >
            Clear Page
          </button>

          <button
            type="button"
            onClick={handleToggleRedactMode}
            className={`rounded border px-2 py-1 font-medium ${
              redactMode
                ? "border-slate-900 bg-slate-900 text-white"
                : "border-slate-300 bg-white"
            }`}
          >
            Redact ({totalRedactionsCount})
          </button>

          {REDACTION_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => handleApplyRolePresetGated(preset.id)}
              className="rounded border border-slate-300 bg-white px-2 py-1 hover:bg-slate-50"
            >
              {preset.label}
            </button>
          ))}

          <button
            type="button"
            onClick={() => handleSelectEditTool("text")}
            className={`rounded border px-2 py-1 font-medium ${
              editTool === "text"
                ? "border-blue-700 bg-blue-600 text-white"
                : "border-slate-300 bg-white"
            }`}
          >
            Edit Text ({totalTextEditsCount})
          </button>
          <button
            type="button"
            onClick={() => handleSelectEditTool("image")}
            className={`rounded border px-2 py-1 font-medium ${
              editTool === "image"
                ? "border-blue-700 bg-blue-600 text-white"
                : "border-slate-300 bg-white"
            }`}
          >
            Replace Image ({totalImageEditsCount})
          </button>

          <button
            type="button"
            disabled={!sourceBytes || isExporting}
            onClick={() => handleDownloadHighlightedPdf()}
            className="rounded border border-slate-300 bg-white px-2.5 py-1 font-medium disabled:opacity-40"
          >
            Export Annotated
          </button>
          <label className="flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-700">
            <input
              type="checkbox"
              checked={useServerEditExport}
              onChange={(e) => setUseServerEditExport(e.target.checked)}
              className="accent-blue-600"
            />
            Server Export
          </label>
          <button
            type="button"
            disabled={!sourceBytes || isExporting || totalInDocEditsCount === 0}
            onClick={() => handleExportEditedPdf()}
            className="rounded border border-blue-700 bg-blue-600 px-2.5 py-1 font-medium text-white disabled:opacity-40"
          >
            {isPro || hasValidItemisedToken
              ? "Export Edited"
              : "Unlock Edited (R19.99)"}
          </button>
          <button
            type="button"
            disabled={!sourceBytes || isExporting}
            onClick={() => handleExportRedactedPdf()}
            className="rounded border border-slate-900 bg-slate-900 px-2.5 py-1 font-medium text-white disabled:opacity-40"
          >
            Export Redacted
          </button>

          <button
            type="button"
            aria-expanded={notesPanelOpen}
            aria-controls="inkpdf-notes-panel"
            onClick={() => setNotesPanelOpen((open) => !open)}
            className={`rounded border px-2.5 py-1 font-medium ${
              notesPanelOpen
                ? "border-slate-800 bg-slate-800 text-white"
                : "border-slate-300 bg-white text-slate-800 hover:bg-slate-50"
            }`}
          >
            {notesPanelOpen ? "Hide Notes" : `Notes (${totalNotesCount})`}
          </button>

          {isExporting && exportProgress && (
            <div className="flex items-center gap-2 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] text-blue-950">
              <span className="whitespace-nowrap font-medium">
                {exportProgress.phase === "uploading"
                  ? `Uploading ${exportProgress.pct}%`
                  : exportProgress.phase === "loading"
                  ? `Loading PDF ${exportProgress.pct}%`
                  : exportProgress.phase === "embedding"
                  ? `Embedding notes ${exportProgress.pct}%`
                  : exportProgress.phase === "saving"
                  ? `Saving PDF ${exportProgress.pct}%`
                  : exportProgress.phase === "flattening"
                  ? `Flattening ${exportProgress.pct}%`
                  : exportProgress.phase === "verifying"
                  ? "Verifying redactions…"
                  : exportProgress.phase === "downloading"
                  ? "Preparing download…"
                  : exportProgress.phase === "processing"
                  ? "Applying edits…"
                  : "Done"}
              </span>
              <div className="h-1.5 w-20 overflow-hidden rounded-full bg-blue-200">
                <div
                  className="h-full bg-blue-600 transition-all duration-150"
                  style={{ width: `${exportProgress.pct}%` }}
                />
              </div>
              <button
                type="button"
                onClick={handleCancelExport}
                className="rounded border border-blue-300 bg-white px-1.5 py-0.5 text-[10px] font-medium text-blue-900 hover:bg-blue-100"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Inline In-Doc Text Edit Bar */}
      {pendingEditBox && editTool === "text" && (
        <form
          onSubmit={handleCommitPendingTextEdit}
          className="flex flex-wrap items-center gap-2 border-b border-blue-200 bg-blue-50 px-3 py-2 text-xs"
        >
          <span className="font-semibold text-blue-950">
            Page {pendingEditBox.pageNum} Text Edit:
          </span>
          <input
            type="text"
            value={pendingTextValue}
            onChange={(e) => setPendingTextValue(e.target.value)}
            placeholder="Replacement text..."
            autoFocus
            className="min-w-[220px] flex-1 rounded border border-blue-300 bg-white px-2 py-1"
          />
          <label className="flex items-center gap-1">
            Size
            <input
              type="number"
              min={6}
              max={72}
              value={editFontSize}
              onChange={(e) => setEditFontSize(Number(e.target.value) || 12)}
              className="w-14 rounded border border-blue-300 bg-white px-1.5 py-1"
            />
          </label>
          <input
            type="color"
            value={editTextColor}
            onChange={(e) => setEditTextColor(e.target.value)}
            className="h-6 w-8 cursor-pointer rounded border border-blue-300 bg-white"
          />
          <select
            value={editModeType}
            onChange={(e) => setEditModeType(e.target.value)}
            className="rounded border border-blue-300 bg-white px-2 py-1"
          >
            <option value="overlay">White-out + Redraw</option>
            <option value="reflow">Reflow (ASCII Tj)</option>
          </select>
          <button
            type="submit"
            className="rounded bg-blue-700 px-3 py-1 font-medium text-white"
          >
            Apply
          </button>
          <button
            type="button"
            onClick={() => {
              setPendingEditBox(null);
              setPendingTextValue("");
            }}
            className="rounded border border-slate-300 bg-white px-2 py-1"
          >
            Cancel
          </button>
        </form>
      )}

      {error && (
        <div className="border-b border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
          {error}
        </div>
      )}

      {/* Main Workspace */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* PDF Canvas Stage */}
        <div className="relative flex flex-1 items-start justify-center overflow-auto p-4">
          {isDragging && (
            <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-slate-900/30">
              <div className="rounded-lg border-2 border-dashed border-white bg-slate-900/80 px-6 py-4 text-sm font-medium text-white">
                Drop PDF to open
              </div>
            </div>
          )}

          {isLoading ? (
            <div className="mt-12 text-sm text-slate-600">Loading PDF…</div>
          ) : !pdfDoc ? (
            <div className="mt-12 rounded-lg border border-dashed border-slate-300 bg-white px-8 py-10 text-center">
              <p className="text-sm font-medium text-slate-700">
                Drop a PDF here or click Open PDF to start.
              </p>
            </div>
          ) : (
            <div
              ref={pageStageRef}
              onPointerDown={handlePointerDownStage}
              onPointerMove={handlePointerMoveStage}
              onPointerUp={handlePointerUpStage}
              className={`relative select-none bg-white shadow-lg ${
                redactMode || editTool !== "none"
                  ? "cursor-crosshair"
                  : highlightMode
                  ? "cursor-text"
                  : "cursor-default"
              }`}
            >
              <canvas ref={canvasRef} className="block" />
              <div
                ref={textLayerRef}
                className="pointer-events-none absolute inset-0 overflow-hidden"
              />

              {/* Highlights Overlay */}
              {currentPageHighlights.map((hl) => {
                const style = COLOR_MAP[hl.color] || HIGHLIGHT_COLORS[0];
                return (
                  <button
                    key={hl.id}
                    type="button"
                    onClick={() => handleSelectHighlightForNote(hl)}
                    style={{
                      left: `${hl.x * 100}%`,
                      top: `${hl.y * 100}%`,
                      width: `${hl.w * 100}%`,
                      height: `${hl.h * 100}%`,
                    }}
                    className={`absolute ${style.overlayClass} border border-transparent hover:border-slate-700`}
                    title="Click to attach or view note"
                  />
                );
              })}

              {/* Redaction Overlays */}
              {currentPageRedactions.map((box) => (
                <div
                  key={box.id}
                  style={{
                    left: `${box.x * 100}%`,
                    top: `${box.y * 100}%`,
                    width: `${box.w * 100}%`,
                    height: `${box.h * 100}%`,
                    backgroundColor: box.fill || "#000000",
                  }}
                  className="group absolute flex items-center justify-center border border-slate-700/60 text-[10px] font-bold tracking-wider text-slate-400"
                >
                  <span className="pointer-events-none">{box.label || "REDACTED"}</span>
                  <button
                    type="button"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      removeRedactionBox(box.id);
                    }}
                    aria-label="Remove redaction"
                    className="ml-1.5 rounded bg-black/75 px-1 py-0.5 text-[9px] text-white opacity-80 hover:bg-red-700 group-hover:opacity-100"
                  >
                    ×
                  </button>
                </div>
              ))}

              {/* In-Doc Text Edit Previews */}
              {currentPageTextEdits.map((edit) => (
                <div
                  key={edit.id}
                  style={{
                    left: `${edit.x * 100}%`,
                    top: `${edit.y * 100}%`,
                    width: `${edit.w * 100}%`,
                    height: `${edit.h * 100}%`,
                    color: edit.color || "#0f172a",
                    backgroundColor: edit.bgFill || "#ffffff",
                    fontSize: `${Math.max(10, (edit.fontSize || 12) * scale * 0.75)}px`,
                  }}
                  className="group absolute overflow-hidden border border-blue-500/70 px-1 leading-tight"
                >
                  <span className="pointer-events-none">{edit.text}</span>
                  <button
                    type="button"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      removeTextEdit(edit.id);
                    }}
                    aria-label="Remove text edit"
                    className="absolute top-0.5 right-0.5 rounded bg-blue-900/80 px-1 text-[9px] text-white hover:bg-red-700"
                  >
                    ×
                  </button>
                </div>
              ))}

              {/* In-Doc Image Replacement Previews */}
              {currentPageImageEdits.map((img) => (
                <div
                  key={img.id}
                  style={{
                    left: `${img.x * 100}%`,
                    top: `${img.y * 100}%`,
                    width: `${img.w * 100}%`,
                    height: `${img.h * 100}%`,
                  }}
                  className="group absolute flex items-center justify-center border border-emerald-600/80 bg-emerald-500/15 text-[10px] font-semibold text-emerald-950"
                >
                  <span className="pointer-events-none">IMG REPLACED</span>
                  <button
                    type="button"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      removeImageReplacement(img.id);
                    }}
                    aria-label="Remove image replacement"
                    className="absolute top-0.5 right-0.5 rounded bg-emerald-900/80 px-1 text-[9px] text-white hover:bg-red-700"
                  >
                    ×
                  </button>
                </div>
              ))}

              {/* Draft Boxes */}
              {draftBox && (
                <div
                  style={{
                    left: `${draftBox.x * 100}%`,
                    top: `${draftBox.y * 100}%`,
                    width: `${draftBox.w * 100}%`,
                    height: `${draftBox.h * 100}%`,
                  }}
                  className={`pointer-events-none absolute border ${activeColorStyle.draftClass}`}
                />
              )}
              {draftRedaction && (
                <div
                  style={{
                    left: `${draftRedaction.x * 100}%`,
                    top: `${draftRedaction.y * 100}%`,
                    width: `${draftRedaction.w * 100}%`,
                    height: `${draftRedaction.h * 100}%`,
                  }}
                  className="pointer-events-none absolute border border-dashed border-red-600 bg-red-500/20"
                />
              )}
              {draftEditBox && (
                <div
                  style={{
                    left: `${draftEditBox.x * 100}%`,
                    top: `${draftEditBox.y * 100}%`,
                    width: `${draftEditBox.w * 100}%`,
                    height: `${draftEditBox.h * 100}%`,
                  }}
                  className="pointer-events-none absolute border border-dashed border-blue-600 bg-blue-500/20"
                />
              )}
            </div>
          )}
        </div>

        {/* Right Side Panel: OCR Search & Notes */}
        <aside
          id="inkpdf-notes-panel"
          aria-label="OCR Search and Notes"
          inert={!notesPanelOpen ? "" : undefined}
          className={`${
            notesPanelOpen ? "flex" : "hidden"
          } w-80 shrink-0 flex-col border-l border-slate-200 bg-white text-xs`}
        >
          <div className="border-b border-slate-200 p-3">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="font-semibold text-slate-800">OCR Search</span>
              {ocrFullText && (
                <button
                  type="button"
                  onClick={() => setShowFullOcrText((v) => !v)}
                  className="text-blue-600 hover:underline"
                >
                  {showFullOcrText ? "Hide Full" : "Full Text"}
                </button>
              )}
            </div>
            <input
              type="text"
              value={ocrSearchQuery}
              onChange={(e) => setOcrSearchQuery(e.target.value)}
              placeholder="Search OCR text..."
              className="w-full rounded border border-slate-300 px-2 py-1"
            />
            {ocrMatches.length > 0 && (
              <div className="mt-2 max-h-32 space-y-1 overflow-auto">
                {ocrMatches.map((m, idx) => (
                  <button
                    key={`${m.pageNumber}-${idx}`}
                    type="button"
                    onClick={() => setPageNum(m.pageNumber)}
                    className="block w-full rounded border border-slate-200 p-1.5 text-left hover:bg-slate-50"
                  >
                    <div className="font-semibold">Page {m.pageNumber}</div>
                    <div className="text-slate-600">{m.snippet}</div>
                  </button>
                ))}
              </div>
            )}
            {showFullOcrText && ocrFullText && (
              <pre className="mt-2 max-h-40 overflow-auto rounded bg-slate-50 p-2 text-[11px] whitespace-pre-wrap">
                {ocrFullText}
              </pre>
            )}
          </div>

          <div className="flex min-h-0 flex-1 flex-col p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-semibold text-slate-800">
                Notes ({totalNotesCount}
                {!isPro ? `/${maxNotes}` : ""})
              </span>
              <button
                type="button"
                onClick={() => handleStartNewPageNote()}
                className="rounded border border-slate-300 px-2 py-0.5 font-medium hover:bg-slate-50"
              >
                + Page Note
              </button>
            </div>

            <div className="mb-2 flex gap-1">
              <button
                type="button"
                onClick={() => applyFormatSnippet("**", "**")}
                className="rounded border border-slate-200 px-1.5 py-0.5 font-bold"
              >
                B
              </button>
              <button
                type="button"
                onClick={() => applyFormatSnippet("*", "*")}
                className="rounded border border-slate-200 px-1.5 py-0.5 italic"
              >
                I
              </button>
              <button
                type="button"
                onClick={() => applyFormatSnippet("- ")}
                className="rounded border border-slate-200 px-1.5 py-0.5"
              >
                List
              </button>
            </div>

            <form onSubmit={handleSaveNote} className="mb-3 space-y-1.5">
              <textarea
                ref={noteTextareaRef}
                rows={3}
                value={noteDraftText}
                onChange={(e) => setNoteDraftText(e.target.value)}
                placeholder={
                  activeNoteTarget.type === "highlight"
                    ? "Note for selected highlight..."
                    : `Add note for page ${pageNum}...`
                }
                className="w-full rounded border border-slate-300 p-2"
              />
              <button
                type="submit"
                disabled={!noteDraftText.trim()}
                className="w-full rounded bg-slate-900 py-1.5 font-medium text-white disabled:opacity-40"
              >
                {isEditingExistingNote ? "Update Note" : "Save Note"}
              </button>
            </form>

            <div className="flex-1 space-y-2 overflow-auto">
              {currentPageNotes.map((note) => (
                <div
                  key={note.id}
                  className="rounded border border-slate-200 bg-slate-50 p-2"
                >
                  <div className="mb-1 flex items-center justify-between text-[10px] text-slate-500">
                    <span>
                      {note.targetType === "highlight" ? "Highlight Note" : "Page Note"} •{" "}
                      {note.updatedAt}
                    </span>
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleEditNote(note)}
                        className="text-blue-600 hover:underline"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteNote(note.id)}
                        className="text-red-600 hover:underline"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                  {renderFormattedText(note.text)}
                </div>
              ))}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}