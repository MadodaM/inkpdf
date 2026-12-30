import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Upload,
  Minimize2,
  FileText,
  Download,
  CheckCircle2,
  Sliders,
  AlertCircle,
} from 'lucide-react';
import { compressPDF } from '../utils/pdfEngine';
import { trackPdfOperation } from '../utils/usageTracker';
import ItemisedDownloadModal from './ItemisedDownloadModal.jsx';

const RAW_API_BASE = (import.meta.env?.VITE_API_URL || '').trim().replace(/\/+$/, '');
const API_BASE =
  RAW_API_BASE ||
  (typeof window !== 'undefined' && window.location.hostname === 'inkpdf.co'
    ? 'https://api.inkpdf.co'
    : '');

const OPERATION = 'compress';
const PENDING_ITEMISED_KEY = `inkpdf_pending_itemised_job_${OPERATION}`;
const REDEMPTION_TOKEN_KEY = `inkpdf_itemised_redemption_token_${OPERATION}`;

function resolveAuthToken(explicitToken) {
  if (explicitToken) return String(explicitToken);
  if (typeof window === 'undefined') return '';
  for (const key of ['inkpdf_token', 'auth_token', 'token', 'access_token']) {
    const val = window.localStorage?.getItem(key);
    if (val) return val;
  }
  return '';
}

