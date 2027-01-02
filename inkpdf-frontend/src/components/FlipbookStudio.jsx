import React, { useState, useMemo, useEffect, useRef } from 'react';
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
} from 'lucide-react';
import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  'https://api.inkpdf.co';

const ITEMIZED_PRICE = 19.99;
const ITEMIZED_CURRENCY = 'ZAR';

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
  authToken,
  initialFile,
  onRequireAuth,
}) {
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
  const [checkingOut, setCheckingOut] = useState(false);
  const [publication, setPublication] = useState(null);
  const [checkoutInfo, setCheckoutInfo] = useState(null);
  const [publishedUrl, setPublishedUrl] = useState('');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [analytics, setAnalytics] = useState(null);

  const effectiveFile = file || initialFile;
  const requiresPayment =
    publication?.status === 'preview' || Boolean(publication?.requiresPayment);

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

  const loadAnalytics = async (flipbookId) => {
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
  };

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
        // Normalized 0-100 coordinates for responsive overlays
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
    setCheckoutInfo(null);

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

      const isPaidOrPublished = data.status === 'published' && !data.requiresPayment;
      if (isPaidOrPublished) {
        const shareUrl =
          data.url ||
          data.publicUrl ||
          `${window.location.origin}/flipbook/${data.slug || slug}`;
        setPublishedUrl(shareUrl);
        await loadAnalytics(data.id);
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

  const handlePayAfterPreview = async () => {
    setError('');
    if (!authToken || !user) {
      onRequireAuth?.('flipbook');
      return;
    }
    if (!publication?.id) {
      setError('Generate a preview first before paying.');
      return;
    }

    setCheckingOut(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/flipbooks/${publication.id}/checkout`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          billingMode: 'itemized',
          amount: Number(publication.amount ?? ITEMIZED_PRICE),
          currency: publication.currency || ITEMIZED_CURRENCY,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'Failed to initiate itemized checkout.');

      if (data.alreadyPaid || data.status === 'published') {
        const shareUrl =
          data.url || `${window.location.origin}/flipbook/${publication.slug}`;
        setPublication((prev) => ({ ...prev, status: 'published', requiresPayment: false }));
        setPublishedUrl(shareUrl);
        await loadAnalytics(publication.id);
        return;
      }

      setCheckoutInfo(data);
      if (data.checkoutUrl) {
        window.location.assign(data.checkoutUrl);
      }
    } catch (err) {
      setError(err?.message || 'Unable to start R19.99 checkout.');
    } finally {
      setCheckingOut(false);
    }
  };

  const copyShareUrl = async () => {
    if (!publishedUrl) return;
    await navigator.clipboard?.writeText(publishedUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const billingAmount = Number(publication?.amount ?? ITEMIZED_PRICE).toFixed(2);
  const billingCurrency = publication?.currency || ITEMIZED_CURRENCY;
  const previewHref =
    publication?.previewUrl ||
    (publication?.slug ? `${window.location.origin}/flipbook/${publication.slug}?preview=1` : '');

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-100 pb-4">
        <div className="space-y-1">
          <div className="inline-flex items-center gap-2 text-indigo-700 font-bold text-sm">
            <BookOpen className="w-4 h-4" />
            <span>Interactive Flipbooks &amp; Web Publications</span>
          </div>
          <p className="text-xs text-slate-600">
            Preview your flipbook first, then pay R{ITEMIZED_PRICE.toFixed(2)} itemized only when ready to publish
            (or publish free with Pro).
          </p>
        </div>
        <span className="text-[11px] px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 font-semibold">
          {isPro ? 'Pro • Included' : `Itemized • R${ITEMIZED_PRICE.toFixed(2)} after preview`}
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
                Preview Ready — Pay {billingCurrency} {billingAmount} to Publish
              </div>
              <p className="text-[11px] text-amber-800">
                No charge has been made yet. Completing itemized checkout unlocks the public URL and live
                analytics.
              </p>
              <button
                type="button"
                disabled={checkingOut}
                onClick={handlePayAfterPreview}
                className="w-full py-2 px-3 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold transition disabled:opacity-60 inline-flex items-center justify-center gap-2"
              >
                <CreditCard className="w-4 h-4" />
                <span>
                  {checkingOut
                    ? 'Creating Invoice...'
                    : `Pay ${billingCurrency} ${billingAmount} & Publish`}
                </span>
              </button>
              {checkoutInfo?.invoiceId && !checkoutInfo?.checkoutUrl && (
                <div className="text-[11px] text-amber-900 font-mono break-all">
                  Invoice {checkoutInfo.invoiceId} created ({checkoutInfo.status}).
                </div>
              )}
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
              <span>{hotspots.length} total interactive overlay(s)</span>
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
                <span>POPIA opt-in publish</span>
              )}
            </div>
          </div>

          {publishedUrl && (
            <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between gap-3 text-xs">
              <span className="truncate font-medium text-emerald-900">{publishedUrl}</span>
              <button
                type="button"
                onClick={copyShareUrl}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white border border-emerald-300 text-emerald-800 font-semibold shrink-0"
              >
                {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'Copied' : 'Copy Link'}
              </button>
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
    </div>
  );
}