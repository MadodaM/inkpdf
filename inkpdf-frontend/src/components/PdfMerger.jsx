import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Files,
  Trash2,
  Download,
  Plus,
  CheckCircle2,
  ArrowUp,
  ArrowDown,
  AlertCircle,
} from 'lucide-react';
import { mergePDFs } from '../utils/pdfEngine';
import { trackPdfOperation } from '../utils/usageTracker';
import ItemisedDownloadModal from './ItemisedDownloadModal.jsx';

const RAW_API_BASE = (import.meta.env?.VITE_API_URL || '').trim().replace(/\/+$/, '');
const API_BASE =
  RAW_API_BASE ||
  (typeof window !== 'undefined' && window.location.hostname === 'inkpdf.co'
    ? 'https://api.inkpdf.co'
    : '');

const PENDING_ITEMISED_KEY = 'inkpdf_pending_itemised_job';
const REDEMPTION_TOKEN_KEY = 'inkpdf_itemised_redemption_token';
const REDEEM_TIMEOUT_MS = 15000;

function resolveAuthToken(explicitToken) {
  if (explicitToken) return String(explicitToken).trim();
  if (typeof window === 'undefined') return '';
  for (const key of ['inkpdf_token', 'auth_token', 'token', 'access_token']) {
    const val = window.localStorage?.getItem(key);
    if (val) return String(val).trim();
  }
  return '';
}

function validateRedemptionTokenClient(token) {
  const normalized = String(token || '').trim();
  if (!normalized) return { valid: false, reason: 'missing', token: '' };
  if (/\s/.test(normalized) || normalized.length < 16 || normalized.length > 2048) {
    return { valid: false, reason: 'malformed', token: normalized };
  }
  const parts = normalized.split('.');
  if (parts.length === 3) {
    try {
      const base64 = parts[1]
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .padEnd(Math.ceil(parts[1].length / 4) * 4, '=');
      const payload = JSON.parse(atob(base64));
      if (typeof payload?.exp === 'number' && payload.exp <= Math.floor(Date.now() / 1000)) {
        return { valid: false, reason: 'expired', token: normalized };
      }
    } catch {
      return { valid: false, reason: 'invalid_jwt', token: normalized };
    }
  }
  return { valid: true, reason: 'ok', token: normalized };
}

