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
} from 'lucide-react';
import { signPDF } from '../utils/pdfEngine';
import { trackPdfOperation } from '../utils/usageTracker';
import ItemisedDownloadModal from './ItemisedDownloadModal.jsx';

const RAW_API_BASE = (import.meta.env?.VITE_API_URL || '').trim().replace(/\/+$/, '');
const API_BASE =
  RAW_API_BASE ||
  (typeof window !== 'undefined' && window.location.hostname === 'inkpdf.co'
    ? 'https://api.inkpdf.co'
    : '');

const OPERATION = 'sign';
const PENDING_ITEMISED_KEY = `inkpdf_pending_itemised_job_${OPERATION}`;
const REDEMPTION_TOKEN_KEY = `inkpdf_itemised_redemption_token_${OPERATION}`;
const ENVELOPE_OPS = new Set(['envelope', 'envelope_send']);

const TYPED_FONTS = [
  { id: 'cursive-1', label: 'Classic Script', css: 'italic Georgia, "Times New Roman", serif' },
  { id: 'cursive-2', label: 'Modern Brush', css: 'italic "Trebuchet MS", cursive, sans-serif' },
  { id: 'clean-1', label: 'Formal Serif', css: '"Palatino Linotype", "Book Antiqua", serif' },
];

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
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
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

