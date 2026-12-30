import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Upload, Scissors, FileText, Download, CheckCircle2, AlertCircle } from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import { extractPages } from '../utils/pdfEngine';
import { trackPdfOperation } from '../utils/usageTracker';
import ItemisedDownloadModal from './ItemisedDownloadModal.jsx';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.mjs',
  import.meta.url
).toString();

const RAW_API_BASE = (import.meta.env?.VITE_API_URL || '').trim().replace(/\/+$/, '');
const API_BASE =
  RAW_API_BASE ||
  (typeof window !== 'undefined' && window.location.hostname === 'inkpdf.co'
    ? 'https://api.inkpdf.co'
    : '');

const OPERATION = 'split';
const PENDING_ITEMISED_KEY = `inkpdf_pending_itemised_job_${OPERATION}`;
const REDEMPTION_TOKEN_KEY = `inkpdf_itemised_redemption_token_${OPERATION}`;

// Zero-dependency CRC-32 + STORE ZIP archive builder for browser PDF bundles
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBlob(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const dataBytes = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
    const checksum = crc32(dataBytes);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // STORE (no compression)
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x0021, true); // DOS date/time
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, dataBytes);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x0021, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + dataBytes.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
}

function resolveAuthToken(explicitToken) {
  if (explicitToken) return String(explicitToken);
  if (typeof window === 'undefined') return '';
  for (const key of ['inkpdf_token', 'auth_token', 'token', 'access_token']) {
    const val = window.localStorage?.getItem(key);
    if (val) return val;
  }
  return '';
}

function stripPdfExtension(name = 'document.pdf') {
  return name.replace(/\.pdf$/i, '') || 'document';
}