function readSessionItem(key) {
  if (typeof window === 'undefined') return '';
  try {
    return window.sessionStorage?.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeSessionItem(key, value) {
  if (typeof window === 'undefined') return;
  try {
    if (value) window.sessionStorage?.setItem(key, value);
    else window.sessionStorage?.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

export default function PdfMerger({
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

  const [files, setFiles] = useState([]);
  const [merging, setMerging] = useState(false);
  const [success, setSuccess] = useState(false);
  const [actionError, setActionError] = useState('');
  const [downloadUrl, setDownloadUrl] = useState('');
  const [downloadName, setDownloadName] = useState('InkPDF-Merged.pdf');
  const [redemptionToken, setRedemptionToken] = useState(() => {
    const stored = readSessionItem(REDEMPTION_TOKEN_KEY);
    return validateRedemptionTokenClient(stored).valid ? stored : '';
  });
  const [itemisedModal, setItemisedModal] = useState({
    open: false,
    operation: 'merge',
    artifactId: null,
    fileName: 'InkPDF-Merged.pdf',
  });

  const lastInjectedRef = useRef(null);
  const redeemCompletedRef = useRef(false);
  const redeemInFlightRef = useRef(false);
  const downloadUrlRef = useRef('');

  useEffect(() => {
    downloadUrlRef.current = downloadUrl;
  }, [downloadUrl]);

  useEffect(() => {
    return () => {
      if (downloadUrlRef.current) {
        URL.revokeObjectURL(downloadUrlRef.current);
        downloadUrlRef.current = '';
      }
    };
  }, []);

  const clearDownloadUrl = useCallback(() => {
    if (downloadUrlRef.current) {
      URL.revokeObjectURL(downloadUrlRef.current);
      downloadUrlRef.current = '';
    }
    setDownloadUrl('');
  }, []);

  useEffect(() => {
    if (!initialFile || initialFile.type !== 'application/pdf') return;
    if (lastInjectedRef.current === initialFile) return;

    lastInjectedRef.current = initialFile;
    setFiles((prev) => {
      const alreadyPresent = prev.some(
        (f) => f === initialFile || (f.name === initialFile.name && f.size === initialFile.size)
      );
      return alreadyPresent ? prev : [initialFile, ...prev];
    });
    setSuccess(false);
    setActionError('');
  }, [initialFile]);

  // Post-checkout return for R19.99 itemised merge download
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const checkoutState = url.searchParams.get('checkout');
    if (checkoutState !== 'itemised_success' && checkoutState !== 'itemised_cancelled') {
      return;
    }

    const opFromQuery = url.searchParams.get('op');
    if (opFromQuery && opFromQuery !== 'merge') return;

    if (checkoutState === 'itemised_cancelled') {
      url.searchParams.delete('checkout');
      url.searchParams.delete('op');
      window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
      setActionError('Itemised R19.99 download checkout was cancelled.');
      return;
    }

    if (redeemCompletedRef.current || redeemInFlightRef.current) return;

    let pending = null;
    try {
      pending = JSON.parse(readSessionItem(PENDING_ITEMISED_KEY) || 'null');
    } catch {
      pending = null;
    }

    const operation = pending?.operation || opFromQuery || 'merge';
    if (operation !== 'merge') return;

    const artifactId = pending?.artifactId ?? null;
    const targetName = pending?.fileName || 'InkPDF-Merged.pdf';
    setDownloadName(targetName);

    redeemInFlightRef.current = true;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REDEEM_TIMEOUT_MS);

    fetch(`${API_BASE}/api/downloads/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      body: JSON.stringify({ operation, artifactId }),
      signal: controller.signal,
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) {
          onRequireAuth?.();
          return;
        }
        if (res.status === 402) {
          setItemisedModal({ open: true, operation, artifactId, fileName: targetName });
          return;
        }
        if (!res.ok) {
          throw new Error(data.error || 'Could not redeem download entitlement.');
        }

        const check = validateRedemptionTokenClient(data.redemptionToken);
        if (check.valid) {
          setRedemptionToken(check.token);
          writeSessionItem(REDEMPTION_TOKEN_KEY, check.token);
        }

        redeemCompletedRef.current = true;
        url.searchParams.delete('checkout');
        url.searchParams.delete('op');
        window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);

        writeSessionItem(PENDING_ITEMISED_KEY, '');
        setSuccess(true);
        setActionError('');
        onOperationComplete?.();
      })
      .catch((err) => {
        if (err?.name === 'AbortError') {
          setActionError('Timed out while verifying your itemised download entitlement.');
        } else {
          setActionError(err.message || 'Unable to complete itemised download.');
        }
      })
      .finally(() => {
        clearTimeout(timeoutId);
        redeemInFlightRef.current = false;
      });
  }, [authToken, onOperationComplete, onRequireAuth]);

  const handleFilesSelected = (e) => {
    const selectedFiles = Array.from(e.target.files || []).filter(
      (file) => file.type === 'application/pdf'
    );
    if (selectedFiles.length > 0) {
      setFiles((prev) => [...prev, ...selectedFiles]);
      clearDownloadUrl();
      setSuccess(false);
      setActionError('');
    }
    e.target.value = '';
  };

  const removeFile = (index) => {
    setFiles((prev) => prev.filter((_, i) => i !== index));
    clearDownloadUrl();
    setSuccess(false);
  };

  const moveFile = (index, delta) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= files.length) return;
    setFiles((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(targetIndex, 0, moved);
      return next;
    });
    clearDownloadUrl();
    setSuccess(false);
  };

  const openItemisedCheckout = (err = {}) => {
    const job = {
      operation: err.operation || 'merge',
      artifactId: err.artifactId ?? null,
      fileName: 'InkPDF-Merged.pdf',
    };
    writeSessionItem(PENDING_ITEMISED_KEY, JSON.stringify(job));
    setItemisedModal({ open: true, ...job });
  };

  const handleModalRedeemed = useCallback(
    (payload = {}) => {
      const check = validateRedemptionTokenClient(payload.redemptionToken);
      if (check.valid) {
        setRedemptionToken(check.token);
        writeSessionItem(REDEMPTION_TOKEN_KEY, check.token);
      }
      writeSessionItem(PENDING_ITEMISED_KEY, '');
      setActionError('');
      setItemisedModal((prev) => ({ ...prev, open: false }));
      onOperationComplete?.();
    },
    [onOperationComplete]
  );

  const triggerDownload = (url, fileName) => {
    if (!url) return;
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const handleMergeAction = async () => {
    if (files.length < 2 || merging) return;

    setMerging(true);
    setSuccess(false);
    setActionError('');

    try {
      const tokenCheck = validateRedemptionTokenClient(redemptionToken);
      const usageRes = await trackPdfOperation('merge', {
        token: authToken,
        apiBaseUrl: API_BASE,
        redemptionToken: tokenCheck.valid ? tokenCheck.token : undefined,
      }).catch((e) => e);

      if (usageRes?.status === 402 || usageRes?.code === 'ITEMISED_PAYMENT_REQUIRED') {
        writeSessionItem(REDEMPTION_TOKEN_KEY, '');
        setRedemptionToken('');
        openItemisedCheckout(usageRes);
        return;
      }
      if (usageRes instanceof Error) {
        throw usageRes;
      }

      if (!isPro && usageRes?.paymentRequired) {
        openItemisedCheckout(usageRes);
        return;
      }

      const mergedBytes = await mergePDFs(files);
      const blob = new Blob([mergedBytes], { type: 'application/pdf' });
      const nextUrl = URL.createObjectURL(blob);

      clearDownloadUrl();
      downloadUrlRef.current = nextUrl;
      setDownloadUrl(nextUrl);
      setDownloadName('InkPDF-Merged.pdf');

      triggerDownload(nextUrl, 'InkPDF-Merged.pdf');

      writeSessionItem(PENDING_ITEMISED_KEY, '');
      writeSessionItem(REDEMPTION_TOKEN_KEY, '');
      setRedemptionToken('');
      setSuccess(true);
      onOperationComplete?.();
    } catch (err) {
      console.error('Merge error:', err);
      if (err?.isAuthRequired || err?.status === 401) {
        onRequireAuth?.();
      } else if (err?.status === 402 || err?.code === 'ITEMISED_PAYMENT_REQUIRED') {
        writeSessionItem(REDEMPTION_TOKEN_KEY, '');
        setRedemptionToken('');
        openItemisedCheckout(err);
      } else if (err?.isQuotaExceeded || err?.status === 429) {
        onQuotaExceeded?.();
      } else {
        setActionError(err.message || 'Failed to merge PDF files.');
      }
    } finally {
      setMerging(false);
    }
  };

  return (
    <div className="flex flex-col items-center w-full max-w-4xl mx-auto p-6 bg-[#fdfbf7] rounded-2xl text-slate-900 border border-slate-200 shadow-xl">
      <div className="flex items-center justify-between w-full mb-6 pb-4 border-b border-slate-200 gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-xl font-bold text-indigo-600">Merge PDF Documents</h2>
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
            Combine multiple PDF files securely in your browser.
          </p>
        </div>
        <label className="flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg cursor-pointer text-sm font-semibold transition shadow-sm">
          <Plus className="w-4 h-4" />
          <span>Add PDFs</span>
          <input
            type="file"
            accept="application/pdf"
            multiple
            onChange={handleFilesSelected}
            className="hidden"
          />
        </label>
      </div>

      {redemptionToken && !isPro && (
        <div className="w-full mb-4 p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-sm text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>
            Payment confirmed! Add your PDFs (if cleared after checkout) and click{' '}
            <strong>Merge &amp; Download</strong> to generate your merged file.
          </span>
        </div>
      )}

      {actionError && (
        <div className="w-full mb-4 p-3 rounded-lg bg-rose-50 border border-rose-200 text-sm text-rose-700 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {downloadUrl && (
        <div className="w-full mb-4 p-3 rounded-lg bg-indigo-50 border border-indigo-200 text-sm text-indigo-900 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-indigo-600 shrink-0" />
            <span>
              Your merged copy <strong>{downloadName}</strong> is ready.
            </span>
          </div>
          <button
            type="button"
            onClick={() => triggerDownload(downloadUrl, downloadName)}
            className="flex items-center gap-2 px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-lg transition"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download Copy</span>
          </button>
        </div>
      )}

      {files.length === 0 ? (
        <div className="flex flex-col items-center justify-center w-full h-48 border-2 border-dashed border-slate-300 rounded-xl bg-slate-50 text-slate-400 p-6 text-center">
          <Files className="w-10 h-10 mb-2 text-indigo-400" />
          <p className="text-sm font-medium text-slate-700">No PDF files selected yet</p>
          <p className="text-xs text-slate-500 mt-1">
            Select two or more PDF files to begin merging
          </p>
        </div>
      ) : (
        <div className="w-full space-y-3 mb-6">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Selected Files ({files.length})
          </div>
          {files.map((file, idx) => (
            <div
              key={`${file.name}-${file.size}-${idx}`}
              className="flex items-center justify-between p-3 bg-white border border-slate-200 rounded-xl shadow-sm gap-2"
            >
              <div className="flex items-center gap-3 truncate">
                <span className="w-6 h-6 flex items-center justify-center bg-indigo-50 text-indigo-600 rounded-full text-xs font-bold shrink-0">
                  {idx + 1}
                </span>
                <span className="text-sm font-medium text-slate-800 truncate">{file.name}</span>
                <span className="text-xs text-slate-400 shrink-0">
                  ({(file.size / 1024 / 1024).toFixed(2)} MB)
                </span>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  disabled={idx === 0}
                  onClick={() => moveFile(idx, -1)}
                  className="p-1.5 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 disabled:opacity-30 rounded-lg transition"
                  title="Move up"
                >
                  <ArrowUp className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  disabled={idx === files.length - 1}
                  onClick={() => moveFile(idx, 1)}
                  className="p-1.5 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 disabled:opacity-30 rounded-lg transition"
                  title="Move down"
                >
                  <ArrowDown className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => removeFile(idx)}
                  className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition"
                  title="Remove file"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {files.length > 0 && (
        <div className="flex items-center justify-between w-full pt-4 border-t border-slate-200 gap-4 flex-wrap">
          {success ? (
            <div className="flex items-center gap-2 text-emerald-600 text-sm font-medium">
              <CheckCircle2 className="w-4 h-4" />
              <span>PDFs merged and ready for download!</span>
            </div>
          ) : (
            <span className="text-xs text-slate-500">
              {files.length < 2 ? 'Add at least 2 files to merge' : 'Ready to combine'}
            </span>
          )}

          <button
            type="button"
            disabled={files.length < 2 || merging}
            onClick={handleMergeAction}
            className="flex items-center gap-2 px-6 py-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-semibold rounded-lg transition shadow-md shadow-indigo-600/20"
          >
            <Download className="w-4 h-4" />
            <span>{merging ? 'Merging...' : 'Merge & Download'}</span>
          </button>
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
        onRedeemed={handleModalRedeemed}
        onUpgradeToPro={() => {
          setItemisedModal((prev) => ({ ...prev, open: false }));
          onOpenProCheckout?.();
        }}
      />
    </div>
  );
}