export default function PdfSigner({
  initialFile = null,
  signingToken: propSigningToken = null,
  authToken: propAuthToken = '',
  onEnvelopeCreated,
  onOperationComplete,
  onQuotaExceeded,
  onRequireAuth,
  onOpenProCheckout,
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

  // Reusable downloadable copy for signed PDFs
  const [downloadCopy, setDownloadCopy] = useState(null);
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

  // Post-checkout return for R19.99 itemised sign download (parses JSON redemptionToken)
  useEffect(() => {
    if (typeof window === 'undefined' || isEnvelopeMode) return;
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
    if (!operation || ENVELOPE_OPS.has(operation) || operation !== OPERATION) return;

    const artifactId = pending?.artifactId || null;
    const targetName = pending?.fileName || (fileName ? `Signed-${fileName}` : 'Signed.pdf');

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
  }, [authToken, clearRedemptionToken, fileName, isEnvelopeMode, onOperationComplete]);

  // Render active PDF page on the pin-drop preview canvas when pdfjsLib is available
  useEffect(() => {
    let cancelled = false;
    async function renderPreviewPage() {
      if (!pdfBytes || !pdfPreviewCanvasRef.current) return;
      const pdfjsLib = typeof window !== 'undefined' ? window.pdfjsLib : null;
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

  const openItemisedCheckout = (err = {}, artifactId = null, downloadName = 'Signed.pdf') => {
    const job = {
      operation: err.operation || OPERATION,
      artifactId: err.artifactId ?? artifactId,
      fileName: downloadName,
    };
    try {
      window.sessionStorage?.setItem(PENDING_ITEMISED_KEY, JSON.stringify(job));
    } catch {
      // ignore
    }
    setItemisedModal({ open: true, ...job });
  };

  const handleApplySignature = async () => {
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

    const artifactId = createdEnvelope?.id || createdEnvelope?.envelope_id || null;
    const downloadName = `Signed-${fileName}`;

    try {
      const usageRes = await trackPdfOperation(OPERATION, {
        token: authToken,
        artifactId,
        redemptionToken: redemptionToken || undefined,
      }).catch((e) => e);

      if (usageRes?.status === 402 || usageRes?.code === 'ITEMISED_PAYMENT_REQUIRED') {
        clearRedemptionToken();
        openItemisedCheckout(usageRes, artifactId, downloadName);
        return;
      }
      if (usageRes instanceof Error) {
        throw usageRes;
      }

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

      if (artifactId && authToken) {
        await finalizeEnvelopePdfOnServer(artifactId, signedPdfBytes, authToken).catch(
          (err) => console.error('Finalize PDF upload error:', err)
        );
      }

      const resultBlob = new Blob([signedPdfBytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(resultBlob);
      replaceDownloadCopy({ name: downloadName, url });
      triggerDownload(url, downloadName);

      try {
        window.sessionStorage?.removeItem(PENDING_ITEMISED_KEY);
      } catch {
        // ignore
      }
      clearRedemptionToken();
      setSuccess(true);
      onOperationComplete?.();
    } catch (err) {
      console.error('Signing error:', err);
      if (err?.isAuthRequired || err?.status === 401) {
        onRequireAuth?.();
      } else if (err?.status === 402 || err?.code === 'ITEMISED_PAYMENT_REQUIRED') {
        clearRedemptionToken();
        openItemisedCheckout(err, artifactId, downloadName);
      } else if (err?.isQuotaExceeded || err?.status === 429) {
        onQuotaExceeded?.();
      } else {
        setActionError(err.message || 'Failed to apply signature to PDF.');
      }
    } finally {
      setSigning(false);
    }
  };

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
              <button
                type="button"
                onClick={() =>
                  openItemisedCheckout(
                    { operation: OPERATION },
                    createdEnvelope?.id || null,
                    fileName ? `Signed-${fileName}` : 'Signed.pdf'
                  )
                }
                className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-semibold hover:bg-amber-100"
              >
                R19.99 / download
              </button>
            )}
          </div>
          <p className="text-sm text-slate-600">
            {isEnvelopeMode
              ? 'Complete your assigned fields and submit your signature under ECT Act audit logging.'
              : 'Drop a pin on the PDF, draw or upload a signature, or dispatch a multi-signer envelope.'}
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

      {!isEnvelopeMode && redemptionToken && !isPro && (
        <div className="w-full mb-4 p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-sm text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>
            Payment confirmed! Load your PDF (if cleared after checkout) and click{' '}
            <strong>Sign &amp; Download PDF</strong> to generate your signed file.
          </span>
        </div>
      )}

      {!isEnvelopeMode && downloadCopy && (
        <div className="w-full mb-4 p-3 rounded-lg bg-indigo-50 border border-indigo-200 text-sm text-indigo-900 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 font-medium">
            <CheckCircle2 className="w-4 h-4 text-indigo-600 shrink-0" />
            <span>
              Your signed copy <strong>{downloadCopy.name}</strong> is ready.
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
                    onChange={(e) => setPageIndex(Math.max(0, Number(e.target.value) || 0))}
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
                    onChange={(e) => setSigX(Number(e.target.value) || 0)}
                    className="px-2.5 py-1.5 border border-slate-300 rounded-md text-slate-800 bg-white"
                  />
                </label>
                <label className="flex flex-col gap-1 text-slate-600 font-medium">
                  Y Position
                  <input
                    type="number"
                    value={sigY}
                    onChange={(e) => setSigY(Number(e.target.value) || 0)}
                    className="px-2.5 py-1.5 border border-slate-300 rounded-md text-slate-800 bg-white"
                  />
                </label>
                <label className="flex flex-col gap-1 text-slate-600 font-medium">
                  Width
                  <input
                    type="number"
                    min={40}
                    value={sigWidth}
                    onChange={(e) => setSigWidth(Math.max(40, Number(e.target.value) || 160))}
                    className="px-2.5 py-1.5 border border-slate-300 rounded-md text-slate-800 bg-white"
                  />
                </label>
                <label className="flex flex-col gap-1 text-slate-600 font-medium">
                  Height
                  <input
                    type="number"
                    min={24}
                    value={sigHeight}
                    onChange={(e) => setSigHeight(Math.max(24, Number(e.target.value) || 70))}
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
            {success && !isEnvelopeMode ? (
              <div className="flex items-center gap-2 text-emerald-600 text-sm font-medium">
                <CheckCircle2 className="w-4 h-4" />
                <span>Signed &amp; filled PDF ready for download!</span>
              </div>
            ) : (
              <span className="text-xs text-slate-500">
                {isEnvelopeMode
                  ? 'Submission invalidates your magic link and records your IP/timestamp for the ECT Act certificate.'
                  : `Signature and ${
                      formFields.filter((f) => String(f.value || '').trim()).length
                    } filled field(s) will be embedded on page ${pageIndex + 1}.`}
              </span>
            )}

            <button
              type="button"
              disabled={signing}
              onClick={handleApplySignature}
              className="flex items-center gap-2 px-6 py-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-semibold rounded-lg transition shadow-md shadow-indigo-600/20"
            >
              {isEnvelopeMode ? <Send className="w-4 h-4" /> : <Download className="w-4 h-4" />}
              <span>
                {signing
                  ? isEnvelopeMode
                    ? 'Submitting...'
                    : 'Applying...'
                  : isEnvelopeMode
                  ? 'Agree & Submit Signature'
                  : 'Sign & Download PDF'}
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