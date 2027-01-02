import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import {
  BookOpen,
  Link2,
  PlaySquare,
  BarChart3,
  Globe,
  Copy,
  Check,
  CreditCard,
  Eye,
  Trash2,
  ExternalLink,
} from 'lucide-react';
import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import ItemisedDownloadModal from './ItemisedDownloadModal.jsx';

GlobalWorkerOptions.workerSrc = workerUrl;

const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  'https://api.inkpdf.co'
)
  .trim()
  .replace(/\/+$/, '');

const ITEMIZED_PRICE = 19.99;
const ITEMIZED_CURRENCY = 'ZAR';
const OPERATION = 'flipbook';
const PENDING_ITEMISED_KEY = `inkpdf_pending_itemised_job_${OPERATION}`;
const REDEMPTION_TOKEN_KEY = `inkpdf_itemised_redemption_token_${OPERATION}`;
const CHECKOUT_CORRELATION_KEY = 'inkpdf_checkout_correlation';
const LAST_INVOICE_REF_KEY = 'inkpdf_last_invoice_ref';
const FLIPBOOK_HANDOFF_KEY = 'inkpdf_flipbook_handoff';

function resolveAuthToken(explicitToken) {
  if (explicitToken) return String(explicitToken);
  if (typeof window === 'undefined') return '';
  for (const key of ['inkpdf_token', 'auth_token', 'token', 'access_token']) {
    const val = window.localStorage?.getItem(key);
    if (val) return val;
  }
  return '';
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

function buildFlipbookReaderUrl(rawSlug = '') {
  const cleanSlug = String(rawSlug || '').replace(/^\/?flipbook\//i, '').trim();
  if (!cleanSlug || typeof window === 'undefined') return '';
  return `${window.location.origin}/flipbook/${encodeURIComponent(cleanSlug)}`;
}

function persistFlipbookHandoff({ flipbookId, slug: rawSlug, title, invoiceReference, status }) {
  const cleanSlug = String(rawSlug || '').replace(/^\/?flipbook\//i, '').trim();
  const readerUrl = buildFlipbookReaderUrl(cleanSlug);
  if (!cleanSlug || !readerUrl) return readerUrl;

  writeSessionJson(FLIPBOOK_HANDOFF_KEY, {
    kind: 'flipbook_publication',
    operation: OPERATION,
    flipbookId: flipbookId || null,
    slug: cleanSlug,
    title: title || cleanSlug,
    readerUrl,
    status: status || 'published',
    invoiceReference: invoiceReference || null,
    updatedAt: Date.now(),
  });
  return readerUrl;
}

async function computeSha256Hex(file) {
  if (!file || typeof crypto === 'undefined' || !crypto.subtle) return '';
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function PdfPageCanvas({ pdfDoc, pageNumber }) {
  const canvasRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    let renderTask = null;

    async function renderPage() {
      if (!pdfDoc || !canvasRef.current) return;
      const page = await pdfDoc.getPage(pageNumber);
      if (cancelled) return;

      const viewport = page.getViewport({ scale: 1.25 });
      const canvas = canvasRef.current;
      const ctx = canvas.getContext('2d');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);

      renderTask = page.render({ canvasContext: ctx, viewport });
      await renderTask.promise.catch(() => {});
    }

    renderPage();
    return () => {
      cancelled = true;
      renderTask?.cancel?.();
    };
  }, [pdfDoc, pageNumber]);

  return (
    <canvas
      ref={canvasRef}
      className="w-full h-auto max-h-[380px] object-contain rounded-lg bg-white shadow-2xs"
    />
  );
}

export default function FlipbookStudio({
  user,
  isPro,
  authToken: propAuthToken = '',
  initialFile,
  onRequireAuth,
  onOpenProCheckout,
  onOpenReader,
  redirectOnSuccess = true,
}) {
  const authToken = resolveAuthToken(propAuthToken);

  const [file, setFile] = useState(initialFile || null);
  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [brandColor, setBrandColor] = useState('#4f46e5');
  const [layoutMode, setLayoutMode] = useState('spread'); // 'spread' | 'single'
  const [activePage, setActivePage] = useState(1);
  const [hotspots, setHotspots] = useState([]);
  const [draftLink, setDraftLink] = useState({ label: '', url: '', mediaType: 'link' });

  const [pdfDoc, setPdfDoc] = useState(null);
  const [numPages, setNumPages] = useState(1);
  const [pdfLoading, setPdfLoading] = useState(false);

  const [publishing, setPublishing] = useState(false);
  const [publication, setPublication] = useState(null);
  const [publishedUrl, setPublishedUrl] = useState('');
  const [invoiceRef, setInvoiceRef] = useState(() => {
    if (typeof window === 'undefined') return '';
    return window.sessionStorage?.getItem(LAST_INVOICE_REF_KEY) || '';
  });
  const [redemptionToken, setRedemptionToken] = useState(() => {
    if (typeof window === 'undefined') return '';
    return window.sessionStorage?.getItem(REDEMPTION_TOKEN_KEY) || '';
  });
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [analytics, setAnalytics] = useState(null);
  const [itemisedModal, setItemisedModal] = useState({
    open: false,
    operation: OPERATION,
    artifactId: null,
    fileName: 'Flipbook.pdf',
    outputBytes: 0,
    sha256: '',
  });

  const retryGuardRef = useRef(false);
  const redirectedRef = useRef(false);

  const effectiveFile = file || initialFile;
  const requiresPayment =
    publication?.status === 'preview' || Boolean(publication?.requiresPayment);

  const navigateToReader = useCallback(
    (targetSlug, targetUrl) => {
      if (typeof window === 'undefined' || !redirectOnSuccess) return;
      const cleanSlug = String(targetSlug || '').replace(/^\/?flipbook\//i, '').trim();
      const readerUrl = targetUrl || buildFlipbookReaderUrl(cleanSlug);
      if (!cleanSlug && !readerUrl) return;
      if (redirectedRef.current) return;
      redirectedRef.current = true;

      if (typeof onOpenReader === 'function' && cleanSlug) {
        onOpenReader(cleanSlug, readerUrl);
        return;
      }
      if (readerUrl) {
        window.location.assign(readerUrl);
      }
    },
    [onOpenReader, redirectOnSuccess]
  );

  useEffect(() => {
    let cancelled = false;
    let task = null;

    async function loadLocalPdf() {
      if (!effectiveFile) {
        setPdfDoc(null);
        setNumPages(1);
        setActivePage(1);
        return;
      }
      setPdfLoading(true);
      try {
        const bytes = new Uint8Array(await effectiveFile.arrayBuffer());
        task = getDocument({ data: bytes });
        const doc = await task.promise;
        if (!cancelled) {
          const total = Math.max(1, doc.numPages || 1);
          setPdfDoc(doc);
          setNumPages(total);
          setActivePage((p) => Math.min(Math.max(1, p), total));
        }
      } catch {
        if (!cancelled) {
          setPdfDoc(null);
          setNumPages(1);
        }
      } finally {
        if (!cancelled) setPdfLoading(false);
      }
    }

    loadLocalPdf();
    return () => {
      cancelled = true;
      task?.destroy?.();
    };
  }, [effectiveFile]);

  const visiblePages = useMemo(
    () =>
      layoutMode === 'spread'
        ? [activePage, activePage + 1].filter((p) => p <= numPages)
        : [activePage],
    [layoutMode, activePage, numPages]
  );

  const pageHotspots = useMemo(
    () => hotspots.filter((h) => h.page === activePage),
    [hotspots, activePage]
  );

  const loadAnalytics = useCallback(
    async (flipbookId) => {
      if (!flipbookId || !authToken) return;
      const statsRes = await fetch(`${API_BASE_URL}/api/flipbooks/${flipbookId}/analytics`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (!statsRes.ok) return;
      const raw = await statsRes.json().catch(() => null);
      if (!raw) return;
      setAnalytics({
        views: raw.totals?.opens ?? raw.totals?.pageViews ?? raw.views ?? 0,
        linkClicks: raw.totals?.clicks ?? raw.linkClicks ?? 0,
        status: raw.flipbook?.status ?? raw.status,
      });
    },
    [authToken]
  );

  const clearPendingItemisedState = useCallback(() => {
    setRedemptionToken('');
    try {
      window.sessionStorage?.removeItem(REDEMPTION_TOKEN_KEY);
      window.sessionStorage?.removeItem(PENDING_ITEMISED_KEY);
      window.sessionStorage?.removeItem(CHECKOUT_CORRELATION_KEY);
    } catch {
      // ignore
    }
  }, []);

  const finalizePaidPublish = useCallback(
    async ({
      flipbookId,
      flipbookSlug,
      nextRedemptionToken,
      invoiceReference,
      shouldRedirect = true,
    }) => {
      const targetId = flipbookId || publication?.id;
      const targetSlug = flipbookSlug || publication?.slug || slug;
      if (!targetId) return;

      const headers = authToken ? { Authorization: `Bearer ${authToken}` } : {};
      let resolvedSlug = targetSlug;
      let resolvedStatus = 'published';
      let manifestUrl = '';

      if (targetSlug) {
        const manifestRes = await fetch(
          `${API_BASE_URL}/api/flipbooks/${encodeURIComponent(targetSlug)}`,
          { headers }
        );
        if (manifestRes.ok) {
          const manifest = await manifestRes.json().catch(() => ({}));
          resolvedSlug = manifest.slug || targetSlug;
          resolvedStatus = manifest.isPreview ? 'preview' : manifest.status || 'published';
          manifestUrl = manifest.url || '';
          setPublication((prev) => ({
            ...(prev || {}),
            ...manifest,
            status: manifest.status || 'published',
            requiresPayment: Boolean(manifest.isPreview),
          }));
        }
      }

      const readerUrl = persistFlipbookHandoff({
        flipbookId: targetId,
        slug: resolvedSlug,
        title: title || resolvedSlug,
        invoiceReference,
        status: resolvedStatus,
      });

      const finalUrl = manifestUrl || readerUrl;
      if (resolvedStatus === 'published' && finalUrl) {
        setPublishedUrl(finalUrl);
      }

      if (invoiceReference) {
        setInvoiceRef(invoiceReference);
        try {
          window.sessionStorage?.setItem(LAST_INVOICE_REF_KEY, invoiceReference);
        } catch {
          // ignore
        }
      }

      if (nextRedemptionToken) {
        setRedemptionToken(nextRedemptionToken);
      }
      clearPendingItemisedState();
      await loadAnalytics(targetId);

      if (shouldRedirect && resolvedStatus === 'published' && (resolvedSlug || finalUrl)) {
        navigateToReader(resolvedSlug, finalUrl);
      }
    },
    [
      authToken,
      clearPendingItemisedState,
      loadAnalytics,
      navigateToReader,
      publication?.id,
      publication?.slug,
      slug,
      title,
    ]
  );

  // Post-checkout return for R19.99 itemised flipbook publish (mirrors PdfCompressor)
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
      setError('Itemised R19.99 publish checkout was cancelled. Your preview is still ready.');
      return;
    }

    if (retryGuardRef.current) return;
    retryGuardRef.current = true;

    const pending = readSessionJson(PENDING_ITEMISED_KEY);
    const correlation = readSessionJson(CHECKOUT_CORRELATION_KEY);
    const handoff = readSessionJson(FLIPBOOK_HANDOFF_KEY);

    const artifactId = pending?.artifactId || correlation?.artifactId || null;
    const flipbookId =
      pending?.flipbookId ||
      correlation?.flipbookId ||
      handoff?.flipbookId ||
      jobIdFromQuery ||
      null;
    const flipbookSlug =
      pending?.slug || correlation?.slug || handoff?.slug || slug || '';
    const resolvedRef =
      refFromQuery ||
      pending?.invoiceReference ||
      correlation?.invoiceReference ||
      handoff?.invoiceReference ||
      '';

    fetch(`${API_BASE_URL}/api/downloads/redeem`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      body: JSON.stringify({
        operation: OPERATION,
        kind: 'flipbook_publication',
        artifactId,
        jobId: flipbookId || undefined,
        slug: flipbookSlug || undefined,
        invoiceReference: resolvedRef || undefined,
      }),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (res.status === 402) {
          clearPendingItemisedState();
          setItemisedModal({
            open: true,
            operation: OPERATION,
            artifactId,
            fileName: `${flipbookSlug || 'flipbook'} (Web Flipbook)`,
            outputBytes: pending?.outputBytes || effectiveFile?.size || 0,
            sha256: pending?.sha256 || correlation?.sha256 || '',
          });
          return;
        }
        if (!res.ok) {
          throw new Error(data.error || 'Could not redeem flipbook entitlement.');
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

        await finalizePaidPublish({
          flipbookId: data.jobId || flipbookId,
          flipbookSlug: data.slug || flipbookSlug,
          nextRedemptionToken: nextToken,
          invoiceReference: data.invoiceReference || resolvedRef,
          shouldRedirect: true,
        });
      })
      .catch((err) => {
        setError(err?.message || 'Unable to complete itemised flipbook publish.');
      });
  }, [
    authToken,
    clearPendingItemisedState,
    effectiveFile?.size,
    finalizePaidPublish,
    slug,
  ]);

  const addHotspot = (e) => {
    e.preventDefault();
    if (!draftLink.url.trim()) return;
    setHotspots((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        page: activePage,
        label: draftLink.label.trim() || 'Open link',
        url: draftLink.url.trim(),
        mediaType: draftLink.mediaType,
        x: 15,
        y: Math.min(82, 20 + prev.length * 8),
        w: 32,
        h: 8,
      },
    ]);
    setDraftLink({ label: '', url: '', mediaType: 'link' });
  };

  const removeHotspot = (id) => {
    setHotspots((prev) => prev.filter((h) => h.id !== id));
  };

  const handlePublish = async () => {
    setError('');

    if (!authToken || !user) {
      onRequireAuth?.('flipbook');
      return;
    }
    if (!effectiveFile) {
      setError('Select or load a PDF first to create a flipbook preview.');
      return;
    }

    setPublishing(true);
    try {
      const formData = new FormData();
      formData.append('file', effectiveFile);
      formData.append(
        'manifest',
        JSON.stringify({
          title: title.trim() || effectiveFile.name.replace(/\.pdf$/i, ''),
          slug: slug.trim() || undefined,
          brandColor,
          layoutMode,
          hotspots,
          popiaOptInUpload: true,
        })
      );

      const res = await fetch(`${API_BASE_URL}/api/flipbooks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
        body: formData,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'Failed to create flipbook preview.');

      setPublication(data);
      const resolvedSlug = data.slug || slug;

      const isPaidOrPublished = data.status === 'published' && !data.requiresPayment;
      const readerUrl = persistFlipbookHandoff({
        flipbookId: data.id,
        slug: resolvedSlug,
        title: data.title || title || resolvedSlug,
        invoiceReference: invoiceRef || null,
        status: isPaidOrPublished ? 'published' : 'preview',
      });

      if (isPaidOrPublished) {
        const finalUrl = data.url || data.publicUrl || readerUrl;
        setPublishedUrl(finalUrl);
        await loadAnalytics(data.id);
        navigateToReader(resolvedSlug, finalUrl);
      } else {
        setPublishedUrl('');
        setAnalytics(null);
      }
    } catch (err) {
      setError(err?.message || 'Unable to create flipbook preview.');
    } finally {
      setPublishing(false);
    }
  };

  const openItemisedCheckout = async () => {
    setError('');
    if (!authToken || !user) {
      onRequireAuth?.('flipbook');
      return;
    }
    if (!publication?.id) {
      setError('Generate a preview first before paying.');
      return;
    }

    const sha256 = effectiveFile ? await computeSha256Hex(effectiveFile) : '';
    const cleanSlug = publication.slug || slug || 'flipbook';
    const readerUrl = persistFlipbookHandoff({
      flipbookId: publication.id,
      slug: cleanSlug,
      title: title || cleanSlug,
      invoiceReference: invoiceRef || null,
      status: publication.status || 'preview',
    });

    const correlation = {
      kind: 'flipbook_publication',
      jobId: publication.id,
      flipbookId: publication.id,
      artifactId: publication.id,
      slug: cleanSlug,
      readerUrl,
      fileName: `${cleanSlug} (Web Flipbook)`,
      sha256,
      invoiceReference: invoiceRef || null,
      createdAt: Date.now(),
    };
    writeSessionJson(CHECKOUT_CORRELATION_KEY, correlation);

    const job = {
      kind: 'flipbook_publication',
      operation: OPERATION,
      artifactId: publication.id,
      flipbookId: publication.id,
      slug: cleanSlug,
      readerUrl,
      fileName: `${cleanSlug} (Web Flipbook)`,
      outputBytes: effectiveFile?.size || 0,
      sha256,
    };
    writeSessionJson(PENDING_ITEMISED_KEY, job);

    setItemisedModal({ open: true, ...job });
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

      await finalizePaidPublish({
        flipbookId: publication?.id || payload?.jobId || null,
        flipbookSlug: payload?.slug || publication?.slug || slug,
        nextRedemptionToken: nextToken,
        invoiceReference: payload?.invoiceReference || '',
        shouldRedirect: true,
      });
    },
    [finalizePaidPublish, publication?.id, publication?.slug, slug]
  );

  const copyShareUrl = async () => {
    if (!publishedUrl) return;
    await navigator.clipboard?.writeText(publishedUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const billingAmount = Number(publication?.amount ?? ITEMIZED_PRICE).toFixed(2);
  const billingCurrency = publication?.currency || ITEMIZED_CURRENCY;
  const activeSlug = publication?.slug || slug;
  const previewHref =
    publication?.previewUrl ||
    (activeSlug ? `${window.location.origin}/flipbook/${activeSlug}?preview=1` : '');
  const readerHref = publishedUrl || buildFlipbookReaderUrl(activeSlug);

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-4">
        <div className="space-y-1">
          <div className="inline-flex items-center gap-2 text-indigo-700 font-bold text-sm">
            <BookOpen className="w-4 h-4" />
            <span>Interactive Flipbooks &amp; Web Publications</span>
          </div>
          <p className="text-xs text-slate-600">
            Preview your flipbook first, then pay R{ITEMIZED_PRICE.toFixed(2)} via Yoco itemized only when
            ready to publish (or publish free with Pro).
          </p>
        </div>
        <span className="text-[11px] px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 font-semibold">
          {isPro ? 'Pro • Included' : `Preview free • R${ITEMIZED_PRICE.toFixed(2)} / publish`}
        </span>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left: Branding & Hotspots */}
        <div className="space-y-4 lg:col-span-1">
          <div className="space-y-2">
            <label className="block text-xs font-semibold text-slate-700">Source PDF</label>
            <input
              type="file"
              accept="application/pdf"
              onChange={(e) => setFile(e.target.files?.[0] || null)}
              className="block w-full text-xs text-slate-600 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border file:border-slate-200 file:bg-slate-50 file:font-semibold"
            />
            {effectiveFile && (
              <p className="text-[11px] text-slate-500 truncate">Loaded: {effectiveFile.name}</p>
            )}
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-semibold text-slate-700">Publication Title</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Q1 Rate Card & Catalog"
              className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="block text-xs font-semibold text-slate-700">Slug</label>
              <input
                type="text"
                value={slug}
                onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
                placeholder="q1-catalog"
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg"
              />
            </div>
            <div className="space-y-1">
              <label className="block text-xs font-semibold text-slate-700">Brand Accent</label>
              <input
                type="color"
                value={brandColor}
                onChange={(e) => setBrandColor(e.target.value)}
                className="w-full h-[34px] p-1 border border-slate-200 rounded-lg bg-white"
              />
            </div>
          </div>

          <form
            onSubmit={addHotspot}
            className="p-3.5 rounded-xl bg-[#fdfbf7] border border-slate-200 space-y-2.5"
          >
            <div className="flex items-center justify-between text-xs font-semibold text-slate-800">
              <span>Add Overlay (Page {activePage})</span>
              <select
                value={draftLink.mediaType}
                onChange={(e) => setDraftLink((d) => ({ ...d, mediaType: e.target.value }))}
                className="text-[11px] border border-slate-200 rounded px-1.5 py-0.5 bg-white"
              >
                <option value="link">Link</option>
                <option value="video">Video Embed</option>
                <option value="audio">Audio Clip</option>
              </select>
            </div>
            <input
              type="text"
              value={draftLink.label}
              onChange={(e) => setDraftLink((d) => ({ ...d, label: e.target.value }))}
              placeholder="Button label (e.g. Watch Demo)"
              className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
            />
            <input
              type="url"
              value={draftLink.url}
              onChange={(e) => setDraftLink((d) => ({ ...d, url: e.target.value }))}
              placeholder="https://..."
              className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
            />
            <button
              type="submit"
              className="w-full py-2 px-3 rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 transition"
            >
              Add to Page {activePage}
            </button>
          </form>

          <button
            type="button"
            disabled={publishing}
            onClick={handlePublish}
            className="w-full py-2.5 px-4 rounded-xl text-white text-xs font-semibold shadow-sm transition disabled:opacity-60 inline-flex items-center justify-center gap-2"
            style={{ backgroundColor: brandColor }}
          >
            <Globe className="w-4 h-4" />
            <span>
              {publishing
                ? 'Saving Preview...'
                : isPro
                  ? 'Publish Web Flipbook'
                  : 'Create Free Preview (Pay After)'}
            </span>
          </button>

          {requiresPayment && (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 space-y-2.5">
              <div className="text-xs font-semibold text-amber-950">
                Preview Ready — Pay R{billingAmount} via Yoco to Publish
              </div>
              <p className="text-[11px] text-amber-800">
                No charge has been made yet. Completing the itemized modal unlocks your public reader link and
                live analytics.
              </p>
              <button
                type="button"
                onClick={openItemisedCheckout}
                className="w-full py-2 px-3 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold transition inline-flex items-center justify-center gap-2"
              >
                <CreditCard className="w-4 h-4" />
                <span>
                  {redemptionToken
                    ? 'Redeem & Publish Flipbook'
                    : `Pay R${billingAmount} via Yoco & Publish`}
                </span>
              </button>
            </div>
          )}
        </div>

        {/* Right: Stage & Overlays List */}
        <div className="lg:col-span-2 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setLayoutMode('spread')}
                className={`px-3 py-1 rounded-lg text-xs font-semibold border ${
                  layoutMode === 'spread'
                    ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                    : 'bg-white text-slate-600 border-slate-200'
                }`}
              >
                2-Page Spread
              </button>
              <button
                type="button"
                onClick={() => setLayoutMode('single')}
                className={`px-3 py-1 rounded-lg text-xs font-semibold border ${
                  layoutMode === 'single'
                    ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                    : 'bg-white text-slate-600 border-slate-200'
                }`}
              >
                Single Page
              </button>
            </div>

            <div className="flex items-center gap-2 text-xs">
              <button
                type="button"
                disabled={activePage <= 1}
                onClick={() => setActivePage((p) => Math.max(1, p - (layoutMode === 'spread' ? 2 : 1)))}
                className="px-2.5 py-1 rounded border border-slate-200 bg-white disabled:opacity-40"
              >
                Prev
              </button>
              <span className="font-semibold text-slate-700">
                Page {visiblePages.join('–')} of {numPages}
              </span>
              <button
                type="button"
                disabled={activePage >= numPages}
                onClick={() =>
                  setActivePage((p) => Math.min(numPages, p + (layoutMode === 'spread' ? 2 : 1)))
                }
                className="px-2.5 py-1 rounded border border-slate-200 bg-white disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>

          <div
            className="relative min-h-[300px] rounded-2xl border-2 p-5 flex flex-col justify-between bg-slate-50 gap-4"
            style={{ borderColor: brandColor }}
          >
            <div className="flex items-center justify-between text-xs text-slate-500">
              <span className="font-semibold text-slate-800">
                {title || 'Untitled Publication'}
              </span>
              <div className="flex items-center gap-2">
                {requiresPayment && (
                  <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px] font-semibold">
                    Preview Only
                  </span>
                )}
                <span>{layoutMode === 'spread' ? 'Spread Preview' : 'Single-Page Preview'}</span>
              </div>
            </div>

            <div
              className={`relative grid gap-3 ${
                visiblePages.length > 1 ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1'
              }`}
            >
              {visiblePages.map((p) => (
                <div
                  key={p}
                  className="relative rounded-xl border border-slate-200 bg-white p-2 overflow-hidden flex items-center justify-center min-h-[240px]"
                >
                  {pdfLoading ? (
                    <span className="text-xs text-slate-400">Rendering page {p}...</span>
                  ) : pdfDoc ? (
                    <PdfPageCanvas pdfDoc={pdfDoc} pageNumber={p} />
                  ) : (
                    <span className="text-xs text-slate-400">
                      Select a PDF to render page {p}
                    </span>
                  )}

                  {hotspots
                    .filter((h) => h.page === p)
                    .map((h) => (
                      <div
                        key={h.id}
                        style={{
                          left: `${h.x}%`,
                          top: `${h.y}%`,
                          width: `${h.w}%`,
                          height: `${h.h}%`,
                        }}
                        className="absolute rounded border border-indigo-500/80 bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-950 truncate pointer-events-none"
                      >
                        {h.label}
                      </div>
                    ))}
                </div>
              ))}
            </div>

            {pageHotspots.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {pageHotspots.map((h) => (
                  <span
                    key={h.id}
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-white border border-slate-200 shadow-2xs"
                  >
                    {h.mediaType === 'link' ? (
                      <Link2 className="w-3.5 h-3.5 text-indigo-600" />
                    ) : (
                      <PlaySquare className="w-3.5 h-3.5 text-indigo-600" />
                    )}
                    {h.label}
                    <button
                      type="button"
                      onClick={() => removeHotspot(h.id)}
                      aria-label={`Remove ${h.label}`}
                      className="text-slate-400 hover:text-rose-600"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="text-[11px] text-slate-400 flex items-center justify-between gap-2">
              <span>
                {hotspots.length} total interactive overlay(s)
                {invoiceRef ? ` • Invoice ${invoiceRef}` : ''}
              </span>
              {previewHref && requiresPayment ? (
                <a
                  href={previewHref}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-indigo-600 font-semibold hover:underline"
                >
                  <Eye className="w-3.5 h-3.5" />
                  Open Private Preview
                </a>
              ) : (
                <span>{billingCurrency} itemized billing</span>
              )}
            </div>
          </div>

          {publishedUrl && (
            <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="font-semibold text-emerald-950">Published Flipbook Reader Link</div>
                <a
                  href={readerHref}
                  onClick={(e) => {
                    if (onOpenReader && activeSlug) {
                      e.preventDefault();
                      onOpenReader(activeSlug, readerHref);
                    }
                  }}
                  className="block truncate font-mono text-emerald-800 underline hover:text-emerald-950"
                >
                  {publishedUrl}
                </a>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <a
                  href={readerHref}
                  onClick={(e) => {
                    if (onOpenReader && activeSlug) {
                      e.preventDefault();
                      onOpenReader(activeSlug, readerHref);
                    }
                  }}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-700 text-white font-semibold hover:bg-emerald-800"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Open Reader
                </a>
                <button
                  type="button"
                  onClick={copyShareUrl}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white border border-emerald-300 text-emerald-800 font-semibold"
                >
                  {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copied ? 'Copied' : 'Copy Link'}
                </button>
              </div>
            </div>
          )}

          {analytics && (
            <div className="grid grid-cols-3 gap-3 text-center">
              <div className="p-3 rounded-xl border border-slate-200 bg-[#fdfbf7]">
                <div className="text-[11px] text-slate-500">Views</div>
                <div className="text-base font-bold text-slate-900">{analytics.views ?? 0}</div>
              </div>
              <div className="p-3 rounded-xl border border-slate-200 bg-[#fdfbf7]">
                <div className="text-[11px] text-slate-500">Link Clicks</div>
                <div className="text-base font-bold text-slate-900">{analytics.linkClicks ?? 0}</div>
              </div>
              <div className="p-3 rounded-xl border border-slate-200 bg-[#fdfbf7] flex flex-col items-center justify-center">
                <BarChart3 className="w-4 h-4 text-indigo-600 mb-0.5" />
                <div className="text-xs font-semibold text-slate-700">Live Telemetry</div>
              </div>
            </div>
          )}
        </div>
      </div>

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