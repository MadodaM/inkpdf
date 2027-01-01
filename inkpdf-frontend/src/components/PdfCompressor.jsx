import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Upload,
  Minimize2,
  FileText,
  Download,
  CheckCircle2,
  Sliders,
  AlertCircle,
  Eye,
  CreditCard,
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import { compressPDF } from '../utils/pdfEngine';
import { trackPdfOperation } from '../utils/usageTracker';
import ItemisedDownloadModal from './ItemisedDownloadModal.jsx';

if (typeof pdfjsLib.GlobalWorkerOptions !== 'undefined' && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/build/pdf.worker.min.mjs',
    import.meta.url
  ).toString();
}

const RAW_API_BASE = (
  import.meta.env?.VITE_API_BASE_URL ||
  import.meta.env?.VITE_API_URL ||
  ''
)
  .trim()
  .replace(/\/+$/, '');
const API_BASE =
  RAW_API_BASE ||
  (typeof window !== 'undefined' && window.location.hostname === 'inkpdf.co'
    ? 'https://api.inkpdf.co'
    : '');

const OPERATION = 'compress';
const PENDING_ITEMISED_KEY = `inkpdf_pending_itemised_job_${OPERATION}`;
const REDEMPTION_TOKEN_KEY = `inkpdf_itemised_redemption_token_${OPERATION}`;
const PENDING_JOB_STORAGE_KEY = 'inkpdf_pending_job_id';
const CHECKOUT_CORRELATION_KEY = 'inkpdf_checkout_correlation';
const LAST_INVOICE_REF_KEY = 'inkpdf_last_invoice_ref';

const PREVIEW_DB_NAME = 'inkpdf_preview_blobs';
const PREVIEW_STORE = 'artifacts';

// Module-level blob registry for same-tab preview -> checkout -> download survival
const COMPRESS_ARTIFACT_CACHE = new Map();

function openPreviewDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(PREVIEW_DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(PREVIEW_STORE)) {
        req.result.createObjectStore(PREVIEW_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function savePreviewArtifact(artifactId, record) {
  if (!artifactId) return;
  try {
    const db = await openPreviewDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(PREVIEW_STORE, 'readwrite');
      tx.objectStore(PREVIEW_STORE).put(record, artifactId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore storage errors; module cache remains active for same-tab session
  }
}

async function loadPreviewArtifact(artifactId) {
  if (!artifactId) return null;
  if (COMPRESS_ARTIFACT_CACHE.has(artifactId)) {
    return COMPRESS_ARTIFACT_CACHE.get(artifactId);
  }
  try {
    const db = await openPreviewDb();
    const record = await new Promise((resolve, reject) => {
      const tx = db.transaction(PREVIEW_STORE, 'readonly');
      const req = tx.objectStore(PREVIEW_STORE).get(artifactId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    if (record?.blob) {
      COMPRESS_ARTIFACT_CACHE.set(artifactId, record);
      return record;
    }
  } catch {
    // ignore
  }
  return null;
}

function readSessionJson(key) {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeSessionJson(key, value) {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // ignore
  }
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

async function computeSha256Hex(bytes) {
  if (typeof crypto === 'undefined' || !crypto.subtle) return '';
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function createArtifactId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `compress-${crypto.randomUUID()}`;
  }
  return `compress-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function ProtectedCanvasPreview({ blob, fileName }) {
  const containerRef = useRef(null);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState('');
  const [pageCount, setPageCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const container = containerRef.current;
    if (!blob || !container) return;

    setRendering(true);
    setRenderError('');
    setPageCount(0);
    container.innerHTML = '';

    (async () => {
      try {
        const buffer = await blob.arrayBuffer();
        const loadingTask = pdfjsLib.getDocument({ data: buffer });
        const pdfDoc = await loadingTask.promise;
        if (cancelled) return;

        setPageCount(pdfDoc.numPages);

        for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
          if (cancelled) return;
          const page = await pdfDoc.getPage(pageNum);
          const unscaledViewport = page.getViewport({ scale: 1 });
          const targetWidth = Math.max(280, Math.min(container.clientWidth - 32 || 720, 780));
          const scale = targetWidth / unscaledViewport.width;
          const viewport = page.getViewport({ scale });

          const canvas = document.createElement('canvas');
          const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
          canvas.width = Math.floor(viewport.width * dpr);
          canvas.height = Math.floor(viewport.height * dpr);
          canvas.style.width = `${Math.floor(viewport.width)}px`;
          canvas.style.height = `${Math.floor(viewport.height)}px`;
          canvas.className =
            'block mx-auto bg-white rounded border border-slate-200 shadow-sm pointer-events-none select-none';

          const ctx = canvas.getContext('2d');
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          await page.render({ canvasContext: ctx, viewport }).promise;

          if (cancelled) return;
          const wrapper = document.createElement('div');
          wrapper.className = 'space-y-1.5';

          const label = document.createElement('div');
          label.className = 'text-[11px] font-medium text-slate-500 text-center';
          label.textContent = `Page ${pageNum} of ${pdfDoc.numPages}`;

          wrapper.appendChild(canvas);
          wrapper.appendChild(label);
          container.appendChild(wrapper);
        }
      } catch (err) {
        if (!cancelled) {
          console.error('Canvas preview error:', err);
          setRenderError('Unable to render canvas preview for this PDF.');
        }
      } finally {
        if (!cancelled) {
          setRendering(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [blob]);

  return (
    <div
      className="inkpdf-protected-preview relative w-full min-h-80 rounded-lg border border-slate-200 bg-slate-50 overflow-hidden select-none"
      onContextMenu={(e) => e.preventDefault()}
      onDragStart={(e) => e.preventDefault()}
      tabIndex={0}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && ['p', 's', 'u'].includes(e.key.toLowerCase())) {
          e.preventDefault();
        }
      }}
      aria-label={`Read-only preview for ${fileName}`}
    >
      {rendering && (
        <div className="p-4 text-xs font-medium text-slate-500 text-center">
          Rendering read-only preview pages...
        </div>
      )}
      {renderError && (
        <div className="p-4 text-xs font-medium text-rose-700 text-center">{renderError}</div>
      )}
      <div ref={containerRef} className="max-h-96 overflow-y-auto p-4 space-y-4" />
      {pageCount > 0 && (
        <div className="px-3 py-1.5 bg-white/90 border-t border-slate-200 text-[11px] text-slate-500 flex items-center justify-between">
          <span>
            Read-only canvas preview ({pageCount} {pageCount === 1 ? 'page' : 'pages'})
          </span>
          <span>Right-click &amp; print disabled</span>
        </div>
      )}
    </div>
  );
}

export default function PdfCompressor({
  initialFile = null,
  authToken: propAuthToken = '',
  tier = 'free',
  onOperationComplete,
  onQuotaExceeded,
  onRequireAuth,
  onOpenProCheckout,
  onOpenDownloads,
}) {
  const authToken = resolveAuthToken(propAuthToken);
  const isPro = tier === 'pro';

  const [pdfFile, setPdfFile] = useState(null);
  const [pdfBytes, setPdfBytes] = useState(null);
  const [fileName, setFileName] = useState('');
  const [fileSize, setFileSize] = useState(0);
  const [stripMetadata, setStripMetadata] = useState(true);
  const [compressing, setCompressing] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [success, setSuccess] = useState(false);
  const [actionError, setActionError] = useState('');
  const [invoiceRef, setInvoiceRef] = useState('');
  const [preview, setPreview] = useState(null);
  const [redemptionToken, setRedemptionToken] = useState(() => {
    if (typeof window === 'undefined') return '';
    return window.sessionStorage?.getItem(REDEMPTION_TOKEN_KEY) || '';
  });
  const [itemisedModal, setItemisedModal] = useState({
    open: false,
    operation: OPERATION,
    artifactId: null,
    fileName: 'Compressed.pdf',
    outputBytes: 0,
    sha256: '',
  });

  const retryGuardRef = useRef(false);
  const previewUrlRef = useRef('');

  useEffect(() => {
    previewUrlRef.current = preview?.url || '';
  }, [preview]);

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    };
  }, []);

  const clearRedemptionToken = useCallback(() => {
    setRedemptionToken('');
    try {
      window.sessionStorage?.removeItem(REDEMPTION_TOKEN_KEY);
    } catch {
      // ignore
    }
  }, []);

  const triggerDownload = useCallback((url, name) => {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, []);

  const finalizePaidDownload = useCallback(
    async ({ artifactId, jobId, nextFileName, nextRedemptionToken, invoiceReference }) => {
      setDownloading(true);
      setActionError('');
      try {
        await trackPdfOperation(OPERATION, {
          token: authToken,
          redemptionToken: nextRedemptionToken || redemptionToken || undefined,
          artifactId,
          jobId: jobId || undefined,
          invoiceReference: invoiceReference || undefined,
        });

        const correlation = readSessionJson(CHECKOUT_CORRELATION_KEY);
        const lookupKeys = [
          artifactId,
          jobId,
          correlation?.artifactId,
          correlation?.jobId,
        ].filter(Boolean);

        let cached = null;
        for (const key of lookupKeys) {
          cached = await loadPreviewArtifact(key);
          if (cached?.blob) break;
        }
        if (!cached && preview?.blob) {
          cached = { blob: preview.blob, fileName: preview.fileName || nextFileName };
        }

        if (cached?.blob) {
          const url = URL.createObjectURL(cached.blob);
          triggerDownload(url, cached.fileName || nextFileName || 'Compressed.pdf');
          setTimeout(() => URL.revokeObjectURL(url), 15000);
        } else if (preview?.url) {
          triggerDownload(preview.url, preview.fileName || nextFileName || 'Compressed.pdf');
        } else {
          setActionError(
            'Payment is logged, but the local compressed PDF is no longer in memory. Re-compress or open Download Manager to verify your invoice.'
          );
        }

        if (invoiceReference) {
          setInvoiceRef(invoiceReference);
          try {
            window.sessionStorage?.setItem(LAST_INVOICE_REF_KEY, invoiceReference);
          } catch {
            // ignore
          }
        }

        clearRedemptionToken();
        try {
          window.sessionStorage?.removeItem(PENDING_ITEMISED_KEY);
          window.sessionStorage?.removeItem(PENDING_JOB_STORAGE_KEY);
          window.sessionStorage?.removeItem(CHECKOUT_CORRELATION_KEY);
        } catch {
          // ignore
        }

        setSuccess(true);
        onOperationComplete?.();
      } catch (err) {
        if (err?.isAuthRequired || err?.status === 401) {
          onRequireAuth?.();
        } else if (err?.isQuotaExceeded || err?.status === 429) {
          onQuotaExceeded?.();
        } else {
          setActionError(err?.message || 'Could not complete download after payment.');
        }
      } finally {
        setDownloading(false);
      }
    },
    [
      authToken,
      clearRedemptionToken,
      onOperationComplete,
      onRequireAuth,
      onQuotaExceeded,
      preview,
      redemptionToken,
      triggerDownload,
    ]
  );

  const loadPdfFile = useCallback(async (file) => {
    if (!file || file.type !== 'application/pdf') return;

    setFileName(file.name);
    setFileSize(file.size);
    setPdfFile(file);
    setPreview(null);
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
    const paymentState = url.searchParams.get('payment');
    const opFromQuery = url.searchParams.get('op');
    const refFromQuery =
      url.searchParams.get('ref') || url.searchParams.get('invoiceReference') || '';
    const jobIdFromQuery = url.searchParams.get('jobId') || '';

    const isSuccess = checkoutState === 'itemised_success' || paymentState === 'success';
    const isCancelled = checkoutState === 'itemised_cancelled' || paymentState === 'cancelled';

    if (!isSuccess && !isCancelled) return;
    if (opFromQuery && opFromQuery !== OPERATION) return;

    ['checkout', 'payment', 'op', 'ref', 'invoiceReference', 'jobId'].forEach((k) =>
      url.searchParams.delete(k)
    );
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);

    if (isCancelled) {
      setActionError('Itemised R19.99 download checkout was cancelled. Your preview is still ready.');
      return;
    }

    if (retryGuardRef.current) return;
    retryGuardRef.current = true;

    const pending = readSessionJson(PENDING_ITEMISED_KEY);
    const correlation = readSessionJson(CHECKOUT_CORRELATION_KEY);

    const operation = pending?.operation || opFromQuery || OPERATION;
    if (operation !== OPERATION) return;

    const artifactId = pending?.artifactId || correlation?.artifactId || null;
    const jobId =
      jobIdFromQuery ||
      correlation?.jobId ||
      window.sessionStorage?.getItem(PENDING_JOB_STORAGE_KEY) ||
      null;
    const targetName =
      pending?.fileName ||
      correlation?.fileName ||
      (fileName ? `Compressed-${fileName}` : 'Compressed.pdf');
    const resolvedRef =
      refFromQuery || pending?.invoiceReference || correlation?.invoiceReference || '';

    (async () => {
      let cached = null;
      for (const key of [artifactId, jobId].filter(Boolean)) {
        cached = await loadPreviewArtifact(key);
        if (cached?.blob) break;
      }
      if (cached?.blob) {
        if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
        setPreview({
          artifactId: artifactId || jobId,
          blob: cached.blob,
          url: URL.createObjectURL(cached.blob),
          fileName: cached.fileName || targetName,
          bytes: cached.blob.size,
          sha256: cached.sha256 || correlation?.sha256 || '',
        });
      }
    })();

    fetch(`${API_BASE}/api/downloads/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      body: JSON.stringify({
        operation,
        artifactId,
        jobId: jobId || undefined,
        invoiceReference: resolvedRef || undefined,
      }),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (res.status === 402) {
          clearRedemptionToken();
          setItemisedModal({
            open: true,
            operation,
            artifactId,
            fileName: targetName,
            outputBytes: pending?.outputBytes || 0,
            sha256: pending?.sha256 || correlation?.sha256 || '',
          });
          return;
        }
        if (!res.ok) {
          throw new Error(data.error || 'Could not redeem download entitlement.');
        }

        const nextToken = data.redemptionToken || '';
        if (nextToken) {
          setRedemptionToken(nextToken);
          try {
            window.sessionStorage?.setItem(REDEMPTION_TOKEN_KEY, nextToken);
          } catch {
            // ignore
          }
        }

        const loggedRef = data.invoiceReference || resolvedRef;
        const resolvedJobId = data.jobId || jobId;
        if (loggedRef || resolvedJobId) {
          writeSessionJson(CHECKOUT_CORRELATION_KEY, {
            jobId: resolvedJobId || null,
            artifactId,
            fileName: targetName,
            sha256: pending?.sha256 || correlation?.sha256 || '',
            invoiceReference: loggedRef || null,
            createdAt: correlation?.createdAt || Date.now(),
          });
        }

        await finalizePaidDownload({
          artifactId,
          jobId: resolvedJobId,
          nextFileName: targetName,
          nextRedemptionToken: nextToken,
          invoiceReference: loggedRef,
        });
      })
      .catch((err) => {
        setActionError(err.message || 'Unable to complete itemised download.');
      });
  }, [authToken, clearRedemptionToken, fileName, finalizePaidDownload]);

  const handleFileUpload = async (e) => {
    const file = e.target.files?.[0];
    await loadPdfFile(file);
    e.target.value = '';
  };

  const openItemisedCheckout = async (currentPreview = preview) => {
    const outFileName =
      currentPreview?.fileName || (fileName ? `Compressed-${fileName}` : 'Compressed.pdf');
    const artifactId = currentPreview?.artifactId || createArtifactId();

    let pendingJobId = null;
    try {
      pendingJobId = window.sessionStorage?.getItem(PENDING_JOB_STORAGE_KEY) || null;
    } catch {
      pendingJobId = null;
    }

    const correlation = {
      jobId: pendingJobId || null,
      artifactId,
      fileName: outFileName,
      sha256: currentPreview?.sha256 || '',
      invoiceReference: invoiceRef || null,
      createdAt: Date.now(),
    };
    writeSessionJson(CHECKOUT_CORRELATION_KEY, correlation);

    const job = {
      operation: OPERATION,
      artifactId,
      jobId: pendingJobId,
      fileName: outFileName,
      outputBytes: currentPreview?.bytes || 0,
      sha256: currentPreview?.sha256 || '',
    };
    writeSessionJson(PENDING_ITEMISED_KEY, job);

    if (pendingJobId) {
      const cached = currentPreview?.blob
        ? {
            blob: currentPreview.blob,
            fileName: outFileName,
            sha256: currentPreview.sha256 || '',
            createdAt: Date.now(),
          }
        : await loadPreviewArtifact(artifactId);
      if (cached?.blob) {
        COMPRESS_ARTIFACT_CACHE.set(pendingJobId, cached);
        await savePreviewArtifact(pendingJobId, cached);
      }
    }

    setItemisedModal({ open: true, ...job });
  };

  const handleCompressPreview = async () => {
    if (!pdfBytes || compressing) return;

    setCompressing(true);
    setSuccess(false);
    setActionError('');

    try {
      const optimizedBytes = await compressPDF(pdfBytes.slice(), {
        stripMetadata,
        useObjectStreams: true,
      });
      const blob = new Blob([optimizedBytes], { type: 'application/pdf' });
      const sha256 = await computeSha256Hex(optimizedBytes);
      const artifactId = createArtifactId();
      const outName = `Compressed-${fileName || 'document.pdf'}`;

      const record = { blob, fileName: outName, sha256, createdAt: Date.now() };
      COMPRESS_ARTIFACT_CACHE.set(artifactId, record);
      await savePreviewArtifact(artifactId, record);
      try {
        const pendingId = window.sessionStorage?.getItem(PENDING_JOB_STORAGE_KEY);
        if (pendingId && pendingId !== artifactId) {
          COMPRESS_ARTIFACT_CACHE.set(pendingId, record);
          await savePreviewArtifact(pendingId, record);
        }
      } catch {
        // ignore
      }

      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
      const url = URL.createObjectURL(blob);

      setPreview({
        artifactId,
        blob,
        url,
        fileName: outName,
        bytes: blob.size,
        sha256,
      });
    } catch (err) {
      console.error('Compression preview error:', err);
      setActionError(err.message || 'Failed to compress PDF for preview.');
    } finally {
      setCompressing(false);
    }
  };

  const handleDownloadOrPay = async () => {
    if (!preview || downloading) return;

    if (!authToken) {
      onRequireAuth?.();
      return;
    }

    if (isPro || redemptionToken) {
      await finalizePaidDownload({
        artifactId: preview.artifactId,
        nextFileName: preview.fileName,
        nextRedemptionToken: redemptionToken,
        invoiceReference: invoiceRef,
      });
      return;
    }

    await openItemisedCheckout(preview);
  };

  const handleModalRedeemed = useCallback(
    async (payload = {}) => {
      const nextToken = payload?.redemptionToken || '';
      if (nextToken) {
        setRedemptionToken(nextToken);
        try {
          window.sessionStorage?.setItem(REDEMPTION_TOKEN_KEY, nextToken);
        } catch {
          // ignore
        }
      }
      setItemisedModal((prev) => ({ ...prev, open: false }));

      await finalizePaidDownload({
        artifactId: preview?.artifactId || payload?.artifactId || null,
        jobId: payload?.jobId || null,
        nextFileName: preview?.fileName || 'Compressed.pdf',
        nextRedemptionToken: nextToken,
        invoiceReference: payload?.invoiceReference || '',
      });
    },
    [finalizePaidDownload, preview]
  );

  const formatBytes = (bytes) => {
    if (!bytes) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
  };

  const compressedSize = preview?.bytes ?? null;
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
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-semibold">
                Preview free • R19.99 / download
              </span>
            )}
          </div>
          <p className="text-sm text-slate-600">
            Optimize PDFs for preview, pay via Yoco (if not Pro), then download and log your invoice.
          </p>
        </div>
        <label className="flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg cursor-pointer text-sm font-semibold transition shadow-sm">
          <Upload className="w-4 h-4" />
          <span>Upload PDF</span>
          <input type="file" accept="application/pdf" onChange={handleFileUpload} className="hidden" />
        </label>
      </div>

      {actionError && (
        <div className="w-full mb-4 p-3 rounded-lg bg-rose-50 border border-rose-200 text-sm text-rose-700 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {success && (
        <div className="w-full mb-4 p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-sm text-emerald-900 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>
              Download complete and invoice logged
              {invoiceRef ? ` (${invoiceRef})` : ''}.
            </span>
          </div>
          {onOpenDownloads && (
            <button
              type="button"
              onClick={onOpenDownloads}
              className="underline font-semibold text-xs"
            >
              Open Download Manager
            </button>
          )}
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
                  setPreview(null);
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
                  Optimization Preview Ready
                </p>
                <p className="text-sm mt-0.5">
                  New Size: <strong>{formatBytes(compressedSize)}</strong> ({savingsPercent}% smaller)
                </p>
              </div>
              <CheckCircle2 className="w-6 h-6 text-emerald-600 flex-shrink-0" />
            </div>
          )}

          <div className="flex items-center justify-between pt-4 border-t border-slate-200 gap-4 flex-wrap">
            <span className="text-xs text-slate-500">
              {preview
                ? `Preview ready (${formatBytes(preview.bytes)})`
                : '100% client-side processing in your browser.'}
            </span>

            <button
              type="button"
              disabled={compressing}
              onClick={handleCompressPreview}
              className="flex items-center gap-2 px-5 py-2.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white font-semibold rounded-lg transition text-sm"
            >
              <Eye className="w-4 h-4" />
              <span>
                {compressing
                  ? 'Compressing Preview...'
                  : preview
                    ? 'Re-generate Preview'
                    : 'Compress & Preview'}
              </span>
            </button>
          </div>
        </div>
      )}

      {preview && (
        <div className="w-full mt-6 p-4 bg-white border border-indigo-200 rounded-xl shadow-sm space-y-4">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Compressed Preview (Read-Only) — {preview.fileName}
              </h3>
              <p className="text-xs text-slate-500">
                {formatBytes(preview.bytes)}
                {preview.sha256 ? ` • SHA-256: ${preview.sha256.slice(0, 16)}…` : ''}
              </p>
            </div>

            <button
              type="button"
              disabled={downloading}
              onClick={handleDownloadOrPay}
              className="flex items-center gap-2 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-semibold rounded-lg transition shadow-md shadow-indigo-600/20 text-sm"
            >
              {isPro || redemptionToken ? (
                <Download className="w-4 h-4" />
              ) : (
                <CreditCard className="w-4 h-4" />
              )}
              <span>
                {downloading
                  ? 'Downloading & Logging...'
                  : isPro || redemptionToken
                    ? 'Download & Log Invoice'
                    : 'Pay R19.99 via Yoco & Download'}
              </span>
            </button>
          </div>

          <ProtectedCanvasPreview blob={preview.blob} fileName={preview.fileName} />
        </div>
      )}

      <ItemisedDownloadModal
        isOpen={itemisedModal.open}
        onClose={() => setItemisedModal((prev) => ({ ...prev, open: false }))}
        operation={itemisedModal.operation}
        artifactId={itemisedModal.artifactId}
        fileName={itemisedModal.fileName}
        outputBytes={itemisedModal.outputBytes}
        sha256={itemisedModal.sha256}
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