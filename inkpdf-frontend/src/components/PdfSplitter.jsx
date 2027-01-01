import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Upload,
  Scissors,
  FileText,
  Download,
  CheckCircle2,
  AlertCircle,
  Eye,
  CreditCard,
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import { extractPages } from '../utils/pdfEngine';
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

const OPERATION = 'split';
const PENDING_ITEMISED_KEY = `inkpdf_pending_itemised_job_${OPERATION}`;
const REDEMPTION_TOKEN_KEY = `inkpdf_itemised_redemption_token_${OPERATION}`;
const PENDING_JOB_STORAGE_KEY = 'inkpdf_pending_job_id';
const CHECKOUT_CORRELATION_KEY = 'inkpdf_checkout_correlation';
const LAST_INVOICE_REF_KEY = 'inkpdf_last_invoice_ref';

const PREVIEW_DB_NAME = 'inkpdf_preview_blobs';
const PREVIEW_STORE = 'artifacts';

// Module-level blob registry for same-tab preview -> checkout -> download survival
const SPLIT_ARTIFACT_CACHE = new Map();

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
  if (SPLIT_ARTIFACT_CACHE.has(artifactId)) {
    return SPLIT_ARTIFACT_CACHE.get(artifactId);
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
      SPLIT_ARTIFACT_CACHE.set(artifactId, record);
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

async function computeSha256Hex(bytes) {
  if (typeof crypto === 'undefined' || !crypto.subtle) return '';
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function createArtifactId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `split-${crypto.randomUUID()}`;
  }
  return `split-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// Zero-dependency CRC-32 + STORE ZIP archive builder for browser PDF bundles
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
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
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x0021, true);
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

function ProtectedCanvasPreview({ blob, fileName }) {
  const containerRef = useRef(null);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState('');
  const [pageCount, setPageCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const container = containerRef.current;
    if (!blob || !container) return;

    if (blob.type === 'application/zip') {
      setPageCount(0);
      setRenderError('');
      setRendering(false);
      container.innerHTML = '';
      return;
    }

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

  if (blob?.type === 'application/zip') {
    return (
      <div className="p-4 rounded-lg border border-slate-200 bg-slate-50 text-xs text-slate-600 text-center">
        ZIP archive preview ready for <strong>{fileName}</strong>. Pay or download to save the bundled pages.
      </div>
    );
  }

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

export default function PdfSplitter({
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

  const [pdfBytes, setPdfBytes] = useState(null);
  const [fileName, setFileName] = useState('');
  const [totalPages, setTotalPages] = useState(0);
  const [pageRange, setPageRange] = useState('');
  const [splitMode, setSplitMode] = useState('range'); // 'range' | 'all'
  const [processing, setProcessing] = useState(false);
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
    fileName: 'Extracted.pdf',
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
          triggerDownload(url, cached.fileName || nextFileName || 'Extracted.pdf');
          setTimeout(() => URL.revokeObjectURL(url), 15000);
        } else if (preview?.url) {
          triggerDownload(preview.url, preview.fileName || nextFileName || 'Extracted.pdf');
        } else {
          setActionError(
            'Payment is logged, but the local split PDF is no longer in memory. Re-generate the preview or open Download Manager to verify your invoice.'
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
    setPreview(null);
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
      (fileName ? `Extracted-${fileName}` : 'Extracted.pdf');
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

  const openItemisedCheckout = async (currentPreview = preview) => {
    const baseName = stripPdfExtension(fileName);
    const defaultName =
      splitMode === 'all' ? `Split-${baseName}.zip` : `Extracted-${fileName || 'document.pdf'}`;
    const artifactId = currentPreview?.artifactId || createArtifactId();
    const outFileName = currentPreview?.fileName || defaultName;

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
        SPLIT_ARTIFACT_CACHE.set(pendingJobId, cached);
        await savePreviewArtifact(pendingJobId, cached);
      }
    }

    setItemisedModal({ open: true, ...job });
  };

  const handleSplitPreview = async () => {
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
      let blob;
      let outBytes;
      let outName;

      if (splitMode === 'range') {
        outBytes = await extractPages(pdfBytes.slice(), indices);
        blob = new Blob([outBytes], { type: 'application/pdf' });
        outName = `Extracted-${fileName || 'document.pdf'}`;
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
        blob = buildZipBlob(zipEntries);
        outBytes = new Uint8Array(await blob.arrayBuffer());
        outName = `Split-${baseName}.zip`;
      }

      const sha256 = await computeSha256Hex(outBytes);
      const artifactId = createArtifactId();
      const record = { blob, fileName: outName, sha256, createdAt: Date.now() };

      SPLIT_ARTIFACT_CACHE.set(artifactId, record);
      await savePreviewArtifact(artifactId, record);
      try {
        const pendingId = window.sessionStorage?.getItem(PENDING_JOB_STORAGE_KEY);
        if (pendingId && pendingId !== artifactId) {
          SPLIT_ARTIFACT_CACHE.set(pendingId, record);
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
      console.error('Split preview error:', err);
      setActionError(err.message || 'Failed to generate split preview.');
    } finally {
      setProcessing(false);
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
        nextFileName: preview?.fileName || 'Extracted.pdf',
        nextRedemptionToken: nextToken,
        invoiceReference: payload?.invoiceReference || '',
      });
    },
    [finalizePaidDownload, preview]
  );

  return (
    <div className="flex flex-col items-center w-full max-w-4xl mx-auto p-6 bg-[#fdfbf7] rounded-2xl text-slate-900 border border-slate-200 shadow-xl">
      <div className="flex items-center justify-between w-full mb-6 pb-4 border-b border-slate-200 gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-xl font-bold text-indigo-600">PDF Splitter &amp; Page Extractor</h2>
            {!isPro && (
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-semibold">
                Preview free • R19.99 / download
              </span>
            )}
          </div>
          <p className="text-sm text-slate-600">
            Extract page ranges or bundle every page into a ZIP, preview first, pay via Yoco (if not Pro), then download.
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
                setPreview(null);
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
                setPreview(null);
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
                  setPreview(null);
                  setSuccess(false);
                }}
                placeholder="e.g. 1-3, 5, 7-10"
                className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-lg text-sm text-slate-900 focus:outline-none focus:border-indigo-600"
              />
            </div>
          )}

          <div className="flex items-center justify-between pt-4 border-t border-slate-200 gap-4 flex-wrap">
            <span className="text-xs text-slate-500">
              {preview
                ? `Preview ready (${(preview.bytes / 1024).toFixed(1)} KB)`
                : 'Ready to split for preview'}
            </span>

            <button
              type="button"
              disabled={processing}
              onClick={handleSplitPreview}
              className="flex items-center gap-2 px-5 py-2.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white font-semibold rounded-lg transition text-sm"
            >
              <Eye className="w-4 h-4" />
              <span>
                {processing
                  ? 'Generating Preview...'
                  : preview
                    ? 'Re-generate Preview'
                    : 'Split & Preview'}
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
                Split Preview (Read-Only) — {preview.fileName}
              </h3>
              <p className="text-xs text-slate-500">
                {(preview.bytes / 1024).toFixed(1)} KB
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