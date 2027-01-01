import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Upload,
  PenTool,
  Type,
  Image as ImageIcon,
  Eraser,
  Download,
  Send,
  CheckCircle2,
  FileText,
  Plus,
  Trash2,
  Lock,
  ShieldCheck,
  AlertCircle,
  Users,
  Copy,
  Clock,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  MapPin,
  MessageSquare,
  Eye,
  CreditCard,
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import { signPDF } from '../utils/pdfEngine';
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

const OPERATION = 'sign';
const PENDING_ITEMISED_KEY = `inkpdf_pending_itemised_job_${OPERATION}`;
const REDEMPTION_TOKEN_KEY = `inkpdf_itemised_redemption_token_${OPERATION}`;
const PENDING_JOB_STORAGE_KEY = 'inkpdf_pending_job_id';
const CHECKOUT_CORRELATION_KEY = 'inkpdf_checkout_correlation';
const LAST_INVOICE_REF_KEY = 'inkpdf_last_invoice_ref';
const ENVELOPE_OPS = new Set(['envelope', 'envelope_send']);

const PREVIEW_DB_NAME = 'inkpdf_preview_blobs';
const PREVIEW_STORE = 'artifacts';
const SIGN_ARTIFACT_CACHE = new Map();

const TYPED_FONTS = [
  { id: 'cursive-1', label: 'Classic Script', css: 'italic Georgia, "Times New Roman", serif' },
  { id: 'cursive-2', label: 'Modern Brush', css: 'italic "Trebuchet MS", cursive, sans-serif' },
  { id: 'clean-1', label: 'Formal Serif', css: '"Palatino Linotype", "Book Antiqua", serif' },
];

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
  if (SIGN_ARTIFACT_CACHE.has(artifactId)) {
    return SIGN_ARTIFACT_CACHE.get(artifactId);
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
      SIGN_ARTIFACT_CACHE.set(artifactId, record);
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
    return `sign-${crypto.randomUUID()}`;
  }
  return `sign-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function extractSigningToken(explicitToken) {
  if (explicitToken) return String(explicitToken);
  if (typeof window === 'undefined') return null;
  const match = window.location.pathname.match(/^\/sign\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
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

async function sha256Hex(bytes) {
  if (typeof crypto === 'undefined' || !crypto.subtle) return '';
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function renderTypedSignatureToPng(text, fontCss, inkColor = '#1e1b4b') {
  const canvas = document.createElement('canvas');
  canvas.width = 500;
  canvas.height = 160;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const cleanText = (text || '').trim();
  if (!cleanText) return null;

  ctx.fillStyle = inkColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `600 44px ${fontCss}`;
  ctx.fillText(cleanText, canvas.width / 2, canvas.height / 2 + 4, canvas.width - 40);

  return canvas.toDataURL('image/png');
}

function removeLightBackground(ctx, width, height, threshold = 195) {
  const imgData = ctx.getImageData(0, 0, width, height);
  const data = imgData.data;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const minChannel = Math.min(r, g, b);
    const maxChannel = Math.max(r, g, b);
    if (minChannel >= threshold && maxChannel - minChannel <= 28) {
      data[i + 3] = 0;
    }
  }
  ctx.putImageData(imgData, 0, 0);
}

function loadImageToPng(dataUrl, signal, { cleanPaperBg = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Signature load cancelled.'));
      return;
    }

    const img = new Image();
    const timer = window.setTimeout(() => {
      img.src = '';
      reject(new Error('Timed out loading signature image.'));
    }, 10000);

    const onAbort = () => {
      window.clearTimeout(timer);
      img.src = '';
      reject(new Error('Signature load cancelled.'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    img.onload = () => {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);

      const canvas = document.createElement('canvas');
      canvas.width = 500;
      canvas.height = 160;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Canvas context unavailable.'));
        return;
      }

      ctx.clearRect(0, 0, canvas.width, canvas.height);

      const pad = 12;
      const maxW = canvas.width - pad * 2;
      const maxH = canvas.height - pad * 2;
      const scale = Math.min(maxW / (img.width || 1), maxH / (img.height || 1));
      const drawW = (img.width || 1) * scale;
      const drawH = (img.height || 1) * scale;
      const dx = (canvas.width - drawW) / 2;
      const dy = (canvas.height - drawH) / 2;

      ctx.drawImage(img, dx, dy, drawW, drawH);
      if (cleanPaperBg) {
        removeLightBackground(ctx, canvas.width, canvas.height);
      }
      resolve(canvas.toDataURL('image/png'));
    };

    img.onerror = () => {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('Could not load signature image.'));
    };

    img.src = dataUrl;
  });
}

async function dataUrlToUint8Array(dataUrl) {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  return new Uint8Array(await blob.arrayBuffer());
}

function uint8ToBase64(bytes) {
  if (!bytes || !bytes.length) return '';
  const chunkSize = 0x8000;
  const chunks = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    let part = '';
    for (let j = 0; j < slice.length; j++) {
      part += String.fromCharCode(slice[j]);
    }
    chunks.push(part);
  }
  return btoa(chunks.join(''));
}

async function finalizeEnvelopePdfOnServer(
  envelopeId,
  signedPdfBytes,
  token,
  { updateDocHash = false } = {}
) {
  if (!envelopeId || !signedPdfBytes || !token) return null;
  const res = await fetch(
    `${API_BASE}/api/envelopes/${encodeURIComponent(envelopeId)}/finalize-pdf`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        pdfBase64: uint8ToBase64(signedPdfBytes),
        updateDocHash,
      }),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Failed to finalize PDF (${res.status}).`);
  }
  return data;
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

