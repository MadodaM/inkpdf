import React, { useCallback, useEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import { PDFDocument } from "pdf-lib";
import {
  embedStandardsAnnotations,
  importAnnotationsFromPdfJs,
} from "./pdfAnnotationsCodec";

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
  onFileSelect,
  isPro = false,
  maxSizeBytes = 25 * 1024 * 1024,
  freeLimits = DEFAULT_FREE_QUOTAS,
  usedPdfExportsCount = 0,
  onQuotaExceeded,
  onNoteCreated,
  onPdfExported,
  onOperationComplete,
}) {
  const fileInputRef = useRef(null);
  const dragDepthRef = useRef(0);
  const canvasRef = useRef(null);
  const textLayerRef = useRef(null);
  const pageStageRef = useRef(null);
  const renderTaskRef = useRef(null);
  const renderSeqRef = useRef(0);
  const lastInitialFileRef = useRef(null);

  const [pdfDoc, setPdfDoc] = useState(null);
  const [sourceBytes, setSourceBytes] = useState(null);
  const [fileName, setFileName] = useState("");
  const [pageNum, setPageNum] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [scale, setScale] = useState(1.2);
  const [rotation, setRotation] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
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

  // Tier 1 Note-Taking & Comments state
  const [notesPanelOpen, setNotesPanelOpen] = useState(true);
  const [notesByPage, setNotesByPage] = useState({});
  const [activeNoteTarget, setActiveNoteTarget] = useState({
    type: "page",
    highlightId: null,
    noteId: null,
  });
  const [noteDraftText, setNoteDraftText] = useState("");

  const maxNotes = freeLimits?.maxNotes ?? DEFAULT_FREE_QUOTAS.maxNotes;
  const maxPdfExports =
    freeLimits?.maxPdfExports ?? DEFAULT_FREE_QUOTAS.maxPdfExports;

  const currentPageHighlights = highlightsByPage[pageNum] || [];
  const currentPageNotes = notesByPage[pageNum] || [];
  const activeColorStyle = COLOR_MAP[highlightColor] || HIGHLIGHT_COLORS[0];

  const totalHighlightsCount = Object.values(highlightsByPage).reduce(
    (acc, arr) => acc + (arr?.length || 0),
    0
  );

  const totalNotesCount = Object.values(notesByPage).reduce(
    (acc, arr) => acc + (arr?.length || 0),
    0
  );

  const isEditingExistingNote = Boolean(activeNoteTarget.noteId);
  const noteQuotaExceeded =
    !isPro && !isEditingExistingNote && totalNotesCount >= maxNotes;
  const exportQuotaExceeded = !isPro && usedPdfExportsCount >= maxPdfExports;

  const currentOcrPage = Array.isArray(ocrPages)
    ? ocrPages.find((p) => p.pageNumber === pageNum)
    : null;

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

      let bytesForPdfLib = null;
      let pdfJsInput = source;

      if (source instanceof Uint8Array) {
        bytesForPdfLib = new Uint8Array(source);
        pdfJsInput = { data: new Uint8Array(source) };
      } else if (typeof source === "string") {
        const res = await fetch(source);
        if (!res.ok) {
          throw new Error(`Failed to fetch PDF (${res.status}).`);
        }
        const buf = await res.arrayBuffer();
        bytesForPdfLib = new Uint8Array(buf);
        pdfJsInput = { data: new Uint8Array(bytesForPdfLib) };
      }

      const loadingTask = pdfjsLib.getDocument(pdfJsInput);
      const doc = await loadingTask.promise;

      const imported = await importAnnotationsFromPdfJs(doc);

      setSourceBytes(bytesForPdfLib);
      setPdfDoc(doc);
      setNumPages(doc.numPages);
      setPageNum(1);
      setRotation(0);
      setHighlightsByPage(imported.highlightsByPage || {});
      setNotesByPage(imported.notesByPage || {});
      setActiveNoteTarget({ type: "page", highlightId: null, noteId: null });
      setNoteDraftText("");
      setDraftBox(null);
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

  const addHighlightsToCurrentPage = useCallback(
    (rects, color = highlightColor) => {
      if (!rects || rects.length === 0) return;
      const entries = rects.map((r, idx) => ({
        id: `${Date.now()}-${pageNum}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
        color,
        ...r,
      }));
      setHighlightsByPage((prev) => ({
        ...prev,
        [pageNum]: [...(prev[pageNum] || []), ...entries],
      }));
    },
    [highlightColor, pageNum]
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

  const handleClearAllHighlights = () => {
    setHighlightsByPage({});
    setNotesByPage((prev) => {
      const next = {};
      for (const [k, list] of Object.entries(prev)) {
        const pageOnlyNotes = (list || []).filter(
          (n) => n.targetType === "page"
        );
        if (pageOnlyNotes.length > 0) {
          next[k] = pageOnlyNotes;
        }
      }
      return next;
    });
  };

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
  };

  const handleStartNewPageNote = (prefillText = "") => {
    if (noteQuotaExceeded) {
      triggerQuotaExceeded("create_note", totalNotesCount, maxNotes);
      return;
    }
    setNotesPanelOpen(true);
    setActiveNoteTarget({ type: "page", highlightId: null, noteId: null });
    setNoteDraftText(prefillText);
  };

  const handleEditNote = (note) => {
    setNotesPanelOpen(true);
    setActiveNoteTarget({
      type: note.targetType,
      highlightId: note.highlightId || null,
      noteId: note.id,
    });
    setNoteDraftText(note.text);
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

  const handleDownloadHighlightedPdf = async () => {
    setError("");

    if (exportQuotaExceeded) {
      triggerQuotaExceeded("export_pdf", usedPdfExportsCount, maxPdfExports);
      return;
    }

    if (!sourceBytes) {
      setError("Original PDF bytes are unavailable for export.");
      return;
    }

    setIsExporting(true);
    try {
      const pdfLibDoc = await PDFDocument.load(new Uint8Array(sourceBytes));
      embedStandardsAnnotations(pdfLibDoc, {
        highlightsByPage,
        notesByPage,
        author: "InkPDF",
      });

      const exportedBytes = await pdfLibDoc.save();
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

      onPdfExported?.({
        fileName: outName,
        totalHighlightsCount,
        totalNotesCount,
      });
      onOperationComplete?.();
    } catch (err) {
      setError(
        err?.message ||
          "Failed to export PDF with annotations. Encrypted files may not be editable."
      );
    } finally {
      setIsExporting(false);
    }
  };

  const getRelativePoint = (e) => {
    const rect = pageStageRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    return {
      x: Math.min(Math.max(0, e.clientX - rect.left), rect.width),
      y: Math.min(Math.max(0, e.clientY - rect.top), rect.height),
      width: rect.width,
      height: rect.height,
    };
  };

  const handleStagePointerDown = (e) => {
    if (!highlightMode || e.button !== 0) return;
    if (e.target && e.target.tagName === "SPAN") {
      return;
    }
    const pt = getRelativePoint(e);
    if (!pt) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDraftBox({
      startX: pt.x,
      startY: pt.y,
      x: pt.x,
      y: pt.y,
      w: 0,
      h: 0,
    });
  };

  const handleStagePointerMove = (e) => {
    if (!highlightMode || !draftBox) return;
    const pt = getRelativePoint(e);
    if (!pt) return;
    setDraftBox((prev) => ({
      ...prev,
      x: Math.min(prev.startX, pt.x),
      y: Math.min(prev.startY, pt.y),
      w: Math.abs(pt.x - prev.startX),
      h: Math.abs(pt.y - prev.startY),
    }));
  };

  const handleStagePointerUp = (e) => {
    if (!highlightMode) return;

    if (draftBox) {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const rect = pageStageRef.current?.getBoundingClientRect();
      if (
        rect &&
        rect.width > 0 &&
        rect.height > 0 &&
        draftBox.w > 6 &&
        draftBox.h > 4
      ) {
        addHighlightsToCurrentPage([
          {
            x: draftBox.x / rect.width,
            y: draftBox.y / rect.height,
            w: draftBox.w / rect.width,
            h: draftBox.h / rect.height,
          },
        ]);
      }
      setDraftBox(null);
      return;
    }

    const selection = window.getSelection?.();
    const stageEl = pageStageRef.current;
    if (!selection || selection.isCollapsed || !stageEl) return;

    const range = selection.getRangeAt(0);
    if (
      !stageEl.contains(range.commonAncestorContainer) &&
      !textLayerRef.current?.contains(range.commonAncestorContainer)
    ) {
      return;
    }

    const stageRect = stageEl.getBoundingClientRect();
    if (stageRect.width === 0 || stageRect.height === 0) return;

    const clientRects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 1 && r.height > 1
    );
    const normalizedBoxes = clientRects.map((r) => ({
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      height: r.height,
    }));

    const merged = mergeHorizontalBoxes(normalizedBoxes, stageRect);
    if (merged.length > 0) {
      addHighlightsToCurrentPage(merged);
      selection.removeAllRanges();
    }
  };

  const handleDragEnter = (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = "copy";
    }
    if (!isDragging) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);

    const droppedFiles = Array.from(e.dataTransfer?.files || []);
    if (droppedFiles.length === 0) {
      setError("No file detected in drop event.");
      return;
    }

    if (droppedFiles.length > 1) {
      setError("Please drop a single PDF file at a time.");
      return;
    }

    handleIncomingFile(droppedFiles[0]);
  };

  const handleInputChange = (e) => {
    const selected = e.target.files?.[0];
    handleIncomingFile(selected);
    e.target.value = "";
  };

  const openFilePicker = () => {
    setError("");
    fileInputRef.current?.click();
  };

  const highlightNoteMap = Object.fromEntries(
    currentPageNotes
      .filter((n) => n.targetType === "highlight" && n.highlightId)
      .map((n) => [n.highlightId, n])
  );

  return (
    <div
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      aria-label="PDF viewer dropzone"
      className={`relative min-h-[420px] w-full rounded-xl border-2 border-dashed transition-colors ${
        isDragging
          ? "border-indigo-500 bg-indigo-50/70"
          : "border-slate-300 bg-white"
      }`}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf,.pdf"
        onChange={handleInputChange}
        className="hidden"
      />

      {isDragging && (
        <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center rounded-xl bg-indigo-500/10 backdrop-blur-[1px]">
          <div className="rounded-lg border border-indigo-400 bg-white px-5 py-3 text-center shadow-sm">
            <p className="text-sm font-semibold text-indigo-700">
              Drop PDF to load
            </p>
            <p className="text-xs text-slate-500">
              Release anywhere on the viewer
            </p>
          </div>
        </div>
      )}

      {pdfDoc ? (
        <div className="space-y-4 p-4">
          {/* Navigation, Zoom & Download Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
            <div className="flex items-center gap-2 truncate">
              <span className="font-semibold text-slate-800 truncate">
                {fileName}
              </span>
              {isPro ? (
                <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                  Pro
                </span>
              ) : (
                <span className="rounded-full border border-slate-200 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                  Free · Notes {totalNotesCount}/{maxNotes} · Exports{" "}
                  {usedPdfExportsCount}/{maxPdfExports}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={pageNum <= 1}
                onClick={() => setPageNum((p) => Math.max(1, p - 1))}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700 disabled:opacity-40"
              >
                Prev
              </button>
              <span className="text-slate-600">
                Page <strong>{pageNum}</strong> of <strong>{numPages}</strong>
              </span>
              <button
                type="button"
                disabled={pageNum >= numPages}
                onClick={() => setPageNum((p) => Math.min(numPages, p + 1))}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700 disabled:opacity-40"
              >
                Next
              </button>

              <button
                type="button"
                onClick={() =>
                  setScale((s) => Math.max(0.6, +(s - 0.2).toFixed(1)))
                }
                className="rounded border border-slate-300 bg-white px-2 py-1 font-medium text-slate-700"
              >
                -
              </button>
              <span className="text-slate-600">{Math.round(scale * 100)}%</span>
              <button
                type="button"
                onClick={() =>
                  setScale((s) => Math.min(2.5, +(s + 0.2).toFixed(1)))
                }
                className="rounded border border-slate-300 bg-white px-2 py-1 font-medium text-slate-700"
              >
                +
              </button>

              <button
                type="button"
                onClick={() => setRotation((r) => (r + 90) % 360)}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700"
              >
                Rotate
              </button>

              <button
                type="button"
                onClick={() => setNotesPanelOpen((o) => !o)}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-100"
              >
                {notesPanelOpen
                  ? `Hide Notes (${totalNotesCount})`
                  : `Notes (${totalNotesCount})`}
              </button>

              <button
                type="button"
                onClick={openFilePicker}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-100"
              >
                Replace PDF
              </button>

              <button
                type="button"
                disabled={!sourceBytes || isExporting}
                aria-disabled={exportQuotaExceeded}
                onClick={handleDownloadHighlightedPdf}
                className={`rounded px-3 py-1 font-semibold text-white disabled:opacity-40 ${
                  exportQuotaExceeded
                    ? "bg-amber-600 hover:bg-amber-700"
                    : "bg-indigo-600 hover:bg-indigo-700"
                }`}
              >
                {isExporting
                  ? "Exporting..."
                  : exportQuotaExceeded
                  ? "Upgrade to Export"
                  : "Download PDF"}
              </button>
            </div>
          </div>

          {/* Highlight Mode, Color Swatches & Clear Controls */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-amber-50/40 px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                aria-pressed={highlightMode}
                onClick={() => {
                  setHighlightMode((prev) => !prev);
                  setDraftBox(null);
                }}
                className={`rounded-md border px-3 py-1 font-semibold transition ${
                  highlightMode
                    ? "border-amber-500 bg-amber-400 text-slate-950 shadow-2xs"
                    : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                }`}
              >
                {highlightMode
                  ? "Highlight Mode: ON"
                  : "Highlight Mode: OFF"}
              </button>

              <div
                className="flex items-center gap-1.5 pl-1"
                role="group"
                aria-label="Highlight color"
              >
                <span className="text-slate-500">Color:</span>
                {HIGHLIGHT_COLORS.map((c) => {
                  const selected = highlightColor === c.id;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      title={c.label}
                      aria-label={c.label}
                      aria-pressed={selected}
                      onClick={() => setHighlightColor(c.id)}
                      className={`h-5 w-5 rounded-full border-2 transition ${
                        c.swatchClass
                      } ${
                        selected
                          ? "scale-110 ring-2 ring-slate-900 ring-offset-1"
                          : "opacity-75 hover:opacity-100"
                      }`}
                    />
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-slate-500">
                Page highlights: <strong>{currentPageHighlights.length}</strong>{" "}
                · Total: <strong>{totalHighlightsCount}</strong>
              </span>
              <button
                type="button"
                disabled={currentPageHighlights.length === 0}
                onClick={handleUndoHighlight}
                className="rounded border border-slate-300 bg-white px-2 py-1 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
              >
                Undo
              </button>
              <button
                type="button"
                disabled={currentPageHighlights.length === 0}
                onClick={handleClearPageHighlights}
                className="rounded border border-slate-300 bg-white px-2 py-1 font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
              >
                Clear Page
              </button>
              <button
                type="button"
                disabled={totalHighlightsCount === 0}
                onClick={handleClearAllHighlights}
                className="rounded border border-rose-200 bg-rose-50 px-2 py-1 font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-40"
              >
                Clear All
              </button>
            </div>
          </div>

          {/* OCR Search & Page Jump Bar (when OCR pages are passed in) */}
          {Array.isArray(ocrPages) && ocrPages.length > 0 && (
            <div className="rounded-lg border border-indigo-200 bg-indigo-50/40 p-3 space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-indigo-900">
                  OCR Text Index ({ocrPages.length} pages)
                </span>
                <div className="flex items-center gap-2">
                  {currentOcrPage?.text && (
                    <button
                      type="button"
                      onClick={() =>
                        handleStartNewPageNote(
                          `OCR Page ${pageNum}: ${currentOcrPage.text.slice(0, 240)}`
                        )
                      }
                      className="rounded border border-indigo-300 bg-white px-2.5 py-1 font-medium text-indigo-700 hover:bg-indigo-50"
                    >
                      Add Page OCR to Note
                    </button>
                  )}
                  {ocrFullText && (
                    <button
                      type="button"
                      onClick={() => setShowFullOcrText((v) => !v)}
                      className="rounded border border-indigo-300 bg-white px-2.5 py-1 font-medium text-indigo-700 hover:bg-indigo-50"
                    >
                      {showFullOcrText ? "Hide Full OCR Text" : "View Full OCR Text"}
                    </button>
                  )}
                </div>
              </div>

              <input
                type="text"
                value={ocrSearchQuery}
                onChange={(e) => setOcrSearchQuery(e.target.value)}
                placeholder="Search OCR text across pages and click a result to jump..."
                className="w-full rounded-md border border-indigo-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-indigo-400 focus:outline-none"
              />

              {ocrSearchQuery.trim() && (
                <div className="space-y-1 max-h-36 overflow-y-auto">
                  {ocrMatches.length === 0 ? (
                    <p className="text-slate-500">No OCR matches for "{ocrSearchQuery.trim()}".</p>
                  ) : (
                    ocrMatches.map((m) => (
                      <button
                        key={m.pageNumber}
                        type="button"
                        onClick={() => setPageNum(m.pageNumber)}
                        className="w-full text-left rounded border border-indigo-100 bg-white px-2.5 py-1.5 hover:border-indigo-300 transition"
                      >
                        <span className="font-bold text-indigo-700">
                          Jump to Page {m.pageNumber}:{" "}
                        </span>
                        <span className="text-slate-700">{m.snippet}</span>
                      </button>
                    ))
                  )}
                </div>
              )}

              {showFullOcrText && ocrFullText && (
                <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded border border-indigo-100 bg-white p-2.5 text-[11px] text-slate-700">
                  {ocrFullText}
                </pre>
              )}
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {error}
            </div>
          )}

          {/* Main Canvas + Notes Sidebar */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <div
              className={`${
                notesPanelOpen ? "lg:col-span-8" : "lg:col-span-12"
              } flex justify-center overflow-auto rounded-lg border border-slate-200 bg-slate-100 p-3`}
            >
              {isLoading ? (
                <div className="py-20 text-xs font-medium text-slate-500">
                  Rendering PDF...
                </div>
              ) : (
                <div
                  ref={pageStageRef}
                  onPointerDown={handleStagePointerDown}
                  onPointerMove={handleStagePointerMove}
                  onPointerUp={handleStagePointerUp}
                  className={`relative inline-block select-text shadow-md ${
                    highlightMode ? "cursor-crosshair" : ""
                  }`}
                >
                  <canvas ref={canvasRef} className="block bg-white" />

                  {/* Highlight Overlays */}
                  <div className="pointer-events-none absolute inset-0 z-10">
                    {currentPageHighlights.map((hl) => {
                      const styleCfg = COLOR_MAP[hl.color] || HIGHLIGHT_COLORS[0];
                      const linkedNote = highlightNoteMap[hl.id];
                      return (
                        <div
                          key={hl.id}
                          style={{
                            left: `${hl.x * 100}%`,
                            top: `${hl.y * 100}%`,
                            width: `${hl.w * 100}%`,
                            height: `${hl.h * 100}%`,
                          }}
                          className={`absolute ${styleCfg.overlayClass}`}
                        >
                          <button
                            type="button"
                            title={
                              linkedNote
                                ? `Note: ${linkedNote.text}`
                                : "Add or view note for highlight"
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              handleSelectHighlightForNote(hl);
                            }}
                            className={`pointer-events-auto absolute -right-2 -top-2 flex h-4 min-w-4 items-center justify-center rounded-full border px-1 text-[10px] font-bold shadow-2xs ${
                              linkedNote
                                ? "border-indigo-700 bg-indigo-600 text-white"
                                : "border-slate-400 bg-white text-slate-700 hover:bg-slate-100"
                            }`}
                          >
                            {linkedNote ? "!" : "+"}
                          </button>
                        </div>
                      );
                    })}

                    {draftBox && draftBox.w > 2 && draftBox.h > 2 && (
                      <div
                        style={{
                          left: `${draftBox.x}px`,
                          top: `${draftBox.y}px`,
                          width: `${draftBox.w}px`,
                          height: `${draftBox.h}px`,
                        }}
                        className={`absolute border ${activeColorStyle.draftClass}`}
                      />
                    )}
                  </div>

                  {/* Selectable Text Layer */}
                  <div
                    ref={textLayerRef}
                    className="pointer-events-auto absolute inset-0 z-20 overflow-hidden"
                  />
                </div>
              )}
            </div>

            {/* Notes & Comments Panel */}
            {notesPanelOpen && (
              <div className="lg:col-span-4 flex flex-col justify-between rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-3 text-xs">
                <div className="space-y-3">
                  <div className="flex items-center justify-between border-b border-slate-200 pb-2">
                    <span className="font-semibold text-slate-800">
                      Notes · Page {pageNum} ({currentPageNotes.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => handleStartNewPageNote("")}
                      className="rounded border border-slate-300 bg-white px-2 py-0.5 font-medium text-slate-700 hover:bg-slate-100"
                    >
                      + Page Note
                    </button>
                  </div>

                  <form onSubmit={handleSaveNote} className="space-y-2">
                    <div className="flex items-center justify-between text-[11px] text-slate-500">
                      <span>
                        {isEditingExistingNote
                          ? "Editing note"
                          : activeNoteTarget.type === "highlight"
                          ? "New highlight note"
                          : "New page note"}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => applyFormatSnippet("**", "**")}
                          className="rounded border border-slate-300 bg-white px-1.5 py-0.5 font-bold text-slate-700"
                        >
                          B
                        </button>
                        <button
                          type="button"
                          onClick={() => applyFormatSnippet("*", "*")}
                          className="rounded border border-slate-300 bg-white px-1.5 py-0.5 italic text-slate-700"
                        >
                          I
                        </button>
                        <button
                          type="button"
                          onClick={() => applyFormatSnippet("- ")}
                          className="rounded border border-slate-300 bg-white px-1.5 py-0.5 text-slate-700"
                        >
                          • List
                        </button>
                      </div>
                    </div>

                    <textarea
                      rows={3}
                      value={noteDraftText}
                      onChange={(e) => setNoteDraftText(e.target.value)}
                      placeholder="Write a note or comment (supports **bold**, *italic*, - bullets)..."
                      className="w-full rounded-md border border-slate-300 bg-white p-2 text-xs text-slate-800 focus:border-indigo-500 focus:outline-none"
                    />

                    <div className="flex items-center justify-end gap-2">
                      {(noteDraftText || isEditingExistingNote) && (
                        <button
                          type="button"
                          onClick={() => {
                            setNoteDraftText("");
                            setActiveNoteTarget({
                              type: "page",
                              highlightId: null,
                              noteId: null,
                            });
                          }}
                          className="rounded border border-slate-300 bg-white px-2.5 py-1 text-slate-600 hover:bg-slate-100"
                        >
                          Cancel
                        </button>
                      )}
                      <button
                        type="submit"
                        disabled={!noteDraftText.trim()}
                        className="rounded bg-indigo-600 px-3 py-1 font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
                      >
                        {isEditingExistingNote ? "Update Note" : "Save Note"}
                      </button>
                    </div>
                  </form>

                  <div className="space-y-2 pt-1">
                    {currentPageNotes.length === 0 ? (
                      <p className="text-slate-400 text-[11px]">
                        No notes on page {pageNum} yet.
                      </p>
                    ) : (
                      currentPageNotes.map((note) => (
                        <div
                          key={note.id}
                          className="rounded-md border border-slate-200 bg-white p-2.5 space-y-1.5"
                        >
                          <div className="flex items-center justify-between text-[10px] text-slate-400">
                            <span>
                              {note.targetType === "highlight"
                                ? "Highlight note"
                                : "Page note"}{" "}
                              {note.updatedAt ? `· ${note.updatedAt}` : ""}
                            </span>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleEditNote(note)}
                                className="font-medium text-indigo-600 hover:underline"
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteNote(note.id)}
                                className="font-medium text-rose-600 hover:underline"
                              >
                                Delete
                              </button>
                            </div>
                          </div>
                          {renderFormattedText(note.text)}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="flex min-h-[420px] flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-sm font-semibold text-slate-700">
            Drag and drop a PDF here, or choose a file
          </p>
          <p className="text-xs text-slate-500">
            Supports local PDFs, highlights, notes, and OCR searchable documents.
          </p>
          <button
            type="button"
            onClick={openFilePicker}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
          >
            Select PDF
          </button>
          {error && (
            <p className="text-xs font-medium text-rose-600">{error}</p>
          )}
        </div>
      )}
    </div>
  );
}