import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  BookOpen,
  ExternalLink,
  PlaySquare,
  ChevronLeft,
  ChevronRight,
  ArrowLeft,
  Eye,
  CreditCard,
  FileText,
} from 'lucide-react';

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  'https://api.inkpdf.co';

const ITEMIZED_PRICE = 19.99;
const ITEMIZED_CURRENCY = 'ZAR';

function sanitizeExternalUrl(rawUrl = '') {
  try {
    const parsed = new URL(String(rawUrl).trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}

export default function FlipbookReader({
  slug,
  authToken,
  onBackToStudio,
  onRequireAuth,
}) {
  const [publication, setPublication] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [paymentRequired, setPaymentRequired] = useState(null);
  const [checkingOut, setCheckingOut] = useState(false);
  const [checkoutInfo, setCheckoutInfo] = useState(null);
  const [page, setPage] = useState(1);
  const [layoutMode, setLayoutMode] = useState('spread');
  const [activeMedia, setActiveMedia] = useState(null);

  const eventQueueRef = useRef([]);
  const pageEnterAtRef = useRef(Date.now());

  const flushEvents = useCallback(
    (flipbookId, useBeacon = false) => {
      if (!flipbookId || eventQueueRef.current.length === 0) return;
      const batch = eventQueueRef.current.splice(0, eventQueueRef.current.length);
      const url = `${API_BASE_URL}/api/flipbooks/${encodeURIComponent(flipbookId)}/events`;
      const payload = JSON.stringify({ events: batch });

      if (useBeacon && typeof navigator !== 'undefined' && navigator.sendBeacon) {
        const blob = new Blob([payload], { type: 'application/json' });
        if (navigator.sendBeacon(url, blob)) return;
      }

      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        keepalive: useBeacon,
      }).catch(() => {});
    },
    []
  );

  const enqueueEvent = useCallback((type, meta = {}) => {
    eventQueueRef.current.push({
      type,
      ts: new Date().toISOString(),
      ...meta,
    });
  }, []);

  const loadPublication = useCallback(async (signalCancelledRef) => {
    setLoading(true);
    setError('');
    setPaymentRequired(null);

    try {
      const headers = {};
      if (authToken) {
        headers.Authorization = `Bearer ${authToken}`;
      }

      const res = await fetch(
        `${API_BASE_URL}/api/flipbooks/${encodeURIComponent(slug)}`,
        { headers }
      );
      const data = await res.json().catch(() => ({}));

      if (res.status === 402 || data?.code === 'PAYMENT_REQUIRED') {
        if (!signalCancelledRef.current) {
          setPaymentRequired({
            amount: Number(data?.amount ?? ITEMIZED_PRICE),
            currency: data?.currency || ITEMIZED_CURRENCY,
            status: data?.status || 'preview',
            message:
              data?.error ||
              'This flipbook requires itemized payment before public viewing.',
          });
        }
        return;
      }

      if (!res.ok) {
        throw new Error(data?.error || `Publication not found (${res.status})`);
      }

      if (!signalCancelledRef.current) {
        setPublication(data);
        setLayoutMode(data.layoutMode === 'single' ? 'single' : 'spread');
        pageEnterAtRef.current = Date.now();

        if (data.status === 'published' && !data.isPreview) {
          enqueueEvent('open', { page: 1 });
          flushEvents(data.id, false);
        }
      }
    } catch (err) {
      if (!signalCancelledRef.current) {
        setError(err?.message || 'Unable to load flipbook.');
      }
    } finally {
      if (!signalCancelledRef.current) {
        setLoading(false);
      }
    }
  }, [slug, authToken, enqueueEvent, flushEvents]);

  useEffect(() => {
    const cancelledRef = { current: false };
    if (slug) {
      loadPublication(cancelledRef);
    }
    return () => {
      cancelledRef.current = true;
    };
  }, [slug, loadPublication]);

  const isPublished = publication?.status === 'published' && !publication?.isPreview;

  useEffect(() => {
    if (!publication?.id || !isPublished) return undefined;

    const interval = window.setInterval(() => {
      flushEvents(publication.id, false);
    }, 10000);

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        const dwellMs = Date.now() - pageEnterAtRef.current;
        enqueueEvent('page_dwell', { page, dwellMs });
        flushEvents(publication.id, true);
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
      flushEvents(publication.id, true);
    };
  }, [publication?.id, isPublished, page, enqueueEvent, flushEvents]);

  const goToPage = (nextPage) => {
    const total = publication?.pageCount || 1;
    const clamped = Math.max(1, Math.min(total, nextPage));
    const dwellMs = Date.now() - pageEnterAtRef.current;
    if (publication?.id && isPublished) {
      enqueueEvent('page_dwell', { page, dwellMs });
      enqueueEvent('page_view', { page: clamped });
    }
    pageEnterAtRef.current = Date.now();
    setPage(clamped);
  };

  const handlePayToUnlock = async () => {
    setError('');
    if (!authToken) {
      onRequireAuth?.('flipbook');
      return;
    }
    if (!publication?.id) {
      setError('Sign in as the flipbook owner to start itemized checkout.');
      return;
    }

    setCheckingOut(true);
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/flipbooks/${encodeURIComponent(publication.id)}/checkout`,
        {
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
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'Failed to initiate checkout.');

      if (data.alreadyPaid || data.status === 'published') {
        const cancelledRef = { current: false };
        await loadPublication(cancelledRef);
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

  if (loading) {
    return (
      <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center text-sm text-slate-600">
        Loading flipbook publication...
      </div>
    );
  }

  if (paymentRequired) {
    const amount = Number(paymentRequired.amount ?? ITEMIZED_PRICE).toFixed(2);
    const currency = paymentRequired.currency || ITEMIZED_CURRENCY;

    return (
      <div className="bg-white border border-amber-200 rounded-2xl p-8 space-y-4 text-center">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-amber-50 text-amber-900 text-xs font-semibold">
          <CreditCard className="w-3.5 h-3.5" />
          <span>Itemized Publish Required • {currency} {amount}</span>
        </div>
        <p className="text-sm font-semibold text-slate-900">{paymentRequired.message}</p>
        <p className="text-xs text-slate-500">
          Preview is private to the owner until the itemized publish fee is settled.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {!authToken && onRequireAuth && (
            <button
              type="button"
              onClick={() => onRequireAuth('flipbook')}
              className="px-4 py-2 rounded-lg bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700"
            >
              Sign In as Owner
            </button>
          )}
          <button
            type="button"
            onClick={onBackToStudio}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-semibold"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Back to Flipbook Studio
          </button>
        </div>
      </div>
    );
  }

  if (error || !publication) {
    return (
      <div className="bg-white border border-rose-200 rounded-2xl p-8 space-y-4 text-center">
        <p className="text-sm font-semibold text-rose-700">
          {error || 'This flipbook is unavailable.'}
        </p>
        <button
          type="button"
          onClick={onBackToStudio}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-semibold"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          Back to Flipbook Studio
        </button>
      </div>
    );
  }

  const accent = /^#[0-9a-fA-F]{6}$/.test(publication.brandColor || '')
    ? publication.brandColor
    : '#4f46e5';
  const totalPages = Math.max(1, publication.pageCount || 1);
  const visiblePages =
    layoutMode === 'spread'
      ? [page, page + 1].filter((p) => p <= totalPages)
      : [page];
  const hotspots = (publication.hotspots || []).filter((h) => visiblePages.includes(h.page));
  const pdfHref = sanitizeExternalUrl(
    publication.pdfUrl || `${API_BASE_URL}/api/flipbooks/${encodeURIComponent(slug)}/pdf`
  );
  const billingAmount = Number(publication.amount ?? ITEMIZED_PRICE).toFixed(2);
  const billingCurrency = publication.currency || ITEMIZED_CURRENCY;

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm space-y-5">
      {!isPublished && (
        <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="space-y-0.5">
            <div className="font-semibold text-amber-950">
              Private Preview Mode — Pay {billingCurrency} {billingAmount} to Publish
            </div>
            <div className="text-amber-800">
              Reader telemetry is paused during preview. Publish to unlock public sharing and live analytics.
            </div>
          </div>
          <button
            type="button"
            disabled={checkingOut}
            onClick={handlePayToUnlock}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-semibold disabled:opacity-60"
          >
            <CreditCard className="w-3.5 h-3.5" />
            <span>
              {checkingOut
                ? 'Creating Invoice...'
                : `Pay ${billingCurrency} ${billingAmount} & Publish`}
            </span>
          </button>
        </div>
      )}

      {checkoutInfo?.invoiceId && !checkoutInfo?.checkoutUrl && (
        <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-700 font-mono">
          Invoice {checkoutInfo.invoiceId} created ({checkoutInfo.status}).
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div className="space-y-0.5">
          <div className="inline-flex items-center gap-2 text-sm font-bold text-slate-900">
            <BookOpen className="w-4 h-4" style={{ color: accent }} />
            <span>{publication.title || slug}</span>
            {!isPublished && (
              <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px] font-semibold">
                Preview Only
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-500 flex items-center gap-2">
            <span>/flipbook/{slug}</span>
            <span>•</span>
            <span className="inline-flex items-center gap-1">
              <Eye className="w-3 h-3" /> Page {visiblePages.join('–')} of {totalPages}
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {pdfHref && (
            <a
              href={pdfHref}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <FileText className="w-3.5 h-3.5" />
              Source PDF
            </a>
          )}
          <button
            type="button"
            onClick={() => setLayoutMode((m) => (m === 'spread' ? 'single' : 'spread'))}
            className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            {layoutMode === 'spread' ? 'Single Page' : '2-Page Spread'}
          </button>
          <button
            type="button"
            onClick={onBackToStudio}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-slate-100 text-xs font-semibold text-slate-700 hover:bg-slate-200"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Studio
          </button>
        </div>
      </div>

      <div
        className="relative min-h-[380px] rounded-2xl border-2 bg-slate-50 p-6 flex flex-col justify-between"
        style={{ borderColor: accent }}
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 flex-1">
          {visiblePages.map((p) => {
            const safeImg = publication.pageImages?.[p - 1]
              ? sanitizeExternalUrl(publication.pageImages[p - 1])
              : '';
            return (
              <div
                key={p}
                className={`rounded-xl bg-white border border-slate-200 p-5 flex items-center justify-center text-xs text-slate-500 ${
                  visiblePages.length === 1 ? 'md:col-span-2' : ''
                }`}
              >
                {safeImg ? (
                  <img
                    src={safeImg}
                    alt={`Page ${p}`}
                    className="max-h-[420px] w-auto object-contain rounded"
                  />
                ) : (
                  <span>Page {p} rendered from R2 snapshot</span>
                )}
              </div>
            );
          })}
        </div>

        {hotspots.length > 0 && (
          <div className="mt-4 flex flex-wrap gap-2">
            {hotspots.map((spot) => {
              const safeUrl = sanitizeExternalUrl(spot.url);
              if (!safeUrl) return null;

              if (spot.mediaType === 'link') {
                return (
                  <a
                    key={spot.id}
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => {
                      if (!isPublished) return;
                      enqueueEvent('link_click', {
                        page: spot.page,
                        hotspotId: spot.id,
                        url: safeUrl,
                      });
                      flushEvents(publication.id, false);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold text-white shadow-xs"
                    style={{ backgroundColor: accent }}
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    {spot.label || 'Open Link'}
                  </a>
                );
              }

              return (
                <button
                  key={spot.id}
                  type="button"
                  onClick={() => {
                    if (isPublished) {
                      enqueueEvent('media_play', {
                        page: spot.page,
                        hotspotId: spot.id,
                        mediaType: spot.mediaType,
                        url: safeUrl,
                      });
                      flushEvents(publication.id, false);
                    }
                    setActiveMedia({ ...spot, safeUrl });
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold bg-white border border-slate-300 text-slate-800 hover:bg-slate-100"
                >
                  <PlaySquare className="w-3.5 h-3.5" style={{ color: accent }} />
                  {spot.label || `Play ${spot.mediaType}`}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {activeMedia && (
        <div className="p-4 rounded-xl border border-slate-200 bg-slate-900 text-white space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold">{activeMedia.label}</span>
            <button
              type="button"
              onClick={() => setActiveMedia(null)}
              className="text-slate-300 hover:text-white"
            >
              Close
            </button>
          </div>
          {activeMedia.mediaType === 'audio' ? (
            <audio src={activeMedia.safeUrl} controls className="w-full" />
          ) : (
            <iframe
              src={activeMedia.safeUrl}
              title={activeMedia.label || 'Embedded media'}
              className="w-full h-64 rounded-lg border-0 bg-black"
              sandbox="allow-scripts allow-same-origin allow-presentation"
            />
          )}
        </div>
      )}

      <div className="flex items-center justify-between">
        <button
          type="button"
          disabled={page <= 1}
          onClick={() => goToPage(page - (layoutMode === 'spread' ? 2 : 1))}
          className="inline-flex items-center gap-1 px-4 py-2 rounded-lg border border-slate-200 text-xs font-semibold disabled:opacity-40"
        >
          <ChevronLeft className="w-4 h-4" /> Previous
        </button>
        <span className="text-xs text-slate-500">
          Aggregated POPIA-safe reader telemetry • No raw IP stored
        </span>
        <button
          type="button"
          disabled={page >= totalPages}
          onClick={() => goToPage(page + (layoutMode === 'spread' ? 2 : 1))}
          className="inline-flex items-center gap-1 px-4 py-2 rounded-lg border border-slate-200 text-xs font-semibold disabled:opacity-40"
        >
          Next <ChevronRight className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}