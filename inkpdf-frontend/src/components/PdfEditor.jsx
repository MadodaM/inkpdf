import React, { useState, useRef, useEffect, useCallback } from 'react';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { PenTool, Type, Download, Undo2, Trash2, CheckCircle2, AlertCircle } from 'lucide-react';
import { trackPdfOperation } from '../utils/usageTracker';
import ItemisedDownloadModal from './ItemisedDownloadModal.jsx';

const RAW_API_BASE = (import.meta.env?.VITE_API_URL || '').trim().replace(/\/+$/, '');
const API_BASE =
  RAW_API_BASE ||
  (typeof window !== 'undefined' && window.location.hostname === 'inkpdf.co'
    ? 'https://api.inkpdf.co'
    : 'https://inkpdf-api.madoda.workers.dev');

const OPERATION = 'in_doc_edit';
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

function readPendingItemisedJob() {
  if (typeof window === 'undefined') return null;
  try {
    return JSON.parse(window.sessionStorage?.getItem(PENDING_ITEMISED_KEY) || 'null');
  } catch {
    return null;
  }
}

function sanitizeWinAnsiText(str) {
  // Replace non-Latin1/emoji characters that StandardFonts.Helvetica cannot encode in WinAnsi
  return String(str || '').replace(/[^\u0020-\u007E\u00A0-\u00FF]/g, '').trim();
}

