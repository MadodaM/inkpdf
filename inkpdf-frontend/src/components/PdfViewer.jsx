import React, { useEffect, useRef, useState } from "react";

function isPdfFile(file) {
  if (!file) return false;
  const hasPdfMime = file.type === "application/pdf";
  const hasPdfExt = file.name.toLowerCase().endsWith(".pdf");
  return hasPdfMime || hasPdfExt;
}

export default function PdfViewer({
  fileUrl,
  onFileSelect,
  maxSizeBytes = 25 * 1024 * 1024,
  children,
}) {
  const fileInputRef = useRef(null);
  const dragDepthRef = useRef(0);
  const [isDragging, setIsDragging] = useState(false);
  const [dropError, setDropError] = useState("");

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

  const handleIncomingFile = (file) => {
    setDropError("");
    if (!file) return;

    if (!isPdfFile(file)) {
      setDropError("Only PDF files (.pdf) are supported.");
      return;
    }

    if (maxSizeBytes && file.size > maxSizeBytes) {
      const mb = (maxSizeBytes / (1024 * 1024)).toFixed(0);
      setDropError(`PDF exceeds the ${mb} MB size limit.`);
      return;
    }

    onFileSelect?.(file);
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
      setDropError("No file detected in drop event.");
      return;
    }

    if (droppedFiles.length > 1) {
      setDropError("Please drop a single PDF file at a time.");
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
    setDropError("");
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
          ? "border-blue-500 bg-blue-50/70"
          : "border-slate-300 bg-slate-50"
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
        <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center rounded-xl bg-blue-500/10 backdrop-blur-[1px]">
          <div className="rounded-lg border border-blue-400 bg-white px-5 py-3 text-center shadow-sm">
            <p className="text-sm font-semibold text-blue-700">
              Drop PDF to upload
            </p>
            <p className="text-xs text-slate-500">
              Release anywhere on the viewer
            </p>
          </div>
        </div>
      )}

      {fileUrl ? (
        <div className="relative h-full w-full">
          {children}
          <button
            type="button"
            onClick={openFilePicker}
            className="mt-3 inline-flex items-center rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            Replace PDF
          </button>
        </div>
      ) : (
        <div className="flex min-h-[420px] flex-col items-center justify-center p-6 text-center">
          <p className="text-sm font-medium text-slate-800">
            Drag and drop a PDF here
          </p>
          <p className="mt-1 text-xs text-slate-500">
            or choose a file from your device
          </p>
          <button
            type="button"
            onClick={openFilePicker}
            className="mt-4 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800"
          >
            Select PDF
          </button>
        </div>
      )}

      {dropError && (
        <p
          role="alert"
          className="mt-2 px-4 pb-3 text-xs font-medium text-red-600"
        >
          {dropError}
        </p>
      )}
    </div>
  );
}