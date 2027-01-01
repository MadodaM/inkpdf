import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import { createWorker } from 'tesseract.js';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import {
  ScanText,
  Search,
  Download,
  Copy,
  Check,
  AlertTriangle,
  Eye,
  Sparkles,
  CheckCircle2,
  CreditCard,
} from 'lucide-react';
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
const API_BASE_URL =
  RAW_API_BASE ||
  (typeof window !== 'undefined' && window.location.hostname === 'inkpdf.co'
    ? 'https://api.inkpdf.co'
    : '');

const OPERATION = 'ocr_pdf';
const PENDING_ITEMISED_KEY = `inkpdf_pending_itemised_job_${OPERATION}`;
const REDEMPTION_TOKEN_KEY = `inkpdf_itemised_redemption_token_${OPERATION}`;
const PENDING_JOB_STORAGE_KEY = 'inkpdf_pending_job_id';
const CHECKOUT_CORRELATION_KEY = 'inkpdf_checkout_correlation';
const LAST_INVOICE_REF_KEY = 'inkpdf_last_invoice_ref';
const FREE_OCR_MAX_PAGES = 10;

const PREVIEW_DB_NAME = 'inkpdf_preview_blobs';
const PREVIEW_STORE = 'artifacts';
const OCR_ARTIFACT_CACHE = new Map();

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
    // ignore storage errors
  }
}

