import React, { useState } from 'react';
import { ScanText, Search, Download, Copy, Check } from 'lucide-react';
import { runSearchablePdfOcr, searchOcrPages } from '../utils/pdfOcr';

const API_BASE_URL = import.meta.env.VITE_API_URL || 'https://inkpdf-api.madoda.workers.dev';

export default function PdfOcr({
  user,
  initialFile = null,
  getPdfJsDocument,
  onRequireAuth,
  onOperationComplete,
  onQuotaExceeded,
}) {
  const [file, setFile] = useState(initialFile);
  const [lang, setLang] = useState('eng');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState({ percent: 0, stage: '' });
  const [error, setError] = useState('');
  const [resultUrl, setResultUrl] = useState('');
  const [pagesText, setPagesText] = useState([]);
  const [fullText, setFullText] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [copied, setCopied] = useState(false);

  const authorizeFreeOcr = async () => {
    const token = localStorage.getItem('inkpdf_token');
    if (!token || !user) {
      onRequireAuth?.('ocr');
      return false;
    }

    const res = await fetch(`${API_BASE_URL}/api/usage/log`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ operation: 'ocr_pdf' }),
    });

    if (res.status === 429) {
      onQuotaExceeded?.();
      return false;
    }

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Failed to record OCR usage quota.');
    }

    onOperationComplete?.();
    return true;
  };

  const handleRunOcr = async () => {
    if (!file) {
      setError('Select a scanned or image-based PDF first.');
      return;
    }

    setError('');
    setCopied(false);
    if (resultUrl) {
      URL.revokeObjectURL(resultUrl);
      setResultUrl('');
    }

    try {
      const allowed = await authorizeFreeOcr();
      if (!allowed) return;

      setRunning(true);
      setProgress({ percent: 2, stage: 'Preparing PDF pages...' });

      const output = await runSearchablePdfOcr(file, {
        getPdfJsDocument,
        lang,
        scale: 2,
        skipIfTextExists: true,
        onProgress: (p) => setProgress(p),
      });

      const nextUrl = URL.createObjectURL(output.pdfBlob);
      setResultUrl(nextUrl);
      setPagesText(output.pages);
      setFullText(output.fullText);
    } catch (err) {
      setError(err?.message || 'OCR processing failed.');
    } finally {
      setRunning(false);
    }
  };

  const matches = searchOcrPages(pagesText, searchQuery);

  const handleCopyText = async () => {
    if (!fullText) return;
    await navigator.clipboard.writeText(fullText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const downloadName = file?.name
    ? `${file.name.replace(/\.pdf$/i, '')}-searchable.pdf`
    : 'searchable-document.pdf';

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="p-2 rounded-lg bg-indigo-50 text-indigo-600 border border-indigo-200">
            <ScanText className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg font-bold text-slate-900">OCR Searchable PDF (Free Tier)</h2>
            <p className="text-xs text-slate-500">
              Turns scanned PDFs into selectable, searchable text locally in your browser.
            </p>
          </div>
        </div>
        <span className="text-xs px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold">
          Free • 1 op / 3 daily
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <label className="sm:col-span-2 flex flex-col gap-1 text-xs font-semibold text-slate-700">
          <span>Scanned PDF File</span>
          <input
            type="file"
            accept="application/pdf,.pdf"
            onChange={(e) => {
              setFile(e.target.files?.[0] || null);
              setError('');
            }}
            className="block w-full text-xs text-slate-600 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border file:border-slate-200 file:bg-slate-50 file:font-semibold file:text-slate-700 hover:file:bg-slate-100"
          />
        </label>

        <label className="flex flex-col gap-1 text-xs font-semibold text-slate-700">
          <span>OCR Language</span>
          <select
            value={lang}
            onChange={(e) => setLang(e.target.value)}
            className="rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-800 bg-white"
          >
            <option value="eng">English (eng)</option>
            <option value="afr">Afrikaans (afr)</option>
            <option value="zul">Zulu (zul)</option>
            <option value="fra">French (fra)</option>
            <option value="por">Portuguese (por)</option>
          </select>
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={handleRunOcr}
          disabled={running || !file}
          className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold transition"
        >
          {running ? `Processing (${progress.percent}%)...` : 'Run OCR & Make Searchable'}
        </button>

        {resultUrl && (
          <a
            href={resultUrl}
            download={downloadName}
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition"
          >
            <Download className="w-4 h-4" />
            <span>Download Searchable PDF</span>
          </a>
        )}

        {fullText && (
          <button
            type="button"
            onClick={handleCopyText}
            className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-semibold transition"
          >
            {copied ? <Check className="w-4 h-4 text-emerald-600" /> : <Copy className="w-4 h-4" />}
            <span>{copied ? 'Copied Text' : 'Copy Extracted Text'}</span>
          </button>
        )}
      </div>

      {running && (
        <div className="space-y-1.5">
          <div className="flex justify-between text-xs text-slate-600">
            <span>{progress.stage}</span>
            <span>{progress.percent}%</span>
          </div>
          <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
            <div
              className="h-full bg-indigo-600 transition-all duration-200"
              style={{ width: `${progress.percent}%` }}
            />
          </div>
        </div>
      )}

      {error && (
        <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 font-medium">
          {error}
        </div>
      )}

      {pagesText.length > 0 && (
        <div className="pt-4 border-t border-slate-100 space-y-3">
          <div className="flex items-center gap-2">
            <Search className="w-4 h-4 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search recognized text across pages..."
              className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs text-slate-800"
            />
          </div>

          {searchQuery.trim() && (
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-slate-700">
                {matches.length} {matches.length === 1 ? 'page' : 'pages'} matched
              </div>
              {matches.map((m) => (
                <div key={m.pageNumber} className="p-2.5 rounded-lg bg-amber-50/70 border border-amber-200 text-xs">
                  <span className="font-bold text-amber-900">Page {m.pageNumber}: </span>
                  <span className="text-slate-700">{m.snippet}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}