export default function PdfSigner({
  initialFile = null,
  signingToken: propSigningToken = null,
  authToken: propAuthToken = '',
  onEnvelopeCreated,
  onOperationComplete,
  onQuotaExceeded,
  onRequireAuth,
  onOpenProCheckout,
  onOpenDownloads,
  envelopeQuota = { used: 0, limit: 1 },
  tier = 'free',
}) {
  const signingToken = extractSigningToken(propSigningToken);
  const isEnvelopeMode = Boolean(signingToken);
  const authToken = resolveAuthToken(propAuthToken);
  const isPro = tier === 'pro';

  const [pdfFile, setPdfFile] = useState(null);
  const [pdfBytes, setPdfBytes] = useState(null);
  const [fileName, setFileName] = useState('');

  // Preview-first signed PDF artifact (non-envelope mode)
  const [preview, setPreview] = useState(null);
  const [downloading, setDownloading] = useState(false);
  const [invoiceRef, setInvoiceRef] = useState('');
  const [redemptionToken, setRedemptionToken] = useState(() => {
    if (typeof window === 'undefined') return '';
    return window.sessionStorage?.getItem(REDEMPTION_TOKEN_KEY) || '';
  });

  // Itemised R19.99 per-download modal state
  const [itemisedModal, setItemisedModal] = useState({
    open: false,
    operation: OPERATION,
    artifactId: null,
    fileName: 'document.pdf',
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

  // Multi-sign envelope builder state (owner dispatch)
  const [builderOpen, setBuilderOpen] = useState(false);
  const [envelopeTitle, setEnvelopeTitle] = useState('');
  const [routingMode, setRoutingMode] = useState('sequential');
  const [expiresAt, setExpiresAt] = useState('');
  const [recipients, setRecipients] = useState([
    { name: '', email: '', phone_e164: '', whatsapp_opt_in: false, role_name: 'signer', routing_order: 1 },
    { name: '', email: '', phone_e164: '', whatsapp_opt_in: false, role_name: 'approver', routing_order: 2 },
  ]);
  const [creatingEnvelope, setCreatingEnvelope] = useState(false);
  const [createdEnvelope, setCreatedEnvelope] = useState(null);

  // Envelope inbox state (owner view: In Progress / Completed / Expired)
  const [showInbox, setShowInbox] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');
  const [envelopes, setEnvelopes] = useState([]);
  const [envelopesLoading, setEnvelopesLoading] = useState(false);
  const [envelopesError, setEnvelopesError] = useState('');
  const [expandedEnvelopeId, setExpandedEnvelopeId] = useState(null);
  const [envelopeDetails, setEnvelopeDetails] = useState({});
  const [recipientWaEdits, setRecipientWaEdits] = useState({});
  const [waBusyKey, setWaBusyKey] = useState('');
  const [waFeedback, setWaFeedback] = useState({});

  const loadEnvelopes = useCallback(
    async (filter = statusFilter) => {
      if (!authToken || isEnvelopeMode) return;
      setEnvelopesLoading(true);
      setEnvelopesError('');
      try {
        const qs =
          filter === 'in_progress'
            ? '?status=sent,in_progress'
            : filter === 'all'
            ? ''
            : `?status=${encodeURIComponent(filter)}`;
        const res = await fetch(`${API_BASE}/api/envelopes${qs}`, {
          headers: { Authorization: `Bearer ${authToken}` },
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || 'Failed to load envelopes.');
        }
        setEnvelopes(Array.isArray(data.envelopes) ? data.envelopes : []);
      } catch (err) {
        setEnvelopesError(err.message || 'Unable to load envelopes.');
      } finally {
        setEnvelopesLoading(false);
      }
    },
    [authToken, isEnvelopeMode, statusFilter]
  );

  useEffect(() => {
    if (showInbox && authToken && !isEnvelopeMode) {
      loadEnvelopes(statusFilter);
    }
  }, [showInbox, statusFilter, authToken, isEnvelopeMode, loadEnvelopes]);

  const toggleEnvelopeDetail = async (envelopeId) => {
    if (expandedEnvelopeId === envelopeId) {
      setExpandedEnvelopeId(null);
      return;
    }
    setExpandedEnvelopeId(envelopeId);
    if (envelopeDetails[envelopeId] || !authToken) return;
    try {
      const res = await fetch(`${API_BASE}/api/envelopes/${encodeURIComponent(envelopeId)}`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setEnvelopeDetails((prev) => ({ ...prev, [envelopeId]: data }));
        const seedEdits = {};
        for (const r of data.recipients || []) {
          seedEdits[r.id] = {
            phone_e164: r.phone_e164 || '',
            whatsapp_opt_in: Boolean(r.whatsapp_opt_in),
          };
        }
        setRecipientWaEdits((prev) => ({ ...prev, ...seedEdits }));
      }
    } catch {
      // Keep card expanded even if audit fetch fails
    }
  };

  const handleSaveRecipientWhatsApp = async (envelopeId, recipientId) => {
    if (!authToken || !envelopeId || !recipientId) return;
    const edit = recipientWaEdits[recipientId];
    if (!edit) return;
    const key = `save:${recipientId}`;
    setWaBusyKey(key);
    setWaFeedback((prev) => ({ ...prev, [recipientId]: '' }));
    try {
      const res = await fetch(
        `${API_BASE}/api/envelopes/${encodeURIComponent(envelopeId)}/recipients/${encodeURIComponent(recipientId)}/whatsapp`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({
            phone_e164: edit.phone_e164 || null,
            whatsapp_opt_in: Boolean(edit.whatsapp_opt_in),
          }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to update WhatsApp settings.');
      }
      setWaFeedback((prev) => ({ ...prev, [recipientId]: 'Saved WhatsApp preferences.' }));
      loadEnvelopes(statusFilter);
    } catch (err) {
      setWaFeedback((prev) => ({ ...prev, [recipientId]: err.message || 'Update failed.' }));
    } finally {
      setWaBusyKey('');
    }
  };

  const handleResendWhatsApp = async (envelopeId, recipientId) => {
    if (!authToken || !envelopeId || !recipientId) return;
    const key = `resend:${recipientId}`;
    setWaBusyKey(key);
    setWaFeedback((prev) => ({ ...prev, [recipientId]: '' }));
    try {
      const res = await fetch(`${API_BASE}/api/envelopes/${encodeURIComponent(envelopeId)}/notify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          event_type: 'reminder',
          recipient_id: recipientId,
          channels: ['whatsapp'],
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to resend WhatsApp notification.');
      }
      const waStatus = data?.results?.[0]?.whatsapp;
      const msg = waStatus?.sent
        ? `WhatsApp queued (${waStatus.wamid || 'sent'}).`
        : waStatus?.skipped
        ? `Skipped: ${waStatus.skipped}`
        : 'WhatsApp resend requested.';
      setWaFeedback((prev) => ({ ...prev, [recipientId]: msg }));
    } catch (err) {
      setWaFeedback((prev) => ({ ...prev, [recipientId]: err.message || 'Resend failed.' }));
    } finally {
      setWaBusyKey('');
    }
  };

  const [downloadingEnvelopeId, setDownloadingEnvelopeId] = useState(null);
  const [envelopeDownloadErrors, setEnvelopeDownloadErrors] = useState({});

  const downloadEnvelopePdf = async (env) => {
    if (!env?.id || downloadingEnvelopeId) return;

    if (!authToken) {
      onRequireAuth?.();
      setEnvelopeDownloadErrors((prev) => ({
        ...prev,
        [env.id]: 'Sign in required to download the signed PDF.',
      }));
      return;
    }

    setDownloadingEnvelopeId(env.id);
    setEnvelopeDownloadErrors((prev) => ({ ...prev, [env.id]: '' }));

    try {
      const res = await fetch(`${API_BASE}/api/envelopes/${encodeURIComponent(env.id)}/download`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });

      if (res.status === 404) {
        setEnvelopeDownloadErrors((prev) => ({
          ...prev,
          [env.id]: 'Finalized PDF is not available yet for this envelope.',
        }));
        return;
      }

      if (res.status === 401) {
        onRequireAuth?.();
        throw new Error('Session expired. Please sign in again.');
      }

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Download failed (${res.status}).`);
      }

      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const match = disposition.match(/filename="?([^";]+)"?/i);
      const safeTitle =
        String(env.title || 'envelope')
          .replace(/[^a-zA-Z0-9._-]+/g, '_')
          .replace(/^_+|_+$/g, '') || 'envelope';
      const filename = match?.[1] || `Signed-${safeTitle}.pdf`;

      const url = URL.createObjectURL(blob);
      triggerDownload(url, filename);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setEnvelopeDownloadErrors((prev) => ({
        ...prev,
        [env.id]: err.message || 'Unable to download PDF.',
      }));
    } finally {
      setDownloadingEnvelopeId(null);
    }
  };

  // Tier 6 envelope magic-link state
  const [envelopeSession, setEnvelopeSession] = useState(null);
  const [envelopeLoading, setEnvelopeLoading] = useState(isEnvelopeMode);
  const [envelopeError, setEnvelopeError] = useState('');
  const [envelopeSubmitted, setEnvelopeSubmitted] = useState(false);
  const [envelopeResult, setEnvelopeResult] = useState(null);
  const [envelopeLinkState, setEnvelopeLinkState] = useState(null);

  // Signature creation mode: 'draw' | 'type' | 'upload'
  const [sigMode, setSigMode] = useState('draw');
  const [isDrawing, setIsDrawing] = useState(false);
  const [hasDrawnSignature, setHasDrawnSignature] = useState(false);

  // Typed signature state
  const [typedName, setTypedName] = useState('');
  const [selectedFontId, setSelectedFontId] = useState(TYPED_FONTS[0].id);

  // Uploaded signature image state
  const [uploadedSigDataUrl, setUploadedSigDataUrl] = useState('');
  const [uploadedSigName, setUploadedSigName] = useState('');
  const [cleanPaperBg, setCleanPaperBg] = useState(true);

  // Placement & Fill & Sign fields
  const [pageIndex, setPageIndex] = useState(0);
  const [sigX, setSigX] = useState(107);
  const [sigY, setSigY] = useState(185);
  const [sigWidth, setSigWidth] = useState(160);
  const [sigHeight, setSigHeight] = useState(70);

  // Interactive pin placement state (PDF points, bottom-left origin)
  const [numPages, setNumPages] = useState(1);
  const [pdfScale, setPdfScale] = useState(1.1);
  const [pdfPageSize, setPdfPageSize] = useState({ width: 595, height: 842 });
  const [pinPlacement, setPinPlacement] = useState({
    page: 1,
    xRatio: 0.18,
    yRatio: 0.78,
    pdfX: 107,
    pdfY: 185,
  });
  const [recipientPins, setRecipientPins] = useState({});
  const [activePinRecipientIdx, setActivePinRecipientIdx] = useState(0);

  // Fillable form / text fields
  const [formFields, setFormFields] = useState([
    {
      id: 'field-date',
      label: 'Date',
      type: 'date',
      required: false,
      value: new Date().toISOString().slice(0, 10),
      x: 100,
      y: 185,
      page: 1,
      fontSize: 11,
    },
  ]);
  const [newFieldLabel, setNewFieldLabel] = useState('');
  const [newFieldValue, setNewFieldValue] = useState('');

  const [signing, setSigning] = useState(false);
  const [success, setSuccess] = useState(false);
  const [actionError, setActionError] = useState('');

  const sigCanvasRef = useRef(null);
  const imageAbortRef = useRef(null);
  const pdfPreviewCanvasRef = useRef(null);
  const pdfContainerRef = useRef(null);

  useEffect(() => {
    setSuccess(false);
    setActionError('');
  }, [sigMode, typedName, selectedFontId, uploadedSigDataUrl, formFields, pageIndex, sigX, sigY]);

  useEffect(() => {
    return () => {
      imageAbortRef.current?.abort();
    };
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
          if (artifactId && authToken) {
            const bytes = new Uint8Array(await cached.blob.arrayBuffer());
            await finalizeEnvelopePdfOnServer(artifactId, bytes, authToken).catch((err) =>
              console.error('Finalize PDF upload error:', err)
            );
          }
          const url = URL.createObjectURL(cached.blob);
          triggerDownload(url, cached.fileName || nextFileName || 'Signed.pdf');
          setTimeout(() => URL.revokeObjectURL(url), 15000);
        } else if (preview?.url) {
          triggerDownload(preview.url, preview.fileName || nextFileName || 'Signed.pdf');
        } else {
          setActionError(
            'Payment is logged, but the local signed PDF is no longer in memory. Re-generate the preview or open Download Manager to verify your invoice.'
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

  // Post-checkout return for R19.99 itemised sign download
  useEffect(() => {
    if (typeof window === 'undefined' || isEnvelopeMode) return;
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
    if (!operation || ENVELOPE_OPS.has(operation) || operation !== OPERATION) return;

    const artifactId = pending?.artifactId || correlation?.artifactId || null;
    const jobId =
      jobIdFromQuery ||
      correlation?.jobId ||
      window.sessionStorage?.getItem(PENDING_JOB_STORAGE_KEY) ||
      null;
    const targetName =
      pending?.fileName ||
      correlation?.fileName ||
      (fileName ? `Signed-${fileName}` : 'Signed.pdf');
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
  }, [authToken, clearRedemptionToken, fileName, finalizePaidDownload, isEnvelopeMode]);

  // Render active PDF page on the pin-drop preview canvas when pdfjsLib is available
  useEffect(() => {
    let cancelled = false;
    async function renderPreviewPage() {
      if (!pdfBytes || !pdfPreviewCanvasRef.current) return;
      if (!pdfjsLib?.getDocument) return;

      try {
        const loadingTask = pdfjsLib.getDocument({ data: pdfBytes.slice() });
        const doc = await loadingTask.promise;
        if (cancelled) return;
        setNumPages(doc.numPages || 1);

        const safePage = Math.min(Math.max(1, Number(pageIndex) + 1), doc.numPages || 1);
        const page = await doc.getPage(safePage);
        if (cancelled) return;

        const unscaled = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: pdfScale });
        const canvas = pdfPreviewCanvasRef.current;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        setPdfPageSize({ width: unscaled.width, height: unscaled.height });

        await page.render({ canvasContext: ctx, viewport }).promise;
      } catch {
        // Fallback stage remains clickable
      }
    }
    renderPreviewPage();
    return () => {
      cancelled = true;
    };
  }, [pdfBytes, pageIndex, pdfScale]);

  const handlePinDrop = (e) => {
    const stage = pdfContainerRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const xRatio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const yRatio = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));

    const sigWpt = Number(sigWidth) || 160;
    const sigHpt = Number(sigHeight) || 70;
    const pdfX = Math.round(
      Math.min(Math.max(0, pdfPageSize.width - sigWpt), xRatio * pdfPageSize.width)
    );
    const pdfY = Math.round(
      Math.min(
        Math.max(0, pdfPageSize.height - sigHpt),
        Math.max(0, (1 - yRatio) * pdfPageSize.height - sigHpt * 0.5)
      )
    );

    const nextPin = {
      page: Number(pageIndex) + 1,
      xRatio,
      yRatio,
      pdfX,
      pdfY,
    };

    setPinPlacement(nextPin);
    setSigX(pdfX);
    setSigY(pdfY);
    setPreview(null);

    if (!isEnvelopeMode && builderOpen) {
      setRecipientPins((prev) => ({
        ...prev,
        [activePinRecipientIdx]: nextPin,
      }));
    }
  };

  const handleSigModeChange = (nextMode) => {
    if (sigMode === 'draw' && nextMode !== 'draw') {
      const canvas = sigCanvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (canvas && ctx) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      setHasDrawnSignature(false);
      setIsDrawing(false);
    }
    setSigMode(nextMode);
  };

  // Load Tier 6 envelope session + source PDF (when available) on /sign/:token
  useEffect(() => {
    if (!signingToken) {
      setEnvelopeLoading(false);
      return;
    }

    let cancelled = false;
    async function loadSession() {
      setEnvelopeLoading(true);
      setEnvelopeError('');
      setEnvelopeLinkState(null);
      try {
        const res = await fetch(`${API_BASE}/api/envelopes/sign/${encodeURIComponent(signingToken)}`);
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 || res.status === 410) {
          if (!cancelled) {
            setEnvelopeLinkState({
              status: data.status || (res.status === 410 ? 'expired' : 'signed'),
              title: data.title || '',
              envelope_id: data.envelope_id || '',
              expires_at: data.expires_at || null,
              signed_at: data.signed_at || null,
              can_download: Boolean(data.can_download),
              error: data.error || '',
            });
          }
          return;
        }
        if (!res.ok) {
          throw new Error(data.error || 'Unable to load signing link.');
        }
        if (cancelled) return;

        const session = data.signingSession;
        if (!session || typeof session !== 'object') {
          throw new Error('Signing session payload was missing.');
        }

        setEnvelopeSession(session);
        const safeBaseName = `${session.title || 'Envelope'}.pdf`;
        setFileName(safeBaseName);

        const schema = Array.isArray(session.field_schema) ? session.field_schema : [];
        const existingValues = session.signed_values || {};
        const roleSchema = schema.filter((f) => {
          if (f.recipient_email && session.email) {
            return String(f.recipient_email).toLowerCase() === String(session.email).toLowerCase();
          }
          return !f.role || f.role === session.role_name;
        });

        if (roleSchema.length > 0) {
          setFormFields(
            roleSchema.map((f, idx) => ({
              id: f.id || `env-field-${idx}`,
              label: f.label || f.type || `Field ${idx + 1}`,
              type: f.type || 'text',
              required: Boolean(f.required),
              value:
                existingValues[f.id] ??
                (f.type === 'date' ? new Date().toISOString().slice(0, 10) : ''),
              x: Number(f.x) || 100,
              y: Number(f.y) || 185 + idx * 28,
              page: Number(f.page) || 1,
              fontSize: Number(f.fontSize) || 11,
            }))
          );
          const firstSig = roleSchema.find((f) => f.type === 'signature');
          if (firstSig) {
            const resolvedPage = Math.max(0, (Number(firstSig.page) || 1) - 1);
            const resolvedX = firstSig.x != null ? Number(firstSig.x) : 107;
            const resolvedY = firstSig.y != null ? Number(firstSig.y) : 185;
            setPageIndex(resolvedPage);
            setSigX(resolvedX);
            setSigY(resolvedY);
            if (firstSig.w != null) setSigWidth(Math.max(40, Number(firstSig.w)));
            if (firstSig.h != null) setSigHeight(Math.max(24, Number(firstSig.h)));
            setPinPlacement((prev) => ({
              page: resolvedPage + 1,
              xRatio: firstSig.anchor_ratio?.x ?? prev.xRatio,
              yRatio: firstSig.anchor_ratio?.y ?? prev.yRatio,
              pdfX: resolvedX,
              pdfY: resolvedY,
            }));
          }
        }

        try {
          const pdfRes = await fetch(
            `${API_BASE}/api/envelopes/sign/${encodeURIComponent(signingToken)}/pdf`
          );
          if (pdfRes.ok && !cancelled) {
            const buf = await pdfRes.arrayBuffer();
            const bytes = new Uint8Array(buf);
            if (bytes.byteLength > 0) {
              setPdfBytes(bytes);
              setPdfFile(new File([bytes], safeBaseName, { type: 'application/pdf' }));
            }
          }
        } catch {
          // Ignore 404 or network errors for legacy envelopes without a stored source PDF
        }
      } catch (err) {
        if (!cancelled) {
          setEnvelopeError(err.message || 'Failed to load signing session.');
        }
      } finally {
        if (!cancelled) setEnvelopeLoading(false);
      }
    }

    loadSession();
    return () => {
      cancelled = true;
    };
  }, [signingToken]);

  const loadPdfFile = useCallback(async (file) => {
    if (!file || file.type !== 'application/pdf') return;

    try {
      setActionError('');
      setCreatedEnvelope(null);
      setPreview(null);
      setFileName(file.name);
      setEnvelopeTitle((prev) => prev || file.name.replace(/\.pdf$/i, ''));
      setPdfFile(file);
      const buffer = await file.arrayBuffer();
      setPdfBytes(new Uint8Array(buffer));
      setPageIndex(0);
      setRecipientPins({});
      setActivePinRecipientIdx(0);
      setSuccess(false);
    } catch (err) {
      console.error('Error loading PDF for signing:', err);
      setActionError('Failed to load PDF document.');
    }
  }, []);

  useEffect(() => {
    if (!initialFile) return;
    loadPdfFile(initialFile);
  }, [initialFile, loadPdfFile]);

  const handleFileUpload = async (e) => {
    const file = e.target.files?.[0];
    await loadPdfFile(file);
    e.target.value = '';
  };

  const handleSignatureImageUpload = (e) => {
    const file = e.target.files?.[0];
    if (!file || !file.type.startsWith('image/')) return;
    setActionError('');
    setUploadedSigName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setUploadedSigDataUrl(reader.result);
      }
    };
    reader.readAsDataURL(file);
  };

  const getCanvasPoint = (e, canvas) => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / (rect.width || 1);
    const scaleY = canvas.height / (rect.height || 1);
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const startDrawing = (e) => {
    const canvas = sigCanvasRef.current;
    if (!canvas) return;
    canvas.setPointerCapture?.(e.pointerId);

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const { x, y } = getCanvasPoint(e, canvas);
    ctx.beginPath();
    ctx.moveTo(x, y);
    setIsDrawing(true);
    setSuccess(false);
    setActionError('');
  };

  const draw = (e) => {
    if (!isDrawing || !sigCanvasRef.current) return;
    const canvas = sigCanvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const { x, y } = getCanvasPoint(e, canvas);

    ctx.lineTo(x, y);
    ctx.strokeStyle = '#1e1b4b';
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    setHasDrawnSignature(true);
  };

  const stopDrawing = (e) => {
    if (!isDrawing) return;
    setIsDrawing(false);
    if (e?.pointerId != null && sigCanvasRef.current?.hasPointerCapture?.(e.pointerId)) {
      sigCanvasRef.current.releasePointerCapture(e.pointerId);
    }
  };

  const clearDrawnSignature = () => {
    const canvas = sigCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasDrawnSignature(false);
    setSuccess(false);
  };

  const addFormField = () => {
    const val = newFieldValue.trim();
    if (!val) return;
    const nextIdx = formFields.length;
    setFormFields((prev) => [
      ...prev,
      {
        id: `field-${Date.now()}-${nextIdx}`,
        label: newFieldLabel.trim() || `Field ${nextIdx + 1}`,
        type: 'text',
        required: false,
        value: val,
        x: pinPlacement.pdfX || 100,
        y: Math.max(24, (pinPlacement.pdfY || 185) - (nextIdx + 1) * 28),
        page: pinPlacement.page || Number(pageIndex) + 1,
        fontSize: 11,
      },
    ]);
    setNewFieldLabel('');
    setNewFieldValue('');
  };

  const updateFormField = (id, patch) => {
    setFormFields((prev) => prev.map((f) => (f.id === id ? { ...f, ...patch } : f)));
  };

  const removeFormField = (id) => {
    setFormFields((prev) => prev.filter((f) => f.id !== id));
  };

  const updateRecipient = (idx, patch) => {
    setRecipients((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  const addRecipient = () => {
    setRecipients((prev) => [
      ...prev,
      { name: '', email: '', phone_e164: '', whatsapp_opt_in: false, role_name: 'signer', routing_order: prev.length + 1 },
    ]);
  };

  const removeRecipient = (idx) => {
    setRecipients((prev) => (prev.length <= 1 ? prev : prev.filter((_, i) => i !== idx)));
  };

  const handleCreateEnvelope = async () => {
    if (creatingEnvelope) return;
    setActionError('');
    setCreatedEnvelope(null);

    if (!pdfBytes) {
      setActionError('Upload a PDF before creating a multi-signer envelope.');
      return;
    }

    const cleanedRecipients = recipients
      .map((r, i) => ({
        name: String(r.name || '').trim(),
        email: String(r.email || '').trim(),
        phone_e164: String(r.phone_e164 || '').trim() || null,
        whatsapp_opt_in: Boolean(r.whatsapp_opt_in && String(r.phone_e164 || '').trim()),
        role_name: String(r.role_name || 'signer').trim() || 'signer',
        routing_order: Math.max(1, Number(r.routing_order) || i + 1),
      }))
      .filter((r) => r.email);

    if (cleanedRecipients.length < 2) {
      setActionError('Add at least 2 valid recipient email addresses for multi-sign.');
      return;
    }

    if (!authToken) {
      onRequireAuth?.();
      setActionError('Sign in required to create and send an envelope.');
      return;
    }

    setCreatingEnvelope(true);
    try {
      const docHash = await sha256Hex(pdfBytes);
      const cleanTitle = (envelopeTitle || fileName || 'Document').trim().replace(/\.pdf$/i, '');
      const sigWpt = Number(sigWidth) || 160;
      const sigHpt = Number(sigHeight) || 70;
      const slotGap = sigHpt + 16;

      const recipientSignatureFields = cleanedRecipients.map((rec, idx) => {
        const customPin = recipientPins[idx];
        const basePage = customPin?.page ?? pinPlacement.page ?? Number(pageIndex) + 1;
        const baseX = customPin?.pdfX ?? pinPlacement.pdfX ?? (Number(sigX) || 107);
        const rawY = customPin?.pdfY ?? pinPlacement.pdfY ?? (Number(sigY) || 185);
        const stackedY = customPin ? rawY : Math.max(24, rawY - idx * slotGap);

        return {
          id: `sig-recipient-${idx + 1}`,
          type: 'signature',
          role: rec.role_name,
          recipient_email: rec.email,
          label: `${rec.name || rec.email} Signature`,
          required: true,
          page: basePage,
          x: baseX,
          y: stackedY,
          w: sigWpt,
          h: sigHpt,
          coord_space: 'pdf_bottom_left',
          anchor_ratio: {
            x: customPin?.xRatio ?? pinPlacement.xRatio,
            y: customPin?.yRatio ?? pinPlacement.yRatio,
          },
        };
      });

      const payload = {
        title: cleanTitle,
        doc_hash: docHash,
        routing_mode: routingMode,
        expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
        recipients: cleanedRecipients,
        field_schema: [...recipientSignatureFields, ...formFields],
      };

      const formData = new FormData();
      const sourceBlob =
        pdfFile instanceof Blob
          ? pdfFile
          : new Blob([pdfBytes], { type: 'application/pdf' });
      formData.append('file', sourceBlob, fileName || `${cleanTitle}.pdf`);
      formData.append('payload', JSON.stringify(payload));

      const res = await fetch(`${API_BASE}/api/envelopes`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
        },
        body: formData,
      });

      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        onRequireAuth?.();
        throw new Error(data.error || 'Session expired. Please sign in again.');
      }
      if (!res.ok) {
        throw new Error(data.error || `Failed to create envelope (${res.status}).`);
      }

      const envelope = data.envelope || data;
      setCreatedEnvelope(envelope);
      if (showInbox) loadEnvelopes(statusFilter);
      onEnvelopeCreated?.(data);
    } catch (err) {
      setActionError(err.message || 'Unable to create envelope.');
    } finally {
      setCreatingEnvelope(false);
    }
  };

  const resolveSignaturePngDataUrl = async () => {
    if (sigMode === 'draw') {
      if (!hasDrawnSignature || !sigCanvasRef.current) return null;
      return sigCanvasRef.current.toDataURL('image/png');
    }

    if (sigMode === 'type') {
      const fontObj = TYPED_FONTS.find((f) => f.id === selectedFontId) || TYPED_FONTS[0];
      return renderTypedSignatureToPng(typedName, fontObj.css, '#1e1b4b');
    }

    if (sigMode === 'upload') {
      if (!uploadedSigDataUrl) return null;
      imageAbortRef.current?.abort();
      const controller = new AbortController();
      imageAbortRef.current = controller;
      return loadImageToPng(uploadedSigDataUrl, controller.signal, { cleanPaperBg });
    }

    return null;
  };

  const [linkDownloading, setLinkDownloading] = useState(false);
  const [linkDownloadError, setLinkDownloadError] = useState('');

  const handleDownloadFromLinkState = async () => {
    if (!envelopeLinkState?.envelope_id || !signingToken || linkDownloading) return;
    setLinkDownloading(true);
    setLinkDownloadError('');
    try {
      const url = `${API_BASE}/api/envelopes/${encodeURIComponent(
        envelopeLinkState.envelope_id
      )}/download?token=${encodeURIComponent(signingToken)}`;
      const res = await fetch(url);
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Download failed (${res.status}).`);
      }
      const blob = await res.blob();
      const safeTitle =
        String(envelopeLinkState.title || 'envelope')
          .replace(/[^a-zA-Z0-9._-]+/g, '_')
          .replace(/^_+|_+$/g, '') || 'envelope';
      const objectUrl = URL.createObjectURL(blob);
      triggerDownload(objectUrl, `Signed-${safeTitle}.pdf`);
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (err) {
      setLinkDownloadError(err.message || 'Unable to download finalized PDF.');
    } finally {
      setLinkDownloading(false);
    }
  };

  const handleSubmitEnvelope = async () => {
    if (!signingToken || signing) return;

    const missingRequired = formFields.filter(
      (f) => f.required && f.type !== 'signature' && !String(f.value || '').trim()
    );
    if (missingRequired.length > 0) {
      setEnvelopeError(
        `Please complete required field(s): ${missingRequired.map((f) => f.label).join(', ')}.`
      );
      return;
    }

    let sigDataUrl = null;
    try {
      sigDataUrl = await resolveSignaturePngDataUrl();
    } catch (err) {
      setEnvelopeError(err.message || 'Unable to process signature image.');
      return;
    }

    const fieldValues = {};
    for (const f of formFields) {
      if (f.type === 'signature') {
        if (sigDataUrl) fieldValues[f.id] = sigDataUrl;
      } else if (String(f.value || '').trim()) {
        fieldValues[f.id] = String(f.value).trim();
      }
    }

    const hasSigField = formFields.some((f) => f.type === 'signature');
    if (hasSigField && !sigDataUrl) {
      setEnvelopeError('Please draw, type, or upload your signature before submitting.');
      return;
    }
    if (!hasSigField && sigDataUrl) {
      fieldValues.signature = sigDataUrl;
    }

    let signedPdfBase64 = null;
    if (pdfBytes && sigDataUrl) {
      try {
        const sigBytes = await dataUrlToUint8Array(sigDataUrl);
        const activeFields = formFields.filter(
          (f) => f.type !== 'signature' && String(f.value || '').trim()
        );
        const flattenedBytes = await signPDF(
          pdfBytes,
          sigBytes,
          Number(pageIndex) || 0,
          Number(sigX) || 107,
          Number(sigY) || 185,
          Number(sigWidth) || 160,
          Number(sigHeight) || 70,
          'png',
          activeFields
        );
        signedPdfBase64 = uint8ToBase64(flattenedBytes);
      } catch {
        signedPdfBase64 = null;
      }
    }

    setSigning(true);
    setEnvelopeError('');
    try {
      const res = await fetch(
        `${API_BASE}/api/envelopes/sign/${encodeURIComponent(signingToken)}/submit`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fieldValues,
            placement: {
              page: Number(pageIndex) + 1,
              x: Number(sigX) || 107,
              y: Number(sigY) || 185,
              w: Number(sigWidth) || 160,
              h: Number(sigHeight) || 70,
              coord_space: 'pdf_bottom_left',
              anchor_ratio: { x: pinPlacement.xRatio, y: pinPlacement.yRatio },
            },
            ...(signedPdfBase64 ? { signedPdfBase64 } : {}),
          }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to submit envelope signature.');
      }

      setEnvelopeSubmitted(true);
      setEnvelopeResult(data);
      setSuccess(true);
      onOperationComplete?.();
    } catch (err) {
      setEnvelopeError(err.message || 'Failed to submit signature.');
    } finally {
      setSigning(false);
    }
  };

  const openItemisedCheckout = async (currentPreview = preview) => {
    const downloadName =
      currentPreview?.fileName || (fileName ? `Signed-${fileName}` : 'Signed.pdf');
    const artifactId =
      currentPreview?.artifactId ||
      createdEnvelope?.id ||
      createdEnvelope?.envelope_id ||
      createArtifactId();

    let pendingJobId = null;
    try {
      pendingJobId = window.sessionStorage?.getItem(PENDING_JOB_STORAGE_KEY) || null;
    } catch {
      pendingJobId = null;
    }

    const correlation = {
      jobId: pendingJobId || null,
      artifactId,
      fileName: downloadName,
      sha256: currentPreview?.sha256 || '',
      invoiceReference: invoiceRef || null,
      createdAt: Date.now(),
    };
    writeSessionJson(CHECKOUT_CORRELATION_KEY, correlation);

    const job = {
      operation: OPERATION,
      artifactId,
      jobId: pendingJobId,
      fileName: downloadName,
      outputBytes: currentPreview?.bytes || 0,
      sha256: currentPreview?.sha256 || '',
    };
    writeSessionJson(PENDING_ITEMISED_KEY, job);

    if (pendingJobId) {
      const cached = currentPreview?.blob
        ? {
            blob: currentPreview.blob,
            fileName: downloadName,
            sha256: currentPreview.sha256 || '',
            createdAt: Date.now(),
          }
        : await loadPreviewArtifact(artifactId);
      if (cached?.blob) {
        SIGN_ARTIFACT_CACHE.set(pendingJobId, cached);
        await savePreviewArtifact(pendingJobId, cached);
      }
    }

    setItemisedModal({ open: true, ...job });
  };

  const handleSignPreview = async () => {
    if (isEnvelopeMode) {
      await handleSubmitEnvelope();
      return;
    }

    if (!pdfBytes || signing) return;

    let sigDataUrl = null;
    try {
      sigDataUrl = await resolveSignaturePngDataUrl();
    } catch (err) {
      setActionError(err.message || 'Unable to process signature image.');
      return;
    }

    if (!sigDataUrl) {
      setActionError(
        sigMode === 'draw'
          ? 'Please draw your signature in the box first.'
          : sigMode === 'type'
          ? 'Please type your name to generate a signature.'
          : 'Please upload a signature image first.'
      );
      return;
    }

    setSigning(true);
    setSuccess(false);
    setActionError('');

    try {
      const sigBytes = await dataUrlToUint8Array(sigDataUrl);
      const activeFields = formFields.filter((f) => String(f.value || '').trim());

      const signedPdfBytes = await signPDF(
        pdfBytes,
        sigBytes,
        Number(pageIndex) || 0,
        Number(sigX) || 107,
        Number(sigY) || 185,
        Number(sigWidth) || 160,
        Number(sigHeight) || 70,
        'png',
        activeFields
      );

      const blob = new Blob([signedPdfBytes], { type: 'application/pdf' });
      const sha256 = await sha256Hex(signedPdfBytes);
      const artifactId =
        createdEnvelope?.id || createdEnvelope?.envelope_id || createArtifactId();
      const downloadName = `Signed-${fileName || 'document.pdf'}`;

      const record = { blob, fileName: downloadName, sha256, createdAt: Date.now() };
      SIGN_ARTIFACT_CACHE.set(artifactId, record);
      await savePreviewArtifact(artifactId, record);
      try {
        const pendingId = window.sessionStorage?.getItem(PENDING_JOB_STORAGE_KEY);
        if (pendingId && pendingId !== artifactId) {
          SIGN_ARTIFACT_CACHE.set(pendingId, record);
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
        fileName: downloadName,
        bytes: blob.size,
        sha256,
      });
    } catch (err) {
      console.error('Signing preview error:', err);
      setActionError(err.message || 'Failed to generate signed PDF preview.');
    } finally {
      setSigning(false);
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
        nextFileName: preview?.fileName || 'Signed.pdf',
        nextRedemptionToken: nextToken,
        invoiceReference: payload?.invoiceReference || '',
      });
    },
    [finalizePaidDownload, preview]
  );

  const activeTypedFont = TYPED_FONTS.find((f) => f.id === selectedFontId) || TYPED_FONTS[0];
  const hasWorkspaceReady = isEnvelopeMode ? Boolean(envelopeSession) : Boolean(pdfFile);
  const activeError = isEnvelopeMode ? envelopeError : actionError;
  const activePin = recipientPins[activePinRecipientIdx] || pinPlacement;

  return (
    <div className="flex flex-col items-center w-full max-w-4xl mx-auto p-6 bg-[#fdfbf7] rounded-2xl text-slate-900 border border-slate-200 shadow-xl">
      {/* Header */}
      <div className="flex items-center justify-between w-full mb-6 pb-4 border-b border-slate-200 gap-4 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-xl font-bold text-indigo-600">
              {isEnvelopeMode ? 'Multi-Signer Envelope' : 'Fill & Sign Studio'}
            </h2>
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 font-semibold">
              {isEnvelopeMode ? 'Tier 6 ECT Act Signing' : 'Tier 2 E-Signature'}
            </span>
            {!isEnvelopeMode && (
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200 font-semibold">
                Envelopes: {envelopeQuota.used}/{envelopeQuota.limit}
              </span>
            )}
            {!isEnvelopeMode && !isPro && (
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-semibold">
                Preview free • R19.99 / download
              </span>
            )}
          </div>
          <p className="text-sm text-slate-600">
            {isEnvelopeMode
              ? 'Complete your assigned fields and submit your signature under ECT Act audit logging.'
              : 'Drop a pin, preview your signed PDF, pay via Yoco (if not Pro), or dispatch a multi-signer envelope.'}
          </p>
        </div>

        {!isEnvelopeMode && (
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => setBuilderOpen((v) => !v)}
              className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-sm font-semibold border transition ${
                builderOpen
                  ? 'bg-indigo-50 text-indigo-700 border-indigo-300'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
              }`}
            >
              <Users className="w-4 h-4" />
              <span>{builderOpen ? 'Hide Multi-Sign' : 'Send Multi-Sign'}</span>
            </button>

            <button
              type="button"
              onClick={() => setShowInbox((v) => !v)}
              className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-sm font-semibold border transition ${
                showInbox
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-300'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
              }`}
            >
              <Clock className="w-4 h-4" />
              <span>{showInbox ? 'Hide Envelopes' : 'Envelopes'}</span>
            </button>

            <label className="flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg cursor-pointer text-sm font-semibold transition shadow-sm">
              <Upload className="w-4 h-4" />
              <span>Upload PDF</span>
              <input type="file" accept="application/pdf" onChange={handleFileUpload} className="hidden" />
            </label>
          </div>
        )}
      </div>

      {!isEnvelopeMode && success && (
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

      {/* Envelope Inbox & Multi-Sign Builder (unchanged structure) */}
      {!isEnvelopeMode && showInbox && (
        <div className="w-full mb-6 bg-white p-4 rounded-xl border border-slate-200 shadow-sm space-y-4">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="inline-flex rounded-lg bg-slate-100 p-1 border border-slate-200 text-xs font-semibold">
              {[
                { id: 'all', label: 'All' },
                { id: 'in_progress', label: 'In Progress' },
                { id: 'completed', label: 'Completed' },
                { id: 'expired', label: 'Expired' },
              ].map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-3 py-1.5 rounded-md transition ${
                    statusFilter === tab.id
                      ? 'bg-white text-indigo-700 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => loadEnvelopes(statusFilter)}
              disabled={envelopesLoading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${envelopesLoading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>

          {!authToken ? (
            <p className="text-xs text-slate-500">Sign in to view your in-progress and completed envelopes.</p>
          ) : envelopesError ? (
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-700">
              {envelopesError}
            </div>
          ) : envelopesLoading && envelopes.length === 0 ? (
            <p className="text-xs text-slate-500">Loading envelopes…</p>
          ) : envelopes.length === 0 ? (
            <p className="text-xs text-slate-500">No envelopes match this filter yet.</p>
          ) : (
            <div className="space-y-2.5">
              {envelopes.map((env) => {
                const envRecipients = Array.isArray(env.recipients) ? env.recipients : [];
                const signedCount = envRecipients.filter((r) => r.status === 'signed').length;
                const isExpanded = expandedEnvelopeId === env.id;
                const detail = envelopeDetails[env.id];
                const badgeClass =
                  env.status === 'completed'
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : env.status === 'expired'
                    ? 'bg-rose-50 text-rose-700 border-rose-200'
                    : 'bg-amber-50 text-amber-700 border-amber-200';

                return (
                  <div key={env.id} className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2">
                    <div className="flex items-start justify-between gap-3 flex-wrap">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-semibold text-slate-800 truncate">{env.title}</span>
                          <span className={`text-[11px] px-2 py-0.5 rounded-full border font-semibold ${badgeClass}`}>
                            {env.status}
                          </span>
                        </div>
                        <p className="text-xs text-slate-500">
                          {signedCount}/{envRecipients.length} signed · {env.routing_mode} · SHA-256:{' '}
                          <span className="font-mono">{String(env.doc_hash || '').slice(0, 12)}…</span>
                        </p>
                      </div>

                      <div className="flex items-center gap-2 flex-wrap">
                        {env.status === 'completed' && (
                          <button
                            type="button"
                            disabled={downloadingEnvelopeId === env.id}
                            onClick={() => downloadEnvelopePdf(env)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700 disabled:opacity-50"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>{downloadingEnvelopeId === env.id ? 'Downloading…' : 'Download PDF'}</span>
                          </button>
                        )}
                        {env.doc_hash && (
                          <button
                            type="button"
                            onClick={() => navigator.clipboard?.writeText(String(env.doc_hash))}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white border border-slate-300 text-xs text-slate-700 hover:bg-slate-100"
                          >
                            <Copy className="w-3 h-3" /> Hash
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => toggleEnvelopeDetail(env.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white border border-slate-300 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                        >
                          <span>{isExpanded ? 'Hide Audit' : 'WhatsApp & Audit'}</span>
                          {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    </div>

                    {envelopeDownloadErrors[env.id] && (
                      <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5">
                        {envelopeDownloadErrors[env.id]}
                      </p>
                    )}

                    <div className="flex flex-wrap gap-1.5">
                      {envRecipients.map((r) => (
                        <span
                          key={r.id || r.email}
                          className={`text-[11px] px-2 py-0.5 rounded-md border ${
                            r.status === 'signed'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-white text-slate-600 border-slate-200'
                          }`}
                        >
                          {r.name || r.email} ({r.status})
                        </span>
                      ))}
                    </div>

                    {isExpanded && (
                      <div className="pt-3 border-t border-slate-200 text-xs text-slate-600 space-y-3">
                        {!detail ? (
                          <p className="text-slate-400">Loading recipients &amp; audit events…</p>
                        ) : (
                          <>
                            <div className="space-y-2">
                              <p className="font-semibold text-slate-700">Recipient WhatsApp Controls</p>
                              {(detail.recipients || []).map((rec) => {
                                const edit = recipientWaEdits[rec.id] || {
                                  phone_e164: rec.phone_e164 || '',
                                  whatsapp_opt_in: Boolean(rec.whatsapp_opt_in),
                                };
                                return (
                                  <div
                                    key={rec.id}
                                    className="flex items-center justify-between gap-2 flex-wrap rounded-md bg-white border border-slate-200 p-2"
                                  >
                                    <div className="min-w-0">
                                      <p className="font-medium text-slate-800 truncate">
                                        {rec.name || rec.email}
                                      </p>
                                      <p className="text-[11px] text-slate-500">{rec.email}</p>
                                    </div>
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <input
                                        type="tel"
                                        value={edit.phone_e164}
                                        onChange={(e) =>
                                          setRecipientWaEdits((prev) => ({
                                            ...prev,
                                            [rec.id]: { ...edit, phone_e164: e.target.value },
                                          }))
                                        }
                                        placeholder="+27821234567"
                                        className="w-36 px-2 py-1 border border-slate-300 rounded text-xs"
                                      />
                                      <label className="inline-flex items-center gap-1 text-[11px] text-slate-700">
                                        <input
                                          type="checkbox"
                                          checked={Boolean(edit.whatsapp_opt_in)}
                                          onChange={(e) =>
                                            setRecipientWaEdits((prev) => ({
                                              ...prev,
                                              [rec.id]: { ...edit, whatsapp_opt_in: e.target.checked },
                                            }))
                                          }
                                        />
                                        Opt-in
                                      </label>
                                      <button
                                        type="button"
                                        disabled={waBusyKey === `save:${rec.id}`}
                                        onClick={() => handleSaveRecipientWhatsApp(env.id, rec.id)}
                                        className="px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-medium disabled:opacity-50"
                                      >
                                        Save
                                      </button>
                                      <button
                                        type="button"
                                        disabled={waBusyKey === `resend:${rec.id}`}
                                        onClick={() => handleResendWhatsApp(env.id, rec.id)}
                                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 font-medium disabled:opacity-50"
                                      >
                                        <MessageSquare className="w-3 h-3" />
                                        Resend WhatsApp
                                      </button>
                                    </div>
                                    {waFeedback[rec.id] && (
                                      <p className="w-full text-[11px] text-indigo-700">
                                        {waFeedback[rec.id]}
                                      </p>
                                    )}
                                  </div>
                                );
                              })}
                            </div>

                            <div className="space-y-1">
                              <p className="font-semibold text-slate-700">Audit Events</p>
                              {(detail.auditEvents || []).length === 0 ? (
                                <p className="text-slate-400">No audit events recorded yet.</p>
                              ) : (
                                detail.auditEvents.map((ev) => (
                                  <div key={ev.id} className="flex items-center justify-between gap-2">
                                    <span className="font-mono text-[11px] text-slate-700">{ev.event_type}</span>
                                    <span className="text-[11px] text-slate-500">
                                      {ev.meta?.actorEmail ? `${ev.meta.actorEmail} · ` : ''}
                                      {new Date(ev.created_at).toLocaleString()}
                                    </span>
                                  </div>
                                ))
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Multi-Sign Envelope Builder */}
      {!isEnvelopeMode && builderOpen && pdfBytes && (
        <div className="w-full mb-6 bg-white p-4 rounded-xl border border-indigo-200 shadow-sm space-y-4">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-indigo-700">
              Create Multi-Signer Envelope
            </h3>
            <button
              type="button"
              onClick={addRecipient}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200 rounded-lg hover:bg-indigo-100 transition"
            >
              <Plus className="w-3.5 h-3.5" /> Add Recipient
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <label className="flex flex-col gap-1 text-slate-600 font-medium">
              Envelope Title
              <input
                type="text"
                value={envelopeTitle}
                onChange={(e) => setEnvelopeTitle(e.target.value)}
                placeholder="e.g. Service Agreement"
                className="px-3 py-2 border border-slate-300 rounded-lg text-slate-800 bg-white"
              />
            </label>
            <label className="flex flex-col gap-1 text-slate-600 font-medium">
              Routing Mode
              <select
                value={routingMode}
                onChange={(e) => setRoutingMode(e.target.value)}
                className="px-3 py-2 border border-slate-300 rounded-lg text-slate-800 bg-white"
              >
                <option value="sequential">Sequential (ordered turns)</option>
                <option value="parallel">Parallel (all at once)</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-slate-600 font-medium">
              Expires At (optional)
              <input
                type="datetime-local"
                value={expiresAt}
                onChange={(e) => setExpiresAt(e.target.value)}
                className="px-3 py-2 border border-slate-300 rounded-lg text-slate-800 bg-white"
              />
            </label>
          </div>

          <div className="space-y-2">
            {recipients.map((rec, idx) => (
              <div
                key={idx}
                className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-xs"
              >
                <input
                  type="text"
                  value={rec.name}
                  onChange={(e) => updateRecipient(idx, { name: e.target.value })}
                  placeholder="Recipient name"
                  className="sm:col-span-2 px-2.5 py-1.5 bg-white border border-slate-300 rounded-md"
                />
                <input
                  type="email"
                  value={rec.email}
                  onChange={(e) => updateRecipient(idx, { email: e.target.value })}
                  placeholder="email@example.com"
                  className="sm:col-span-3 px-2.5 py-1.5 bg-white border border-slate-300 rounded-md"
                />
                <input
                  type="tel"
                  value={rec.phone_e164}
                  onChange={(e) => updateRecipient(idx, { phone_e164: e.target.value })}
                  placeholder="+27821234567"
                  className="sm:col-span-2 px-2.5 py-1.5 bg-white border border-slate-300 rounded-md"
                />
                <label className="sm:col-span-2 inline-flex items-center gap-1.5 px-2 py-1 text-[11px] text-slate-700">
                  <input
                    type="checkbox"
                    checked={Boolean(rec.whatsapp_opt_in)}
                    onChange={(e) => updateRecipient(idx, { whatsapp_opt_in: e.target.checked })}
                  />
                  WhatsApp opt-in
                </label>
                <input
                  type="number"
                  min={1}
                  value={rec.routing_order}
                  onChange={(e) =>
                    updateRecipient(idx, { routing_order: Math.max(1, Number(e.target.value) || 1) })
                  }
                  title="Routing order"
                  className="sm:col-span-2 px-2 py-1.5 bg-white border border-slate-300 rounded-md"
                />
                <button
                  type="button"
                  onClick={() => removeRecipient(idx)}
                  disabled={recipients.length <= 1}
                  aria-label="Remove recipient"
                  className="sm:col-span-1 flex items-center justify-center p-1.5 text-slate-500 hover:text-rose-600 disabled:opacity-40"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between gap-3 flex-wrap pt-2 border-t border-slate-100">
            <span className="text-xs text-slate-500">
              Uploads source.pdf, WhatsApp opt-ins, and per-recipient coordinates via /api/envelopes.
            </span>
            <button
              type="button"
              disabled={creatingEnvelope}
              onClick={handleCreateEnvelope}
              className="inline-flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white rounded-lg text-xs font-semibold transition"
            >
              <Send className="w-3.5 h-3.5" />
              <span>{creatingEnvelope ? 'Dispatching...' : 'Create & Send Envelope'}</span>
            </button>
          </div>

          {createdEnvelope && (
            <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">
                  Envelope created: {createdEnvelope.id || createdEnvelope.envelope_id || 'OK'}
                </span>
                {createdEnvelope.id && (
                  <button
                    type="button"
                    onClick={() => navigator.clipboard?.writeText(String(createdEnvelope.id))}
                    className="inline-flex items-center gap-1 text-emerald-800 hover:underline"
                  >
                    <Copy className="w-3 h-3" /> Copy ID
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Workspace Body */}
      {envelopeLoading ? (
        <div className="w-full p-8 text-center text-sm text-slate-600 bg-white rounded-xl border border-slate-200">
          Verifying signing link…
        </div>
      ) : isEnvelopeMode && envelopeLinkState ? (
        envelopeLinkState.status === 'expired' ? (
          <div className="w-full p-6 rounded-2xl border border-amber-200 bg-amber-50 text-slate-900 space-y-3 shadow-sm">
            <span className="inline-flex rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-800">
              Link Expired
            </span>
            <h3 className="text-xl font-semibold">This signing link has expired</h3>
            {envelopeLinkState.title && (
              <p className="text-sm font-medium text-slate-700">
                Document: {envelopeLinkState.title}
              </p>
            )}
            <p className="text-sm text-slate-600">
              For your security, signing links close after their deadline. Please contact the sender
              to request a new signing link.
            </p>
          </div>
        ) : (
          <div className="w-full p-6 rounded-2xl border border-emerald-200 bg-emerald-50 text-slate-900 space-y-3 shadow-sm">
            <span className="inline-flex rounded-full bg-emerald-100 px-3 py-1 text-xs font-semibold text-emerald-800">
              {envelopeLinkState.status === 'completed' ? 'Completed' : 'Already Signed'}
            </span>
            <h3 className="text-xl font-semibold">
              {envelopeLinkState.status === 'completed'
                ? 'Document finalized'
                : 'Your signature has already been recorded'}
            </h3>
            {envelopeLinkState.title && (
              <p className="text-sm font-medium text-slate-700">
                Document: {envelopeLinkState.title}
              </p>
            )}
            <p className="text-sm text-slate-600">
              {envelopeLinkState.can_download
                ? 'All required parties have completed this envelope. You can download the finalized copy below.'
                : 'Check your email or WhatsApp for the finalized copy once all remaining signatories finish.'}
            </p>
            {linkDownloadError && (
              <p className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-md px-3 py-2">
                {linkDownloadError}
              </p>
            )}
            {envelopeLinkState.can_download && (
              <button
                type="button"
                disabled={linkDownloading}
                onClick={handleDownloadFromLinkState}
                className="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50"
              >
                <Download className="w-4 h-4" />
                <span>{linkDownloading ? 'Downloading…' : 'Download Finalized PDF'}</span>
              </button>
            )}
          </div>
        )
      ) : isEnvelopeMode && envelopeError && !envelopeSession ? (
        <div className="w-full p-6 rounded-xl border border-rose-200 bg-rose-50 text-rose-800 flex items-start gap-3">
          <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
          <div>
            <h3 className="font-semibold text-base">Signing Link Unavailable</h3>
            <p className="text-sm mt-1">{envelopeError}</p>
          </div>
        </div>
      ) : envelopeSubmitted ? (
        <div className="w-full p-6 rounded-xl border border-emerald-200 bg-emerald-50 text-emerald-900 space-y-2">
          <div className="flex items-center gap-2 font-semibold text-base">
            <ShieldCheck className="w-5 h-5 text-emerald-700" />
            <span>Signature Recorded</span>
          </div>
          <p className="text-sm">
            Your signature for <strong>{envelopeSession?.title}</strong> has been logged under ECT Act audit rules.
          </p>
          {envelopeResult?.envelopeCompleted && (
            <p className="text-sm font-medium">All parties have completed signing this envelope.</p>
          )}
        </div>
      ) : !hasWorkspaceReady ? (
        <div className="flex flex-col items-center justify-center w-full h-48 border-2 border-dashed border-slate-300 rounded-xl bg-slate-50 text-slate-400 p-6 text-center">
          <FileText className="w-10 h-10 mb-2 text-indigo-400" />
          <p className="text-sm font-medium text-slate-700">No PDF document loaded</p>
          <p className="text-xs text-slate-500 mt-1">
            Upload a PDF above to sign locally or dispatch a multi-signer envelope
          </p>
        </div>
      ) : (
        <div className="w-full space-y-6">
          {/* File / Envelope Status Bar */}
          <div className="flex items-center justify-between p-3 bg-white border border-slate-200 rounded-xl shadow-sm gap-2 flex-wrap">
            <div className="space-y-0.5 min-w-0">
              <div className="flex items-center gap-2 text-sm font-medium text-slate-700 truncate">
                <FileText className="w-4 h-4 text-indigo-600 flex-shrink-0" />
                <span className="truncate">{isEnvelopeMode ? envelopeSession.title : fileName}</span>
              </div>
              {isEnvelopeMode && (
                <p className="text-xs text-slate-500">
                  Signing as <strong>{envelopeSession.name}</strong> ({envelopeSession.role_name} ·{' '}
                  {envelopeSession.email}) · SHA-256:{' '}
                  <span className="font-mono">
                    {String(envelopeSession.doc_hash || '').slice(0, 16)}…
                  </span>
                </p>
              )}
            </div>
            <div className="flex items-center gap-2">
              {!isEnvelopeMode && (
                <label className="text-xs text-slate-600 flex items-center gap-1.5">
                  Page index:
                  <input
                    type="number"
                    min={0}
                    value={pageIndex}
                    onChange={(e) => {
                      setPageIndex(Math.max(0, Number(e.target.value) || 0));
                      setPreview(null);
                    }}
                    className="w-16 px-2 py-1 border border-slate-300 rounded-md text-xs text-slate-800 bg-white"
                  />
                </label>
              )}
              <span className="text-xs px-2.5 py-1 bg-emerald-50 text-emerald-600 border border-emerald-200 rounded-lg font-medium shrink-0">
                {isEnvelopeMode ? `Status: ${envelopeSession.recipient_status}` : 'Ready for Fill & Sign'}
              </span>
            </div>
          </div>

          {activeError && (
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-sm text-rose-700 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{activeError}</span>
            </div>
          )}

          {/* Interactive Pin-Drop PDF Preview */}
          {pdfBytes && (
            <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-700">
                  <MapPin className="w-4 h-4 text-indigo-600" />
                  <span>Click the PDF to drop signature pin (Page {pageIndex + 1})</span>
                </div>
                <div className="flex items-center gap-2 text-xs flex-wrap">
                  <button
                    type="button"
                    onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
                    disabled={pageIndex <= 0}
                    className="px-2 py-1 rounded border border-slate-300 disabled:opacity-40"
                  >
                    Prev
                  </button>
                  <span className="text-slate-600">
                    Page {pageIndex + 1} / {numPages}
                  </span>
                  <button
                    type="button"
                    onClick={() => setPageIndex((p) => Math.min(numPages - 1, p + 1))}
                    disabled={pageIndex >= numPages - 1}
                    className="px-2 py-1 rounded border border-slate-300 disabled:opacity-40"
                  >
                    Next
                  </button>
                  <button
                    type="button"
                    onClick={() => setPdfScale((s) => Math.max(0.75, Number((s - 0.15).toFixed(2))))}
                    className="px-2 py-1 rounded border border-slate-300"
                  >
                    -
                  </button>
                  <button
                    type="button"
                    onClick={() => setPdfScale((s) => Math.min(1.6, Number((s + 0.15).toFixed(2))))}
                    className="px-2 py-1 rounded border border-slate-300"
                  >
                    +
                  </button>
                  {!isEnvelopeMode && builderOpen && (
                    <select
                      value={activePinRecipientIdx}
                      onChange={(e) => {
                        const idx = Number(e.target.value);
                        setActivePinRecipientIdx(idx);
                        const pin = recipientPins[idx];
                        if (pin) {
                          setPageIndex(Math.max(0, (pin.page || 1) - 1));
                          setSigX(pin.pdfX);
                          setSigY(pin.pdfY);
                        }
                      }}
                      className="px-2 py-1 rounded border border-slate-300 bg-white"
                    >
                      {recipients.map((r, i) => (
                        <option key={i} value={i}>
                          Pin #{i + 1}: {r.name || r.email || r.role_name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>

              <div
                ref={pdfContainerRef}
                onClick={handlePinDrop}
                className="relative w-full max-h-[540px] overflow-auto border border-slate-300 rounded-lg bg-slate-100 cursor-crosshair select-none"
              >
                <canvas ref={pdfPreviewCanvasRef} className="block mx-auto bg-white" />
                {!isEnvelopeMode && builderOpen ? (
                  recipients.map((rec, idx) => {
                    const pin = recipientPins[idx] || {
                      page: pinPlacement.page,
                      xRatio: pinPlacement.xRatio,
                      yRatio: Math.min(0.92, pinPlacement.yRatio + idx * 0.08),
                      pdfX: pinPlacement.pdfX,
                      pdfY: Math.max(24, pinPlacement.pdfY - idx * (Number(sigHeight) + 16)),
                    };
                    if ((pin.page || 1) !== Number(pageIndex) + 1) return null;
                    const isSelected = idx === activePinRecipientIdx;
                    return (
                      <div
                        key={idx}
                        style={{
                          left: `${pin.xRatio * 100}%`,
                          top: `${pin.yRatio * 100}%`,
                        }}
                        className={`pointer-events-none absolute -translate-x-1/2 -translate-y-full flex flex-col items-center ${
                          isSelected ? 'z-20' : 'z-10 opacity-80'
                        }`}
                      >
                        <span
                          className={`px-1.5 py-0.5 rounded text-white text-[10px] font-semibold shadow ${
                            isSelected ? 'bg-indigo-600' : 'bg-slate-700'
                          }`}
                        >
                          #{idx + 1} {rec.name || rec.role_name || 'Signer'}
                        </span>
                        <MapPin
                          className={`w-6 h-6 drop-shadow ${
                            isSelected ? 'text-indigo-600' : 'text-slate-700'
                          }`}
                        />
                      </div>
                    );
                  })
                ) : (
                  <div
                    style={{
                      left: `${activePin.xRatio * 100}%`,
                      top: `${activePin.yRatio * 100}%`,
                    }}
                    className="pointer-events-none absolute -translate-x-1/2 -translate-y-full flex flex-col items-center z-20"
                  >
                    <span className="px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-semibold shadow">
                      Sign Here
                    </span>
                    <MapPin className="w-6 h-6 text-indigo-600 drop-shadow" />
                  </div>
                )}
              </div>

              <p className="text-[11px] text-slate-500 font-mono">
                PDF coords: page={Number(pageIndex) + 1}, x={sigX}, y={sigY} (bottom-left pt)
              </p>
            </div>
          )}

          {/* Signature Mode Selector (Draw / Type / Upload) */}
          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm space-y-4">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="inline-flex rounded-lg bg-slate-100 p-1 border border-slate-200">
                <button
                  type="button"
                  onClick={() => handleSigModeChange('draw')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                    sigMode === 'draw'
                      ? 'bg-white text-indigo-700 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <PenTool className="w-3.5 h-3.5" /> Draw
                </button>
                <button
                  type="button"
                  onClick={() => handleSigModeChange('type')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                    sigMode === 'type'
                      ? 'bg-white text-indigo-700 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Type className="w-3.5 h-3.5" /> Type
                </button>
                <button
                  type="button"
                  onClick={() => handleSigModeChange('upload')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                    sigMode === 'upload'
                      ? 'bg-white text-indigo-700 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <ImageIcon className="w-3.5 h-3.5" /> Upload
                </button>
              </div>

              {sigMode === 'draw' && (
                <button
                  type="button"
                  onClick={clearDrawnSignature}
                  className="flex items-center gap-1 px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded-lg text-xs transition font-medium"
                >
                  <Eraser className="w-3.5 h-3.5" /> Clear
                </button>
              )}

              {sigMode === 'upload' && (
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 font-medium cursor-pointer">
                  <input
                    type="checkbox"
                    checked={cleanPaperBg}
                    onChange={(e) => setCleanPaperBg(e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600"
                  />
                  <span>Clean paper background</span>
                </label>
              )}
            </div>

            {sigMode === 'draw' && (
              <div className="flex justify-center border border-slate-300 rounded-xl bg-slate-50 overflow-hidden">
                <canvas
                  ref={sigCanvasRef}
                  width={500}
                  height={160}
                  onPointerDown={startDrawing}
                  onPointerMove={draw}
                  onPointerUp={stopDrawing}
                  onPointerCancel={stopDrawing}
                  className="cursor-crosshair bg-white w-full max-w-[500px] h-[160px] touch-none"
                />
              </div>
            )}

            {sigMode === 'type' && (
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    type="text"
                    value={typedName}
                    onChange={(e) => setTypedName(e.target.value)}
                    placeholder="Type full name or initials..."
                    className="px-3 py-2 border border-slate-300 rounded-lg text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                  <select
                    value={selectedFontId}
                    onChange={(e) => setSelectedFontId(e.target.value)}
                    className="px-3 py-2 border border-slate-300 rounded-lg text-sm text-slate-800 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  >
                    {TYPED_FONTS.map((f) => (
                      <option key={f.id} value={f.id}>
                        Style: {f.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-center justify-center h-[120px] border border-slate-300 rounded-xl bg-slate-50 px-4">
                  <span
                    style={{ fontFamily: activeTypedFont.css }}
                    className="text-4xl font-semibold text-indigo-950 select-none"
                  >
                    {typedName.trim() || 'Your Signature Preview'}
                  </span>
                </div>
              </div>
            )}

            {sigMode === 'upload' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <label className="inline-flex items-center gap-2 px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold cursor-pointer border border-slate-300 transition">
                    <ImageIcon className="w-4 h-4 text-indigo-600" />
                    <span>Choose PNG / JPG Signature</span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      onChange={handleSignatureImageUpload}
                      className="hidden"
                    />
                  </label>
                  {uploadedSigName && (
                    <span className="text-xs text-slate-600 truncate">{uploadedSigName}</span>
                  )}
                </div>
                <div className="flex items-center justify-center h-[120px] border border-slate-300 rounded-xl bg-slate-50 p-3">
                  {uploadedSigDataUrl ? (
                    <img
                      src={uploadedSigDataUrl}
                      alt="Uploaded signature preview"
                      className="max-h-full max-w-full object-contain"
                    />
                  ) : (
                    <span className="text-xs text-slate-400">
                      Upload a transparent PNG or scanned signature image
                    </span>
                  )}
                </div>
              </div>
            )}

            {!isEnvelopeMode && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2 border-t border-slate-100 text-xs">
                <label className="flex flex-col gap-1 text-slate-600 font-medium">
                  X Position
                  <input
                    type="number"
                    value={sigX}
                    onChange={(e) => {
                      setSigX(Number(e.target.value) || 0);
                      setPreview(null);
                    }}
                    className="px-2.5 py-1.5 border border-slate-300 rounded-md text-slate-800 bg-white"
                  />
                </label>
                <label className="flex flex-col gap-1 text-slate-600 font-medium">
                  Y Position
                  <input
                    type="number"
                    value={sigY}
                    onChange={(e) => {
                      setSigY(Number(e.target.value) || 0);
                      setPreview(null);
                    }}
                    className="px-2.5 py-1.5 border border-slate-300 rounded-md text-slate-800 bg-white"
                  />
                </label>
                <label className="flex flex-col gap-1 text-slate-600 font-medium">
                  Width
                  <input
                    type="number"
                    min={40}
                    value={sigWidth}
                    onChange={(e) => {
                      setSigWidth(Math.max(40, Number(e.target.value) || 160));
                      setPreview(null);
                    }}
                    className="px-2.5 py-1.5 border border-slate-300 rounded-md text-slate-800 bg-white"
                  />
                </label>
                <label className="flex flex-col gap-1 text-slate-600 font-medium">
                  Height
                  <input
                    type="number"
                    min={24}
                    value={sigHeight}
                    onChange={(e) => {
                      setSigHeight(Math.max(24, Number(e.target.value) || 70));
                      setPreview(null);
                    }}
                    className="px-2.5 py-1.5 border border-slate-300 rounded-md text-slate-800 bg-white"
                  />
                </label>
              </div>
            )}
          </div>

          {/* Fillable Form / Text Fields Section */}
          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-600">
                {isEnvelopeMode ? 'Assigned Envelope Fields' : 'Fill Form & Text Fields'}
              </h3>
              {!isEnvelopeMode && !isPro && (
                <span className="inline-flex items-center gap-1 text-[11px] text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full font-medium">
                  <Lock className="w-3 h-3" /> Pro unlocks multi-field &amp; audit trail
                </span>
              )}
            </div>

            <div className="space-y-2.5">
              {formFields
                .filter((f) => f.type !== 'signature')
                .map((field) => (
                  <div
                    key={field.id}
                    className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center p-2.5 rounded-lg bg-slate-50 border border-slate-200"
                  >
                    <input
                      type="text"
                      value={field.label}
                      readOnly={isEnvelopeMode}
                      onChange={(e) => updateFormField(field.id, { label: e.target.value })}
                      placeholder="Label"
                      className={
                        isEnvelopeMode
                          ? 'sm:col-span-4 px-2.5 py-1.5 bg-white border border-slate-300 rounded-md text-xs text-slate-800'
                          : 'sm:col-span-3 px-2.5 py-1.5 bg-white border border-slate-300 rounded-md text-xs text-slate-800'
                      }
                    />
                    <input
                      type={field.type === 'date' ? 'date' : 'text'}
                      value={field.value}
                      onChange={(e) => updateFormField(field.id, { value: e.target.value })}
                      placeholder={field.required ? 'Required value...' : 'Field value...'}
                      className={
                        isEnvelopeMode
                          ? 'sm:col-span-8 px-2.5 py-1.5 bg-white border border-slate-300 rounded-md text-xs text-slate-800'
                          : 'sm:col-span-4 px-2.5 py-1.5 bg-white border border-slate-300 rounded-md text-xs text-slate-800'
                      }
                    />
                    {!isEnvelopeMode && (
                      <>
                        <input
                          type="number"
                          value={field.x}
                          onChange={(e) => updateFormField(field.id, { x: Number(e.target.value) || 0 })}
                          title="X coordinate"
                          className="sm:col-span-2 px-2 py-1.5 bg-white border border-slate-300 rounded-md text-xs text-slate-800"
                        />
                        <input
                          type="number"
                          value={field.y}
                          onChange={(e) => updateFormField(field.id, { y: Number(e.target.value) || 0 })}
                          title="Y coordinate"
                          className="sm:col-span-2 px-2 py-1.5 bg-white border border-slate-300 rounded-md text-xs text-slate-800"
                        />
                        <button
                          type="button"
                          onClick={() => removeFormField(field.id)}
                          aria-label="Remove field"
                          className="sm:col-span-1 flex items-center justify-center p-1.5 text-slate-500 hover:text-rose-600 rounded-md transition"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </>
                    )}
                  </div>
                ))}
            </div>

            {!isEnvelopeMode && (
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 pt-2 border-t border-slate-100">
                <input
                  type="text"
                  value={newFieldLabel}
                  onChange={(e) => setNewFieldLabel(e.target.value)}
                  placeholder="Field name (e.g. Full Name, Reg No)"
                  className="sm:col-span-4 px-3 py-2 border border-slate-300 rounded-lg text-xs text-slate-800"
                />
                <input
                  type="text"
                  value={newFieldValue}
                  onChange={(e) => setNewFieldValue(e.target.value)}
                  placeholder="Value to stamp onto PDF..."
                  className="sm:col-span-6 px-3 py-2 border border-slate-300 rounded-lg text-xs text-slate-800"
                />
                <button
                  type="button"
                  onClick={addFormField}
                  className="sm:col-span-2 flex items-center justify-center gap-1 px-3 py-2 bg-slate-800 hover:bg-slate-900 text-white rounded-lg text-xs font-semibold transition"
                >
                  <Plus className="w-3.5 h-3.5" /> Add Field
                </button>
              </div>
            )}
          </div>

          {/* Footer Action */}
          <div className="flex items-center justify-between pt-4 border-t border-slate-200 gap-4 flex-wrap">
            <span className="text-xs text-slate-500">
              {isEnvelopeMode
                ? 'Submission invalidates your magic link and records your IP/timestamp for the ECT Act certificate.'
                : preview
                  ? `Preview ready (${(preview.bytes / 1024).toFixed(1)} KB)`
                  : `Signature and ${
                      formFields.filter((f) => String(f.value || '').trim()).length
                    } filled field(s) will be embedded on page ${pageIndex + 1}.`}
            </span>

            <button
              type="button"
              disabled={signing}
              onClick={handleSignPreview}
              className="flex items-center gap-2 px-5 py-2.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white font-semibold rounded-lg transition text-sm"
            >
              {isEnvelopeMode ? <Send className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              <span>
                {signing
                  ? isEnvelopeMode
                    ? 'Submitting...'
                    : 'Generating Preview...'
                  : isEnvelopeMode
                  ? 'Agree & Submit Signature'
                  : preview
                  ? 'Re-generate Preview'
                  : 'Sign & Preview'}
              </span>
            </button>
          </div>
        </div>
      )}

      {!isEnvelopeMode && preview && (
        <div className="w-full mt-6 p-4 bg-white border border-indigo-200 rounded-xl shadow-sm space-y-4">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Signed Preview (Read-Only) — {preview.fileName}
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