async function loadPreviewArtifact(artifactId) {
  if (!artifactId) return null;
  if (OCR_ARTIFACT_CACHE.has(artifactId)) {
    return OCR_ARTIFACT_CACHE.get(artifactId);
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
      OCR_ARTIFACT_CACHE.set(artifactId, record);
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

function createArtifactId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `ocr-${crypto.randomUUID()}`;
  }
  return `ocr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function computeSha256Hex(bytes) {
  if (typeof crypto === 'undefined' || !crypto.subtle) return '';
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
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

function searchOcrPages(pages, query) {
  const q = (query || '').trim().toLowerCase();
  if (!q) return [];

  return pages
    .filter((p) => (p.text || '').toLowerCase().includes(q))
    .map((p) => {
      const lower = p.text.toLowerCase();
      const idx = lower.indexOf(q);
      const start = Math.max(0, idx - 45);
      const end = Math.min(p.text.length, idx + q.length + 45);
      return {
        pageNumber: p.pageNumber,
        snippet: `${start > 0 ? '...' : ''}${p.text.slice(start, end)}${end < p.text.length ? '...' : ''}`,
      };
    });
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
      let pdfDoc = null;
      try {
        const buffer = await blob.arrayBuffer();
        const loadingTask = pdfjsLib.getDocument({ data: buffer });
        pdfDoc = await loadingTask.promise;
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
        if (pdfDoc && typeof pdfDoc.destroy === 'function') {
          await pdfDoc.destroy().catch(() => {});
        }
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

export default function PdfOcr({
  user,
  authToken: propAuthToken = '',
  isPro = false,
  hasValidSubscription = false,
  initialFile = null,
  onRequireAuth,
  onOperationComplete,
  onQuotaExceeded,
  onOpenProCheckout,
  onOpenInViewer,
  onOpenDownloads,
}) {
  const authToken = resolveAuthToken(propAuthToken);

  const [file, setFile] = useState(initialFile);
  const [pageCount, setPageCount] = useState(null);
  const [lang, setLang] = useState('eng');
  const [running, setRunning] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState({ percent: 0, stage: '' });
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const [invoiceRef, setInvoiceRef] = useState('');
  const [redeemStatus, setRedeemStatus] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [preview, setPreview] = useState(null);
  const [pagesText, setPagesText] = useState([]);
  const [fullText, setFullText] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [copied, setCopied] = useState(false);
  const [redemptionToken, setRedemptionToken] = useState(() => {
    if (typeof window === 'undefined') return '';
    return window.sessionStorage?.getItem(REDEMPTION_TOKEN_KEY) || '';
  });
  const [itemisedModal, setItemisedModal] = useState({
    open: false,
    operation: OPERATION,
    artifactId: null,
    fileName: 'searchable-document.pdf',
    outputBytes: 0,
    sha256: '',
  });

  const previewUrlRef = useRef('');
  const retryGuardRef = useRef(false);
  const authTokenRef = useRef(authToken);

  useEffect(() => {
    authTokenRef.current = authToken;
  }, [authToken]);

  useEffect(() => {
    previewUrlRef.current = preview?.url || '';
  }, [preview]);

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
    };
  }, []);

  const hasSubscription = Boolean(isPro || hasValidSubscription);
  const hasRedemptionToken = Boolean(redemptionToken);
  const isOverFreeLimit = typeof pageCount === 'number' && pageCount > FREE_OCR_MAX_PAGES;
  const requiresPaidOrSubForFile = isOverFreeLimit && !hasSubscription;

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
      setError('');
      try {
        await trackPdfOperation(OPERATION, {
          token: resolveAuthToken(authTokenRef.current),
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
          triggerDownload(url, cached.fileName || nextFileName || 'searchable-document.pdf');
          setTimeout(() => URL.revokeObjectURL(url), 15000);
        } else if (preview?.url) {
          triggerDownload(preview.url, preview.fileName || nextFileName || 'searchable-document.pdf');
        } else {
          setError(
            'Payment is logged, but the local searchable PDF is no longer in memory. Re-run OCR or open Download Manager to verify your invoice.'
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
        setRedeemStatus('');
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
          onRequireAuth?.('ocr');
        } else if (err?.isQuotaExceeded || err?.status === 429) {
          onQuotaExceeded?.();
        } else {
          setError(err?.message || 'Could not complete download after payment.');
        }
      } finally {
        setDownloading(false);
      }
    },
    [
      clearRedemptionToken,
      onOperationComplete,
      onRequireAuth,
      onQuotaExceeded,
      preview,
      redemptionToken,
      triggerDownload,
    ]
  );

  const openItemisedCheckout = useCallback(
    async (currentPreview = preview) => {
      const targetName =
        currentPreview?.fileName ||
        (file?.name
          ? `${file.name.replace(/\.pdf$/i, '')}-searchable.pdf`
          : 'searchable-document.pdf');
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
        fileName: targetName,
        sha256: currentPreview?.sha256 || '',
        invoiceReference: invoiceRef || null,
        createdAt: Date.now(),
      };
      writeSessionJson(CHECKOUT_CORRELATION_KEY, correlation);

      const job = {
        operation: OPERATION,
        artifactId,
        jobId: pendingJobId,
        fileName: targetName,
        outputBytes: currentPreview?.bytes || 0,
        sha256: currentPreview?.sha256 || '',
      };
      writeSessionJson(PENDING_ITEMISED_KEY, job);

      if (pendingJobId) {
        const cached = currentPreview?.blob
          ? {
              blob: currentPreview.blob,
              fileName: targetName,
              sha256: currentPreview.sha256 || '',
              createdAt: Date.now(),
            }
          : await loadPreviewArtifact(artifactId);
        if (cached?.blob) {
          OCR_ARTIFACT_CACHE.set(pendingJobId, cached);
          await savePreviewArtifact(pendingJobId, cached);
        }
      }

      setItemisedModal({ open: true, ...job });
    },
    [file?.name, invoiceRef, preview]
  );

  const redeemItemisedEntitlement = useCallback(
    async ({
      operation = OPERATION,
      artifactId = null,
      jobId = null,
      invoiceReference = '',
      targetName = 'searchable-document.pdf',
      autoDownload = false,
    } = {}) => {
      const token = resolveAuthToken(authTokenRef.current);
      setRedeeming(true);
      setRedeemStatus('Confirming R19.99 payment and unlocking download...');

      try {
        const res = await fetch(`${API_BASE_URL}/api/downloads/redeem`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            operation,
            artifactId,
            jobId: jobId || undefined,
            invoiceReference: invoiceReference || undefined,
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (res.status === 402) {
          clearRedemptionToken();
          setRedeemStatus('');
          setItemisedModal({
            open: true,
            operation,
            artifactId,
            fileName: targetName,
            outputBytes: preview?.bytes || 0,
            sha256: preview?.sha256 || '',
          });
          return false;
        }
        if (!res.ok) {
          throw new Error(data.error || `Could not redeem download entitlement (${res.status}).`);
        }

        const nextToken =
          data.redemptionToken || data.token || data.entitlementToken || '';

        if (!nextToken) {
          throw new Error(
            'Redemption succeeded, but no valid redemption token was returned by the server.'
          );
        }

        setRedemptionToken(nextToken);
        try {
          window.sessionStorage?.setItem(REDEMPTION_TOKEN_KEY, nextToken);
        } catch {
          // ignore
        }

        const loggedRef = data.invoiceReference || invoiceReference;
        const resolvedJobId = data.jobId || jobId;
        if (loggedRef || resolvedJobId) {
          const prevCorr = readSessionJson(CHECKOUT_CORRELATION_KEY);
          writeSessionJson(CHECKOUT_CORRELATION_KEY, {
            jobId: resolvedJobId || null,
            artifactId,
            fileName: targetName,
            sha256: prevCorr?.sha256 || preview?.sha256 || '',
            invoiceReference: loggedRef || null,
            createdAt: prevCorr?.createdAt || Date.now(),
          });
        }

        if (autoDownload) {
          await finalizePaidDownload({
            artifactId,
            jobId: resolvedJobId,
            nextFileName: targetName,
            nextRedemptionToken: nextToken,
            invoiceReference: loggedRef,
          });
        } else {
          setError('');
          setRedeemStatus('R19.99 entitlement confirmed! Ready to download your searchable PDF.');
          onOperationComplete?.();
        }
        return true;
      } catch (err) {
        setRedeemStatus('');
        setError(err?.message || 'Unable to complete itemised download redemption.');
        return false;
      } finally {
        setRedeeming(false);
      }
    },
    [clearRedemptionToken, finalizePaidDownload, onOperationComplete, preview]
  );

  useEffect(() => {
    if (initialFile) {
      setFile(initialFile);
      setPreview(null);
      setSuccess(false);
      setError('');
    }
  }, [initialFile]);

  // Post-checkout return for R19.99 itemised OCR download
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(
      url.hash.startsWith('#') ? url.hash.slice(1).split('?')[1] || '' : ''
    );

    const checkoutState =
      url.searchParams.get('checkout') ||
      url.searchParams.get('payment') ||
      url.searchParams.get('status') ||
      hashParams.get('checkout');
    const opFromQuery = url.searchParams.get('op') || hashParams.get('op');
    const refFromQuery =
      url.searchParams.get('ref') || url.searchParams.get('invoiceReference') || '';
    const jobIdFromQuery = url.searchParams.get('jobId') || '';

    const isSuccessReturn =
      checkoutState === 'itemised_success' ||
      checkoutState === 'success' ||
      checkoutState === 'paid';
    const isCancelledReturn =
      checkoutState === 'itemised_cancelled' || checkoutState === 'cancelled';

    if (!isSuccessReturn && !isCancelledReturn) return;
    if (opFromQuery && opFromQuery !== OPERATION) return;

    ['checkout', 'payment', 'status', 'op', 'ref', 'invoiceReference', 'jobId'].forEach((k) =>
      url.searchParams.delete(k)
    );
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);

    if (isCancelledReturn) {
      setRedeemStatus('');
      setError('Itemised R19.99 download checkout was cancelled. Your preview is still ready.');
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
      (file?.name
        ? `${file.name.replace(/\.pdf$/i, '')}-searchable.pdf`
        : 'searchable-document.pdf');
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

    redeemItemisedEntitlement({
      operation,
      artifactId,
      jobId,
      invoiceReference: resolvedRef,
      targetName,
      autoDownload: true,
    });
  }, [file?.name, redeemItemisedEntitlement]);

  useEffect(() => {
    let cancelled = false;

    async function inspectPages() {
      if (!file) {
        setPageCount(null);
        return;
      }

      let doc = null;
      try {
        const inspectBytes = new Uint8Array(await file.arrayBuffer());
        doc = await pdfjsLib.getDocument({ data: inspectBytes }).promise;
        if (!cancelled) {
          setPageCount(doc.numPages);
          setError('');
        }
      } catch {
        if (!cancelled) {
          setPageCount(null);
        }
      } finally {
        if (doc && typeof doc.destroy === 'function') {
          await doc.destroy().catch(() => {});
        }
      }
    }

    inspectPages();
    return () => {
      cancelled = true;
    };
  }, [file]);

  const handleRunOcrPreview = async () => {
    if (!file) {
      setError('Select a scanned or image-based PDF first.');
      return;
    }

    setError('');
    setSuccess(false);
    setCopied(false);
    setPagesText([]);
    setFullText('');

    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
    }
    setPreview(null);

    let ocrWorker = null;
    let pdfJsDoc = null;

    try {
      const pdfJsBytes = new Uint8Array(await file.arrayBuffer());
      const loadingTask = pdfjsLib.getDocument({ data: pdfJsBytes });
      pdfJsDoc = await loadingTask.promise;
      const totalPages = pdfJsDoc.numPages;
      setPageCount(totalPages);

      setRunning(true);
      setProgress({ percent: 3, stage: 'Preparing PDF pages...' });

      const pdfLibBuffer = await file.arrayBuffer();
      const pdfLibDoc = await PDFDocument.load(pdfLibBuffer);
      const font = await pdfLibDoc.embedFont(StandardFonts.Helvetica);

      const pageResults = [];
      const renderScale = 2;

      const ensureWorker = async () => {
        if (!ocrWorker) {
          setProgress({
            page: 1,
            totalPages,
            stage: 'Initializing Tesseract OCR engine...',
            percent: 8,
          });
          ocrWorker = await createWorker(lang);
        }
        return ocrWorker;
      };

      for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
        const page = await pdfJsDoc.getPage(pageNum);
        const baseViewport = page.getViewport({ scale: 1 });

        const textContent = await page.getTextContent();
        const existingText = textContent.items
          .map((item) => ('str' in item ? item.str : ''))
          .join(' ')
          .trim();

        if (existingText.length > 15) {
          pageResults.push({ pageNumber: pageNum, text: existingText, skippedOcr: true });
          setProgress({
            page: pageNum,
            totalPages,
            stage: `Page ${pageNum}/${totalPages}: native text already present`,
            percent: Math.round((pageNum / totalPages) * 100),
          });
          continue;
        }

        const renderViewport = page.getViewport({ scale: renderScale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(renderViewport.width);
        canvas.height = Math.ceil(renderViewport.height);

        const ctx = canvas.getContext('2d');
        await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;

        const worker = await ensureWorker();
        const {
          data: { text: rawText },
        } = await worker.recognize(canvas);

        canvas.width = 0;
        canvas.height = 0;

        const cleanedText = (rawText || '').replace(/\s+/g, ' ').trim();
        pageResults.push({ pageNumber: pageNum, text: cleanedText, skippedOcr: false });

        const targetPdfPage = pdfLibDoc.getPage(pageNum - 1);
        if (cleanedText && targetPdfPage) {
          const lines = (rawText || '')
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean);

          const pageHeight = baseViewport.height;
          const topMargin = 28;
          const lineHeight = Math.max(
            8,
            Math.min(12, (pageHeight - topMargin * 2) / Math.max(lines.length, 1))
          );

          lines.forEach((line, idx) => {
            const yPos = pageHeight - topMargin - idx * lineHeight;
            if (yPos < 16) return;

            const safeLine = line.replace(/[^\x20-\x7E]/g, ' ').slice(0, 140);
            if (!safeLine.trim()) return;

            const fontSize = Math.min(10, Math.max(6, lineHeight * 0.75));
            targetPdfPage.drawText(safeLine, {
              x: 24,
              y: yPos,
              size: fontSize,
              font,
              color: rgb(0, 0, 0),
              opacity: 0,
            });
          });
        }

        setProgress({
          page: pageNum,
          totalPages,
          stage: `Recognized page ${pageNum} of ${totalPages}`,
          percent: Math.round((pageNum / totalPages) * 100),
        });
      }

      const updatedBytes = await pdfLibDoc.save();
      const pdfBlob = new Blob([updatedBytes], { type: 'application/pdf' });
      const sha256 = await computeSha256Hex(updatedBytes);
      const artifactId = createArtifactId();
      const outName = file?.name
        ? `${file.name.replace(/\.pdf$/i, '')}-searchable.pdf`
        : 'searchable-document.pdf';

      const record = { blob: pdfBlob, fileName: outName, sha256, createdAt: Date.now() };
      OCR_ARTIFACT_CACHE.set(artifactId, record);
      await savePreviewArtifact(artifactId, record);
      try {
        const pendingId = window.sessionStorage?.getItem(PENDING_JOB_STORAGE_KEY);
        if (pendingId && pendingId !== artifactId) {
          OCR_ARTIFACT_CACHE.set(pendingId, record);
          await savePreviewArtifact(pendingId, record);
        }
      } catch {
        // ignore
      }

      const nextUrl = URL.createObjectURL(pdfBlob);
      const nextFullText = pageResults
        .map((p) => `--- Page ${p.pageNumber} ---\n${p.text}`)
        .join('\n\n');

      setPreview({
        artifactId,
        blob: pdfBlob,
        url: nextUrl,
        fileName: outName,
        bytes: pdfBlob.size,
        sha256,
      });
      setPagesText(pageResults);
      setFullText(nextFullText);
    } catch (err) {
      setError(err?.message || 'OCR processing failed.');
    } finally {
      if (ocrWorker) {
        await ocrWorker.terminate().catch(() => {});
      }
      if (pdfJsDoc && typeof pdfJsDoc.destroy === 'function') {
        await pdfJsDoc.destroy().catch(() => {});
      }
      setRunning(false);
    }
  };

  const handleDownloadOrPay = async () => {
    if (!preview || downloading) return;

    const needsPaidOrSub =
      typeof pageCount === 'number' && pageCount > FREE_OCR_MAX_PAGES && !hasSubscription;

    if (!hasSubscription && !authToken && !user) {
      onRequireAuth?.('ocr');
      return;
    }

    if (hasSubscription || !needsPaidOrSub || hasRedemptionToken) {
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
        nextFileName: preview?.fileName || 'searchable-document.pdf',
        nextRedemptionToken: nextToken,
        invoiceReference: payload?.invoiceReference || '',
      });
    },
    [finalizePaidDownload, preview]
  );

  const matches = searchOcrPages(pagesText, searchQuery);

  const handleCopyText = async () => {
    if (!fullText) return;
    await navigator.clipboard.writeText(fullText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const downloadName =
    preview?.fileName ||
    (file?.name
      ? `${file.name.replace(/\.pdf$/i, '')}-searchable.pdf`
      : 'searchable-document.pdf');

  const canDownloadFreeOrEntitled =
    hasSubscription || !requiresPaidOrSubForFile || hasRedemptionToken;

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="p-2 rounded-lg bg-indigo-50 text-indigo-600 border border-indigo-200">
            <ScanText className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-lg font-bold text-slate-900">
                OCR Searchable PDF {hasSubscription ? '(Subscription Active)' : '(Free ≤10 Pages)'}
              </h2>
            </div>
            <p className="text-xs text-slate-500">
              Preview searchable OCR text in your browser, pay via Yoco only when downloading &gt;10 pages without Pro.
            </p>
          </div>
        </div>
        {hasSubscription ? (
          <span className="inline-flex items-center gap-1 text-xs px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 font-semibold">
            <Sparkles className="w-3.5 h-3.5" />
            <span>Active Subscription • Unlimited pages</span>
          </span>
        ) : (
          <span className="text-xs px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold">
            Free ≤ {FREE_OCR_MAX_PAGES} pages • R19.99 &gt; {FREE_OCR_MAX_PAGES} pages
          </span>
        )}
      </div>

      {!hasSubscription && !success && (
        <div className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-50/80 border border-amber-200 text-xs text-amber-900">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <p className="font-semibold">
              {requiresPaidOrSubForFile
                ? `This PDF has ${pageCount} pages (> ${FREE_OCR_MAX_PAGES}) — R19.99 or a valid subscription is required to download`
                : `Free up to ${FREE_OCR_MAX_PAGES} pages • R19.99 or valid subscription above ${FREE_OCR_MAX_PAGES} pages`}
            </p>
            <p className="text-amber-800 leading-relaxed">
              PDFs of {FREE_OCR_MAX_PAGES} pages or fewer are free (subject to quota). Over {FREE_OCR_MAX_PAGES} pages requires a valid subscription or a one-time R19.99 itemised unlock at download.
            </p>
          </div>
        </div>
      )}

      {success && (
        <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 font-medium">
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
              className="underline font-semibold"
            >
              Open Download Manager
            </button>
          )}
        </div>
      )}

      {redeemStatus && (
        <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200 text-xs text-indigo-900 font-medium">
          {redeemStatus}
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <label className="sm:col-span-2 flex flex-col gap-1 text-xs font-semibold text-slate-700">
          <span>
            Scanned PDF File
            {typeof pageCount === 'number' ? ` (${pageCount} ${pageCount === 1 ? 'page' : 'pages'})` : ''}
          </span>
          <input
            type="file"
            accept="application/pdf,.pdf"
            onChange={(e) => {
              setFile(e.target.files?.[0] || null);
              setPreview(null);
              setSuccess(false);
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
          onClick={handleRunOcrPreview}
          disabled={running || redeeming || !file}
          className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-semibold transition"
        >
          <Eye className="w-4 h-4" />
          <span>
            {running
              ? `Processing (${progress.percent}%)...`
              : preview
                ? 'Re-run OCR Preview'
                : 'Run OCR & Preview'}
          </span>
        </button>

        {preview && onOpenInViewer && preview.blob && (
          <button
            type="button"
            onClick={() =>
              onOpenInViewer({
                blob: preview.blob,
                fileName: downloadName,
                pages: pagesText,
                fullText,
              })
            }
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-300 text-slate-800 text-xs font-semibold transition"
          >
            <Eye className="w-4 h-4" />
            <span>Open in Viewer</span>
          </button>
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

      {preview && (
        <div className="p-4 bg-white border border-indigo-200 rounded-xl shadow-sm space-y-4">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Searchable PDF Preview (Read-Only) — {preview.fileName}
              </h3>
              <p className="text-xs text-slate-500">
                {(preview.bytes / 1024).toFixed(1)} KB
                {preview.sha256 ? ` • SHA-256: ${preview.sha256.slice(0, 16)}…` : ''}
              </p>
            </div>

            <button
              type="button"
              disabled={downloading || redeeming}
              onClick={handleDownloadOrPay}
              className="inline-flex items-center gap-2 px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-semibold rounded-lg transition shadow-md shadow-indigo-600/20 text-xs"
            >
              {canDownloadFreeOrEntitled ? (
                <Download className="w-4 h-4" />
              ) : (
                <CreditCard className="w-4 h-4" />
              )}
              <span>
                {downloading
                  ? 'Downloading & Logging...'
                  : canDownloadFreeOrEntitled
                    ? 'Download & Log Invoice'
                    : 'Pay R19.99 via Yoco & Download'}
              </span>
            </button>
          </div>

          <ProtectedCanvasPreview blob={preview.blob} fileName={preview.fileName} />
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
                <div
                  key={m.pageNumber}
                  className="p-2.5 rounded-lg bg-amber-50/70 border border-amber-200 text-xs"
                >
                  <span className="font-bold text-amber-900">Page {m.pageNumber}: </span>
                  <span className="text-slate-700">{m.snippet}</span>
                </div>
              ))}
            </div>
          )}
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
        apiBaseUrl={API_BASE_URL}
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