export default function PdfSplitter({
  initialFile = null,
  authToken: propAuthToken = '',
  tier = 'free',
  onOperationComplete,
  onQuotaExceeded,
  onRequireAuth,
  onOpenProCheckout,
}) {
  const authToken = resolveAuthToken(propAuthToken);
  const isPro = tier === 'pro';

  const [pdfBytes, setPdfBytes] = useState(null);
  const [fileName, setFileName] = useState('');
  const [totalPages, setTotalPages] = useState(0);
  const [pageRange, setPageRange] = useState('');
  const [splitMode, setSplitMode] = useState('range'); // 'range' | 'all'
  const [processing, setProcessing] = useState(false);
  const [success, setSuccess] = useState(false);
  const [actionError, setActionError] = useState('');
  const [downloadCopies, setDownloadCopies] = useState([]);
  const [redemptionToken, setRedemptionToken] = useState(() => {
    if (typeof window === 'undefined') return '';
    return window.sessionStorage?.getItem(REDEMPTION_TOKEN_KEY) || '';
  });
  const [itemisedModal, setItemisedModal] = useState({
    open: false,
    operation: OPERATION,
    artifactId: null,
    fileName: 'Extracted.pdf',
  });

  const retryGuardRef = useRef(false);
  const copiesRef = useRef([]);

  useEffect(() => {
    copiesRef.current = downloadCopies;
  }, [downloadCopies]);

  useEffect(() => {
    return () => {
      for (const item of copiesRef.current) {
        if (item?.url) URL.revokeObjectURL(item.url);
      }
    };
  }, []);

  const replaceDownloadCopies = useCallback((nextItems) => {
    setDownloadCopies((prev) => {
      for (const item of prev) {
        if (item?.url) URL.revokeObjectURL(item.url);
      }
      return nextItems;
    });
  }, []);

  const clearRedemptionToken = useCallback(() => {
    setRedemptionToken('');
    try {
      window.sessionStorage?.removeItem(REDEMPTION_TOKEN_KEY);
    } catch {
      // ignore
    }
  }, []);

  const loadPdfFile = useCallback(async (file) => {
    if (!file || file.type !== 'application/pdf') return;

    setFileName(file.name);
    setSuccess(false);
    setActionError('');

    let loadedPdf = null;
    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      setPdfBytes(bytes);

      loadedPdf = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
      setTotalPages(loadedPdf.numPages);
      setPageRange(`1-${loadedPdf.numPages}`);
    } catch (err) {
      console.error('Error loading PDF for splitting:', err);
      setActionError('Failed to load PDF.');
    } finally {
      if (loadedPdf && typeof loadedPdf.destroy === 'function') {
        await loadedPdf.destroy().catch(() => {});
      }
    }
  }, []);

  useEffect(() => {
    if (!initialFile) return;
    loadPdfFile(initialFile);
  }, [initialFile, loadPdfFile]);

  // Post-checkout return for R19.99 itemised split download
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const checkoutState = url.searchParams.get('checkout');
    if (checkoutState !== 'itemised_success' && checkoutState !== 'itemised_cancelled') {
      return;
    }

    const opFromQuery = url.searchParams.get('op');
    if (opFromQuery && opFromQuery !== OPERATION) return;

    url.searchParams.delete('checkout');
    url.searchParams.delete('op');
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);

    if (checkoutState === 'itemised_cancelled') {
      setActionError('Itemised R19.99 download checkout was cancelled.');
      return;
    }

    if (retryGuardRef.current) return;
    retryGuardRef.current = true;

    let pending = null;
    try {
      pending = JSON.parse(window.sessionStorage?.getItem(PENDING_ITEMISED_KEY) || 'null');
    } catch {
      pending = null;
    }

    const operation = pending?.operation || opFromQuery || OPERATION;
    if (operation !== OPERATION) return;

    const artifactId = pending?.artifactId || null;
    const targetName = pending?.fileName || (fileName ? `Extracted-${fileName}` : 'Extracted.pdf');

    fetch(`${API_BASE}/api/downloads/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      body: JSON.stringify({ operation, artifactId }),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (res.status === 402) {
          clearRedemptionToken();
          setItemisedModal({ open: true, operation, artifactId, fileName: targetName });
          return;
        }
        if (!res.ok) {
          throw new Error(data.error || 'Could not redeem download entitlement.');
        }

        if (data.redemptionToken) {
          setRedemptionToken(data.redemptionToken);
          try {
            window.sessionStorage?.setItem(REDEMPTION_TOKEN_KEY, data.redemptionToken);
          } catch {
            // ignore
          }
        }

        try {
          window.sessionStorage?.removeItem(PENDING_ITEMISED_KEY);
        } catch {
          // ignore
        }

        setSuccess(true);
        setActionError('');
        onOperationComplete?.();
      })
      .catch((err) => {
        setActionError(err.message || 'Unable to complete itemised download.');
      });
  }, [authToken, clearRedemptionToken, fileName, onOperationComplete]);

  const handleFileUpload = async (e) => {
    const file = e.target.files?.[0];
    await loadPdfFile(file);
    e.target.value = '';
  };

  const parseRangeString = (str, max) => {
    const indices = new Set();
    const parts = String(str || '').split(',');

    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;

      if (trimmed.includes('-')) {
        const [rawStart, rawEnd] = trimmed.split('-').map((n) => Number(n.trim()));
        if (!Number.isNaN(rawStart) && !Number.isNaN(rawEnd)) {
          const start = Math.min(rawStart, rawEnd);
          const end = Math.max(rawStart, rawEnd);
          for (let i = start; i <= end; i++) {
            if (i >= 1 && i <= max) indices.add(i - 1);
          }
        }
      } else {
        const num = Number(trimmed);
        if (!Number.isNaN(num) && num >= 1 && num <= max) {
          indices.add(num - 1);
        }
      }
    }

    return Array.from(indices).sort((a, b) => a - b);
  };

  const triggerDownload = (url, name) => {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const openItemisedCheckout = (err = {}) => {
    const baseName = stripPdfExtension(fileName);
    const defaultName =
      splitMode === 'all' ? `Split-${baseName}.zip` : `Extracted-${fileName || 'document.pdf'}`;
    const job = {
      operation: err.operation || OPERATION,
      artifactId: err.artifactId ?? null,
      fileName: defaultName,
    };
    try {
      window.sessionStorage?.setItem(PENDING_ITEMISED_KEY, JSON.stringify(job));
    } catch {
      // ignore
    }
    setItemisedModal({ open: true, ...job });
  };

  const handleSplitAction = async () => {
    if (!pdfBytes || processing) return;

    let indices = [];
    if (splitMode === 'range') {
      indices = parseRangeString(pageRange, totalPages);
      if (indices.length === 0) {
        setActionError('Please enter a valid page range.');
        return;
      }
    } else if (totalPages <= 0) {
      return;
    }

    setProcessing(true);
    setSuccess(false);
    setActionError('');

    try {
      const usageRes = await trackPdfOperation(OPERATION, {
        token: authToken,
        redemptionToken: redemptionToken || undefined,
      }).catch((e) => e);

      if (usageRes?.status === 402 || usageRes?.code === 'ITEMISED_PAYMENT_REQUIRED') {
        clearRedemptionToken();
        openItemisedCheckout(usageRes);
        return;
      }
      if (usageRes instanceof Error) {
        throw usageRes;
      }

      const nextCopies = [];

      if (splitMode === 'range') {
        const extractedBytes = await extractPages(pdfBytes.slice(), indices);
        const blob = new Blob([extractedBytes], { type: 'application/pdf' });
        const url = URL.createObjectURL(blob);
        const outName = `Extracted-${fileName}`;
        nextCopies.push({ name: outName, url });
        triggerDownload(url, outName);
      } else {
        const zipEntries = [];
        const baseName = stripPdfExtension(fileName);
        for (let i = 0; i < totalPages; i++) {
          const extractedBytes = await extractPages(pdfBytes.slice(), [i]);
          zipEntries.push({
            name: `Page-${i + 1}-${baseName}.pdf`,
            data: extractedBytes,
          });
        }
        const zipBlob = buildZipBlob(zipEntries);
        const url = URL.createObjectURL(zipBlob);
        const outName = `Split-${baseName}.zip`;
        nextCopies.push({ name: outName, url });
        triggerDownload(url, outName);
      }

      replaceDownloadCopies(nextCopies);

      try {
        window.sessionStorage?.removeItem(PENDING_ITEMISED_KEY);
      } catch {
        // ignore
      }
      clearRedemptionToken();
      setSuccess(true);
      onOperationComplete?.();
    } catch (err) {
      console.error('Split error:', err);
      if (err?.isAuthRequired || err?.status === 401) {
        onRequireAuth?.();
      } else if (err?.status === 402 || err?.code === 'ITEMISED_PAYMENT_REQUIRED') {
        clearRedemptionToken();
        openItemisedCheckout(err);
      } else if (err?.isQuotaExceeded || err?.status === 429) {
        onQuotaExceeded?.();
      } else {
        setActionError(err.message || 'Failed to split/extract PDF pages.');
      }
    } finally {
      setProcessing(false);
    }
  };

  return (
    <div className="flex flex-col items-center w-full max-w-4xl mx-auto p-6 bg-[#fdfbf7] rounded-2xl text-slate-900 border border-slate-200 shadow-xl">
      <div className="flex items-center justify-between w-full mb-6 pb-4 border-b border-slate-200 gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-xl font-bold text-indigo-600">PDF Splitter &amp; Page Extractor</h2>
            {!isPro && (
              <button
                type="button"
                onClick={() => openItemisedCheckout()}
                className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-semibold hover:bg-amber-100"
              >
                R19.99 / download
              </button>
            )}
          </div>
          <p className="text-sm text-slate-600">
            Extract custom page ranges or bundle every page into a single ZIP download.
          </p>
        </div>
        <label className="flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg cursor-pointer text-sm font-semibold transition shadow-sm">
          <Upload className="w-4 h-4" />
          <span>Upload PDF</span>
          <input type="file" accept="application/pdf" onChange={handleFileUpload} className="hidden" />
        </label>
      </div>

      {redemptionToken && !isPro && (
        <div className="w-full mb-4 p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-sm text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>
            Payment confirmed! Load your PDF (if cleared after checkout) and click{' '}
            <strong>{splitMode === 'range' ? 'Extract Pages' : 'Split & Download ZIP'}</strong> to generate your file.
          </span>
        </div>
      )}

      {actionError && (
        <div className="w-full mb-4 p-3 rounded-lg bg-rose-50 border border-rose-200 text-sm text-rose-700 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {downloadCopies.length > 0 && (
        <div className="w-full mb-4 p-3 rounded-lg bg-indigo-50 border border-indigo-200 text-sm text-indigo-900 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 font-medium">
            <CheckCircle2 className="w-4 h-4 text-indigo-600 shrink-0" />
            <span>
              Your bundle <strong>{downloadCopies[0].name}</strong> is ready.
            </span>
          </div>
          <button
            type="button"
            onClick={() => triggerDownload(downloadCopies[0].url, downloadCopies[0].name)}
            className="flex items-center gap-1.5 px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-lg transition"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download {downloadCopies[0].name}</span>
          </button>
        </div>
      )}

      {!pdfBytes ? (
        <div className="flex flex-col items-center justify-center w-full h-48 border-2 border-dashed border-slate-300 rounded-xl bg-slate-50 text-slate-400 p-6 text-center">
          <Scissors className="w-10 h-10 mb-2 text-indigo-400" />
          <p className="text-sm font-medium text-slate-700">No PDF document loaded</p>
          <p className="text-xs text-slate-500 mt-1">
            Upload a PDF above to start splitting or extracting pages
          </p>
        </div>
      ) : (
        <div className="w-full space-y-6">
          <div className="flex items-center justify-between p-3 bg-white border border-slate-200 rounded-xl shadow-sm gap-2">
            <div className="flex items-center gap-2 text-sm font-medium text-slate-700 truncate">
              <FileText className="w-4 h-4 text-indigo-600 flex-shrink-0" />
              <span className="truncate">{fileName}</span>
            </div>
            <span className="text-xs px-2.5 py-1 bg-indigo-50 text-indigo-600 border border-indigo-200 rounded-lg font-medium shrink-0">
              {totalPages} Total Pages
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <button
              type="button"
              onClick={() => {
                setSplitMode('range');
                setSuccess(false);
              }}
              className={`p-4 rounded-xl border text-left transition ${
                splitMode === 'range'
                  ? 'bg-indigo-50/50 border-indigo-600 shadow-sm'
                  : 'bg-white border-slate-200 hover:border-slate-300'
              }`}
            >
              <h4 className="font-semibold text-sm text-indigo-900">Extract Page Range</h4>
              <p className="text-xs text-slate-500 mt-1">
                Specify custom pages or ranges (e.g. 1-3, 5, 8-10)
              </p>
            </button>

            <button
              type="button"
              onClick={() => {
                setSplitMode('all');
                setSuccess(false);
              }}
              className={`p-4 rounded-xl border text-left transition ${
                splitMode === 'all'
                  ? 'bg-indigo-50/50 border-indigo-600 shadow-sm'
                  : 'bg-white border-slate-200 hover:border-slate-300'
              }`}
            >
              <h4 className="font-semibold text-sm text-indigo-900">Split into Single Pages (ZIP)</h4>
              <p className="text-xs text-slate-500 mt-1">
                Export every page as a single bundled ZIP archive
              </p>
            </button>
          </div>

          {splitMode === 'range' && (
            <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm space-y-2">
              <label className="block text-xs font-semibold uppercase tracking-wider text-slate-500">
                Page Range (1 to {totalPages})
              </label>
              <input
                type="text"
                value={pageRange}
                onChange={(e) => {
                  setPageRange(e.target.value);
                  setSuccess(false);
                }}
                placeholder="e.g. 1-3, 5, 7-10"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-lg text-sm text-slate-900 focus:outline-none focus:border-indigo-600"
              />
            </div>
          )}

          <div className="flex items-center justify-between pt-4 border-t border-slate-200 gap-4 flex-wrap">
            {success ? (
              <div className="flex items-center gap-2 text-emerald-600 text-sm font-medium">
                <CheckCircle2 className="w-4 h-4" />
                <span>Output bundle generated and ready for download!</span>
              </div>
            ) : (
              <span className="text-xs text-slate-500">
                All operations run securely in your browser.
              </span>
            )}

            <button
              type="button"
              disabled={processing}
              onClick={handleSplitAction}
              className="flex items-center gap-2 px-6 py-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-semibold rounded-lg transition shadow-md shadow-indigo-600/20"
            >
              <Download className="w-4 h-4" />
              <span>
                {processing
                  ? 'Bundling...'
                  : splitMode === 'range'
                    ? 'Extract Pages'
                    : 'Split & Download ZIP'}
              </span>
            </button>
          </div>
        </div>
      )}

      <ItemisedDownloadModal
        isOpen={itemisedModal.open}
        onClose={() => setItemisedModal((prev) => ({ ...prev, open: false }))}
        operation={itemisedModal.operation}
        artifactId={itemisedModal.artifactId}
        fileName={itemisedModal.fileName}
        apiBaseUrl={API_BASE}
        authToken={authToken}
        onUpgradeToPro={() => {
          setItemisedModal((prev) => ({ ...prev, open: false }));
          onOpenProCheckout?.();
        }}
      />
    </div>
  );
}