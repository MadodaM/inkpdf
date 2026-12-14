import React, { useCallback, useEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";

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

function isPdfFile(file) {
  if (!file) return false;
  const hasPdfMime = file.type === "application/pdf";
  const hasPdfExt = file.name.toLowerCase().endsWith(".pdf");
  return hasPdfMime || hasPdfExt;
}

export default function PdfViewer({
  fileUrl,
  onFileSelect,
  isPro = false,
  maxSizeBytes = 25 * 1024 * 1024,
}) {
  const fileInputRef = useRef(null);
  const dragDepthRef = useRef(0);
  const canvasRef = useRef(null);
  const renderTaskRef = useRef(null);
  const renderSeqRef = useRef(0);

  const [pdfDoc, setPdfDoc] = useState(null);
  const [fileName, setFileName] = useState("");
  const [pageNum, setPageNum] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [scale, setScale] = useState(1.2);
  const [rotation, setRotation] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [error, setError] = useState("");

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

      const loadingTask =
        source instanceof Uint8Array
          ? pdfjsLib.getDocument({ data: source })
          : pdfjsLib.getDocument(source);

      const doc = await loadingTask.promise;
      setPdfDoc(doc);
      setNumPages(doc.numPages);
      setPageNum(1);
      setRotation(0);
      setFileName(label);
    } catch (err) {
      if (err?.name !== "RenderingCancelledException") {
        setError(
          err?.message || "Unable to load PDF. The file may be corrupted or encrypted."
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

        canvas.width = Math.floor(viewport.width * outputScale);
        canvas.height = Math.floor(viewport.height * outputScale);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const transform =
          outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null;

        const task = page.render({
          canvasContext: ctx,
          viewport,
          transform,
        });
        renderTaskRef.current = task;

        await task.promise;
        if (!cancelled && seq === renderSeqRef.current) {
          renderTaskRef.current = null;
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
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
            <div className="flex items-center gap-2 truncate">
              <span className="font-semibold text-slate-800 truncate">
                {fileName}
              </span>
              {isPro && (
                <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                  Pro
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
                onClick={() => setScale((s) => Math.max(0.6, +(s - 0.2).toFixed(1)))}
                className="rounded border border-slate-300 bg-white px-2 py-1 font-medium text-slate-700"
              >
                -
              </button>
              <span className="text-slate-600">{Math.round(scale * 100)}%</span>
              <button
                type="button"
                onClick={() => setScale((s) => Math.min(2.5, +(s + 0.2).toFixed(1)))}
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
                onClick={openFilePicker}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-100"
              >
                Replace PDF
              </button>
            </div>
          </div>

          <div className="flex justify-center overflow-auto rounded-lg bg-slate-100 p-4">
            <canvas
              ref={canvasRef}
              className="rounded bg-white shadow-sm"
            />
          </div>
        </div>
      ) : (
        <div className="flex min-h-[420px] flex-col items-center justify-center p-6 text-center">
          <p className="text-sm font-medium text-slate-800">
            {isLoading ? "Loading PDF..." : "Drag and drop a PDF here"}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            or choose a file from your device
          </p>
          <button
            type="button"
            disabled={isLoading}
            onClick={openFilePicker}
            className="mt-4 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            Select PDF
          </button>
        </div>
      )}

      {error && (
        <p
          role="alert"
          className="mt-2 px-4 pb-3 text-xs font-medium text-red-600"
        >
          {error}
        </p>
      )}
    </div>
  );
}