export default function PdfEditor({
  originalPdfBytes,
  fileName,
  authToken: propAuthToken = '',
  tier = 'free',
  isPro = false,
  hasValidSubscription = false,
  onOperationComplete,
  onQuotaExceeded,
  onRequireAuth,
  onOpenProCheckout,
  children,
}) {
  const authToken = resolveAuthToken(propAuthToken);
  const hasSubscription = Boolean(isPro || hasValidSubscription || tier === 'pro');

  const [annotations, setAnnotations] = useState([]); // [{ id, type, xRatio, yRatio, content }]
  const [activeTool, setActiveTool] = useState('text'); // 'text' | 'sig'
  const [inputText, setInputText] = useState('Approved by InkPDF');
  const [signerLabel, setSignerLabel] = useState('[Signed by User]');
  const [isProcessing, setIsProcessing] = useState(false);
  const [success, setSuccess] = useState(false);
  const [actionError, setActionError] = useState('');
  const [redeemStatus, setRedeemStatus] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [downloadCopy, setDownloadCopy] = useState(null);
  const [redemptionToken, setRedemptionToken] = useState(() => {
    if (typeof window === 'undefined') return '';
    return window.sessionStorage?.getItem(REDEMPTION_TOKEN_KEY) || '';
  });
  const [itemisedModal, setItemisedModal] = useState({
    open: false,
    operation: OPERATION,
    artifactId: null,
    fileName: `stamped-${fileName || 'document.pdf'}`,
  });

  const containerRef = useRef(null);
  const retryGuardRef = useRef(false);
  const downloadCopyRef = useRef(null);
  const authTokenRef = useRef(authToken);

  useEffect(() => {
    authTokenRef.current = authToken;
  }, [authToken]);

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

  const redeemItemisedEntitlement = useCallback(
    async ({
      operation = OPERATION,
      artifactId = null,
      targetName = `stamped-${fileName || 'document.pdf'}`,
    } = {}) => {
      const token = resolveAuthToken(authTokenRef.current);
      setRedeeming(true);
      setRedeemStatus('Confirming R19.99 payment and unlocking download...');
      setActionError('');

      try {
        const res = await fetch(`${API_BASE}/api/downloads/redeem`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ operation, artifactId }),
        });

        const data = await res.json().catch(() => ({}));
        if (res.status === 402) {
          clearRedemptionToken();
          setRedeemStatus('');
          setItemisedModal({ open: true, operation, artifactId, fileName: targetName });
          return false;
        }
        if (!res.ok) {
          throw new Error(data.error || `Could not redeem download entitlement (${res.status}).`);
        }

        const tokenFromResponse =
          data.redemptionToken || data.token || data.entitlementToken || '';
        if (!tokenFromResponse) {
          throw new Error(
            'Redemption succeeded, but no valid redemption token was returned by the server.'
          );
        }

        setRedemptionToken(tokenFromResponse);
        try {
          window.sessionStorage?.setItem(REDEMPTION_TOKEN_KEY, tokenFromResponse);
          window.sessionStorage?.removeItem(PENDING_ITEMISED_KEY);
        } catch {
          // ignore
        }

        setRedeemStatus('');
        setSuccess(true);
        setActionError('');
        onOperationComplete?.();
        return true;
      } catch (err) {
        setRedeemStatus('');
        setActionError(err?.message || 'Unable to complete itemised download redemption.');
        return false;
      } finally {
        setRedeeming(false);
      }
    },
    [clearRedemptionToken, fileName, onOperationComplete]
  );

  const triggerDownload = (url, name) => {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  useEffect(() => {
    setAnnotations([]);
    setSuccess(false);
    setActionError('');
  }, [originalPdfBytes, fileName]);

  // Post-checkout return for R19.99 itemised editor download (handles query, hash, or pending sessionStorage job)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(
      url.hash.startsWith('#') ? url.hash.slice(1).split('?')[1] || '' : ''
    );

    const checkoutState =
      url.searchParams.get('checkout') ||
      url.searchParams.get('status') ||
      hashParams.get('checkout');
    const opFromQuery = url.searchParams.get('op') || hashParams.get('op');

    const pending = readPendingItemisedJob();

    const isSuccessReturn =
      checkoutState === 'itemised_success' ||
      checkoutState === 'success' ||
      checkoutState === 'paid';
    const isCancelledReturn =
      checkoutState === 'itemised_cancelled' || checkoutState === 'cancelled';

    if (!isSuccessReturn && !isCancelledReturn) {
      if (!pending || retryGuardRef.current || redemptionToken) return;
      if (pending.operation && pending.operation !== OPERATION) return;
      retryGuardRef.current = true;
      redeemItemisedEntitlement({
        operation: OPERATION,
        artifactId: pending.artifactId ?? null,
        targetName: pending.fileName || `stamped-${fileName || 'document.pdf'}`,
      });
      return;
    }

    if (opFromQuery && opFromQuery !== OPERATION) return;

    url.searchParams.delete('checkout');
    url.searchParams.delete('status');
    url.searchParams.delete('op');
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);

    if (isCancelledReturn) {
      setRedeemStatus('');
      setActionError('Itemised R19.99 download checkout was cancelled.');
      return;
    }

    if (retryGuardRef.current) return;
    retryGuardRef.current = true;

    const operation = pending?.operation || opFromQuery || OPERATION;
    if (operation !== OPERATION) return;

    const artifactId = pending?.artifactId ?? null;
    const targetName = pending?.fileName || `stamped-${fileName || 'document.pdf'}`;

    redeemItemisedEntitlement({ operation, artifactId, targetName });
  }, [fileName, redeemItemisedEntitlement, redemptionToken]);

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
    setSuccess(false);
    setActionError('');
  };

  const handleUndo = () => {
    setAnnotations((prev) => prev.slice(0, -1));
    setSuccess(false);
  };

  const handleClear = () => {
    setAnnotations([]);
    setSuccess(false);
  };

  const openItemisedCheckout = (err = {}) => {
    const outName = `stamped-${fileName || 'document.pdf'}`;
    const job = {
      operation: err.operation || OPERATION,
      artifactId: err.artifactId ?? null,
      fileName: outName,
    };
    try {
      window.sessionStorage?.setItem(PENDING_ITEMISED_KEY, JSON.stringify(job));
    } catch {
      // ignore
    }
    setItemisedModal({ open: true, ...job });
  };

  const handleSaveWithAnnotations = async () => {
    if (!originalPdfBytes || isProcessing || annotations.length === 0) return;
    setIsProcessing(true);
    setSuccess(false);
    setActionError('');

    const outName = `stamped-${fileName || 'document.pdf'}`;

    try {
      if (!hasSubscription) {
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
      }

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
      replaceDownloadCopy({ name: outName, url });
      triggerDownload(url, outName);

      try {
        window.sessionStorage?.removeItem(PENDING_ITEMISED_KEY);
      } catch {
        // ignore
      }
      clearRedemptionToken();
      setRedeemStatus('');
      setSuccess(true);
      onOperationComplete?.();
    } catch (error) {
      console.error('Error stamping PDF:', error);
      if (error?.isAuthRequired || error?.status === 401) {
        onRequireAuth?.();
      } else if (error?.status === 402 || error?.code === 'ITEMISED_PAYMENT_REQUIRED') {
        clearRedemptionToken();
        openItemisedCheckout(error);
      } else if (error?.isQuotaExceeded || error?.status === 429) {
        onQuotaExceeded?.();
      } else {
        setActionError(error?.message || 'Failed to stamp annotations.');
      }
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

        {!hasSubscription && (
          <>
            <button
              type="button"
              onClick={() => openItemisedCheckout()}
              className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-semibold hover:bg-amber-100"
            >
              R19.99 / download
            </button>
            {!redemptionToken && (
              <button
                type="button"
                disabled={redeeming}
                onClick={() => {
                  const pending = readPendingItemisedJob();
                  redeemItemisedEntitlement({
                    operation: pending?.operation || OPERATION,
                    artifactId: pending?.artifactId ?? null,
                    targetName: pending?.fileName || `stamped-${fileName || 'document.pdf'}`,
                  });
                }}
                className="text-[11px] px-2.5 py-0.5 rounded-full bg-slate-700 text-slate-100 border border-slate-500 font-semibold hover:bg-slate-600 disabled:opacity-50"
              >
                {redeeming ? 'Checking...' : 'Already Paid? Redeem'}
              </button>
            )}
          </>
        )}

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
            disabled={isProcessing || redeeming || annotations.length === 0 || !originalPdfBytes}
            className="flex items-center gap-2 px-4 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 rounded-lg text-sm font-semibold transition"
          >
            <Download className="w-4 h-4" />
            <span>{isProcessing ? 'Saving...' : redeeming ? 'Confirming...' : 'Download Stamped PDF'}</span>
          </button>
        </div>
      </div>

      {redeemStatus && (
        <div className="w-full p-3 rounded-lg bg-indigo-50 border border-indigo-200 text-sm text-indigo-900 font-medium">
          {redeemStatus}
        </div>
      )}

      {redemptionToken && !hasSubscription && !redeemStatus && (
        <div className="w-full p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-sm text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>
            Payment confirmed! Place your annotations (if cleared after checkout) and click{' '}
            <strong>Download Stamped PDF</strong> to generate your file.
          </span>
        </div>
      )}

      {actionError && (
        <div className="w-full p-3 rounded-lg bg-rose-50 border border-rose-200 text-sm text-rose-700 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {downloadCopy && (
        <div className="w-full p-3 rounded-lg bg-indigo-50 border border-indigo-200 text-sm text-indigo-900 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 font-medium">
            <CheckCircle2 className="w-4 h-4 text-indigo-600 shrink-0" />
            <span>
              Your stamped copy <strong>{downloadCopy.name}</strong> is ready.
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

      {success && !downloadCopy && (
        <div className="w-full p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-700 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>Entitlement redeemed. Ready to stamp and download.</span>
        </div>
      )}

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