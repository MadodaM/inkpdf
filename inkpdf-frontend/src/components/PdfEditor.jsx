import React, { useState, useRef, useEffect } from 'react';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { PenTool, Type, Download, Undo2, Trash2 } from 'lucide-react';

function sanitizeWinAnsiText(str) {
  // Replace non-Latin1/emoji characters that StandardFonts.Helvetica cannot encode in WinAnsi
  return String(str || '').replace(/[^\u0020-\u007E\u00A0-\u00FF]/g, '').trim();
}

export default function PdfEditor({ originalPdfBytes, fileName, children }) {
  const [annotations, setAnnotations] = useState([]); // [{ id, type, xRatio, yRatio, text, content }]
  const [activeTool, setActiveTool] = useState('text'); // 'text' | 'sig'
  const [inputText, setInputText] = useState('Approved by InkPDF');
  const [signerLabel, setSignerLabel] = useState('[Signed by User]');
  const [isProcessing, setIsProcessing] = useState(false);

  const containerRef = useRef(null);

  useEffect(() => {
    setAnnotations([]);
  }, [originalPdfBytes, fileName]);

  const handleCanvasClick = (e) => {
    const container = containerRef.current;
    if (!container) return;

    const rect = container.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const clickX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const clickY = Math.max(0, Math.min(rect.height, e.clientY - rect.top));

    const content =
      activeTool === 'text'
        ? inputText.trim() || 'Approved by InkPDF'
        : signerLabel.trim() || '[Signed by User]';

    const newAnnotation = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      type: activeTool,
      xRatio: clickX / rect.width,
      yRatio: clickY / rect.height,
      content,
    };

    setAnnotations((prev) => [...prev, newAnnotation]);
  };

  const handleUndo = () => {
    setAnnotations((prev) => prev.slice(0, -1));
  };

  const handleClear = () => {
    setAnnotations([]);
  };

  const handleSaveWithAnnotations = async () => {
    if (!originalPdfBytes || isProcessing || annotations.length === 0) return;
    setIsProcessing(true);

    try {
      const pdfDoc = await PDFDocument.load(originalPdfBytes);
      const pages = pdfDoc.getPages();
      const firstPage = pages[0];
      if (!firstPage) throw new Error('PDF has no pages.');

      const { width: pageWidth, height: pageHeight } = firstPage.getSize();
      const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
      const fontSize = 14;

      for (const ann of annotations) {
        const safeText = sanitizeWinAnsiText(ann.content);
        if (!safeText) continue;

        const pdfX = Math.max(0, Math.min(pageWidth - 10, ann.xRatio * pageWidth));
        const pdfY = Math.max(
          fontSize,
          Math.min(pageHeight - fontSize, pageHeight - ann.yRatio * pageHeight)
        );

        firstPage.drawText(safeText, {
          x: pdfX,
          y: pdfY,
          size: fontSize,
          font,
          color: ann.type === 'sig' ? rgb(0.12, 0.11, 0.29) : rgb(0.1, 0.1, 0.8),
        });
      }

      const modifiedPdfBytes = await pdfDoc.save();
      const blob = new Blob([modifiedPdfBytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `stamped-${fileName || 'document.pdf'}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error('Error stamping PDF:', error);
      alert(error?.message || 'Failed to stamp annotations.');
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <div className="flex flex-col items-center w-full gap-4">
      {/* Tool Selector Toolbar */}
      <div className="flex flex-wrap items-center gap-2 sm:gap-3 w-full bg-slate-800 p-3 rounded-xl border border-slate-700 text-white">
        <button
          type="button"
          onClick={() => setActiveTool('text')}
          className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm transition ${
            activeTool === 'text' ? 'bg-indigo-600 font-semibold' : 'bg-slate-700 hover:bg-slate-600'
          }`}
        >
          <Type className="w-4 h-4" /> Add Text
        </button>

        <button
          type="button"
          onClick={() => setActiveTool('sig')}
          className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm transition ${
            activeTool === 'sig' ? 'bg-indigo-600 font-semibold' : 'bg-slate-700 hover:bg-slate-600'
          }`}
        >
          <PenTool className="w-4 h-4" /> Add Signature Stamp
        </button>

        {activeTool === 'text' ? (
          <input
            type="text"
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            className="px-3 py-1.5 bg-slate-900 border border-slate-600 rounded-lg text-sm text-white min-w-[180px]"
            placeholder="Enter annotation text..."
          />
        ) : (
          <input
            type="text"
            value={signerLabel}
            onChange={(e) => setSignerLabel(e.target.value)}
            className="px-3 py-1.5 bg-slate-900 border border-slate-600 rounded-lg text-sm text-white min-w-[180px]"
            placeholder="Signature label..."
          />
        )}

        <div className="flex items-center gap-2 ml-auto">
          <button
            type="button"
            onClick={handleUndo}
            disabled={annotations.length === 0 || isProcessing}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-40 rounded-lg text-xs font-medium transition"
            title="Undo last placement"
          >
            <Undo2 className="w-3.5 h-3.5" /> Undo
          </button>

          <button
            type="button"
            onClick={handleClear}
            disabled={annotations.length === 0 || isProcessing}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-40 rounded-lg text-xs font-medium transition"
            title="Clear all placements"
          >
            <Trash2 className="w-3.5 h-3.5" /> Clear
          </button>

          <button
            type="button"
            onClick={handleSaveWithAnnotations}
            disabled={isProcessing || annotations.length === 0 || !originalPdfBytes}
            className="flex items-center gap-2 px-4 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 rounded-lg text-sm font-semibold transition"
          >
            <Download className="w-4 h-4" />
            <span>{isProcessing ? 'Saving...' : 'Download Stamped PDF'}</span>
          </button>
        </div>
      </div>

      {/* Clickable Overlay Container */}
      <div
        ref={containerRef}
        onClick={handleCanvasClick}
        className="relative cursor-crosshair border border-slate-300 rounded-xl shadow-xl w-full min-h-[360px] bg-white overflow-hidden select-none"
      >
        {children}

        {annotations.map((ann) => (
          <div
            key={ann.id}
            style={{
              left: `${ann.xRatio * 100}%`,
              top: `${ann.yRatio * 100}%`,
            }}
            className="absolute -translate-x-2 -translate-y-2 px-2 py-1 bg-indigo-500/20 border border-indigo-500 text-indigo-950 text-xs font-mono rounded pointer-events-none shadow"
          >
            {ann.content}
          </div>
        ))}
      </div>
    </div>
  );
}