export default function PdfCompressor({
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

  const [pdfFile, setPdfFile] = useState(null);
  const [pdfBytes, setPdfBytes] = useState(null);
  const [fileName, setFileName] = useState('');
  const [fileSize, setFileSize] = useState(0);
  const [compressedSize, setCompressedSize] = useState(null);
  const [stripMetadata, setStripMetadata] = useState(true);
  const [compressing, setCompressing] = useState(false);
  const [success, setSuccess] = useState(false);
  const [actionError, setActionError] = useState('');
  const [downloadCopy, setDownloadCopy] = useState(null);
  const [redemptionToken, setRedemptionToken] = useState(() => {
    if (typeof window === 'undefined') return '';
    return window.sessionStorage?.getItem(REDEMPTION_TOKEN_KEY) || '';
  });
  const [itemisedModal, setItemisedModal] = useState({
    open: false,
    operation: OPERATION,
    artifactId: null,
    fileName: 'Compressed.pdf',
  });

  const retryGuardRef = useRef(false);
  const downloadCopyRef = useRef(null);

  useEffect(() => {
    downloadCopyRef.current = downloadCopy;
  }, [downloadCopy]);

  useEffect(() => {
    return () => {
      if (downloadCopyRef.current?.url) {
        URL.revokeObjectURL(downloadCopyRef.current.url);
      }
    };
  }, []);

  const replaceDownloadCopy = useCallback((nextCopy) => {
    setDownloadCopy((prev) => {
      if (prev?.url) URL.revokeObjectURL(prev.url);
      return nextCopy;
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

  const triggerDownload = (url, name) => {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const loadPdfFile = useCallback(async (file) => {
    if (!file || file.type !== 'application/pdf') return;

    setFileName(file.name);
    setFileSize(file.size);
    setPdfFile(file);
    setCompressedSize(null);
    setSuccess(false);
    setActionError('');

    try {
      const buffer = await file.arrayBuffer();
      setPdfBytes(new Uint8Array(buffer));
    } catch (err) {
      console.error('Error reading PDF for compression:', err);
      setActionError('Failed to read PDF file.');
    }
  }, []);

  useEffect(() => {
    if (!initialFile) return;
    loadPdfFile(initialFile);
  }, [initialFile, loadPdfFile]);

  // Post-checkout return for R19.99 itemised compress download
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
    const targetName = pending?.fileName || (fileName ? `Compressed-${fileName}` : 'Compressed.pdf');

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

  const openItemisedCheckout = (err = {}) => {
    const job = {
      operation: err.operation || OPERATION,
      artifactId: err.artifactId ?? null,
      fileName: fileName ? `Compressed-${fileName}` : 'Compressed.pdf',
    };
    try {
      window.sessionStorage?.setItem(PENDING_ITEMISED_KEY, JSON.stringify(job));
    } catch {
      // ignore
    }
    setItemisedModal({ open: true, ...job });
  };

  const handleCompressAction = async () => {
    if (!pdfBytes || compressing) return;

    setCompressing(true);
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

      const optimizedBytes = await compressPDF(pdfBytes.slice(), {
        stripMetadata,
        useObjectStreams: true,
      });
      setCompressedSize(optimizedBytes.length);

      const outName = `Compressed-${fileName}`;
      const blob = new Blob([optimizedBytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      replaceDownloadCopy({ name: outName, url });
      triggerDownload(url, outName);

      try {
        window.sessionStorage?.removeItem(PENDING_ITEMISED_KEY);
      } catch {
        // ignore
      }
      clearRedemptionToken();
      setSuccess(true);
      onOperationComplete?.();
    } catch (err) {
      console.error('Compression error:', err);
      if (err?.isAuthRequired || err?.status === 401) {
        onRequireAuth?.();
      } else if (err?.status === 402 || err?.code === 'ITEMISED_PAYMENT_REQUIRED') {
        clearRedemptionToken();
        openItemisedCheckout(err);
      } else if (err?.isQuotaExceeded || err?.status === 429) {
        onQuotaExceeded?.();
      } else {
        setActionError(err.message || 'Failed to compress PDF.');
      }
    } finally {
      setCompressing(false);
    }
  };

  const formatBytes = (bytes) => {
    if (!bytes) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
  };

  const savingsPercent =
    compressedSize !== null && fileSize > 0
      ? Math.max(0, Math.round((1 - compressedSize / fileSize) * 100))
      : 0;

  return (
    <div className="flex flex-col items-center w-full max-w-4xl mx-auto p-6 bg-[#fdfbf7] rounded-2xl text-slate-900 border border-slate-200 shadow-xl">
      <div className="flex items-center justify-between w-full mb-6 pb-4 border-b border-slate-200 gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-xl font-bold text-indigo-600">PDF Compressor &amp; Optimizer</h2>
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
            Optimize PDF structure in your browser using object streams and metadata cleanup.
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
            <strong>Compress &amp; Download</strong> to generate your optimized file.
          </span>
        </div>
      )}

      {actionError && (
        <div className="w-full mb-4 p-3 rounded-lg bg-rose-50 border border-rose-200 text-sm text-rose-700 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {downloadCopy && (
        <div className="w-full mb-4 p-3 rounded-lg bg-indigo-50 border border-indigo-200 text-sm text-indigo-900 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 font-medium">
            <CheckCircle2 className="w-4 h-4 text-indigo-600 shrink-0" />
            <span>
              Your compressed copy <strong>{downloadCopy.name}</strong> is ready.
            </span>
          </div>
          <button
            type="button"
            onClick={() => triggerDownload(downloadCopy.url, downloadCopy.name)}
            className="flex items-center gap-1.5 px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-lg transition"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download Copy</span>
          </button>
        </div>
      )}

      {!pdfFile ? (
        <div className="flex flex-col items-center justify-center w-full h-48 border-2 border-dashed border-slate-300 rounded-xl bg-slate-50 text-slate-400 p-6 text-center">
          <Minimize2 className="w-10 h-10 mb-2 text-indigo-400" />
          <p className="text-sm font-medium text-slate-700">No PDF document loaded</p>
          <p className="text-xs text-slate-500 mt-1">Upload a PDF above to optimize file size</p>
        </div>
      ) : (
        <div className="w-full space-y-6">
          <div className="flex items-center justify-between p-3 bg-white border border-slate-200 rounded-xl shadow-sm gap-2">
            <div className="flex items-center gap-2 text-sm font-medium text-slate-700 truncate">
              <FileText className="w-4 h-4 text-indigo-600 flex-shrink-0" />
              <span className="truncate">{fileName}</span>
            </div>
            <span className="text-xs px-2.5 py-1 bg-indigo-50 text-indigo-600 border border-indigo-200 rounded-lg font-medium shrink-0">
              Original Size: {formatBytes(fileSize)}
            </span>
          </div>

          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm space-y-4">
            <h4 className="font-semibold text-sm text-indigo-900 flex items-center gap-1.5">
              <Sliders className="w-4 h-4 text-indigo-600" /> Optimization Settings
            </h4>
            <label className="flex items-center gap-3 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={stripMetadata}
                onChange={(e) => {
                  setStripMetadata(e.target.checked);
                  setSuccess(false);
                }}
                className="w-4 h-4 text-indigo-600 border-slate-300 rounded focus:ring-indigo-500"
              />
              <span className="text-sm text-slate-700">
                Strip metadata (title, author, subject, keywords, producer, creator)
              </span>
            </label>
          </div>

          {compressedSize !== null && (
            <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl flex items-center justify-between text-emerald-900 gap-3">
              <div>
                <p className="text-xs uppercase font-semibold text-emerald-700">
                  Optimization Complete
                </p>
                <p className="text-sm mt-0.5">
                  New Size: <strong>{formatBytes(compressedSize)}</strong> ({savingsPercent}% smaller)
                </p>
              </div>
              <CheckCircle2 className="w-6 h-6 text-emerald-600 flex-shrink-0" />
            </div>
          )}

          <div className="flex items-center justify-between pt-4 border-t border-slate-200 gap-4 flex-wrap">
            {success ? (
              <span className="text-xs text-emerald-600 font-medium">
                Compressed PDF ready for download!
              </span>
            ) : (
              <span className="text-xs text-slate-500">
                100% client-side processing in your browser.
              </span>
            )}

            <button
              type="button"
              disabled={compressing}
              onClick={handleCompressAction}
              className="flex items-center gap-2 px-6 py-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-semibold rounded-lg transition shadow-md shadow-indigo-600/20"
            >
              <Download className="w-4 h-4" />
              <span>{compressing ? 'Compressing...' : 'Compress & Download'}</span>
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