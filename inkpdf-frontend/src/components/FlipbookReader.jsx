import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  BookOpen,
  ExternalLink,
  PlaySquare,
  ChevronLeft,
  ChevronRight,
  ArrowLeft,
  Eye,
} from 'lucide-react';

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  'https://api.inkpdf.co';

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

export default function FlipbookReader({ slug, onBackToStudio }) {
  const [publication, setPublication] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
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

  useEffect(() => {
    let cancelled = false;
    async function loadPublication() {
      setLoading(true);
      setError('');
      try {
        const res = await fetch(
          `${API_BASE_URL}/api/flipbooks/${encodeURIComponent(slug)}`
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data?.error || `Publication not found (${res.status})`);
        }
        if (!cancelled) {
          setPublication(data);
          setLayoutMode(data.layoutMode === 'single' ? 'single' : 'spread');
          pageEnterAtRef.current = Date.now();
          enqueueEvent('open', { page: 1 });
          flushEvents(data.id, false);
        }
      } catch (err) {
        if (!cancelled) setError(err?.message || 'Unable to load flipbook.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    if (slug) loadPublication();
    return () => {
      cancelled = true;
    };
  }, [slug, enqueueEvent, flushEvents]);

  useEffect(() => {
    if (!publication?.id) return undefined;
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
  }, [publication?.id, page, enqueueEvent, flushEvents]);

  const goToPage = (nextPage) => {
    const total = publication?.pageCount || 1;
    const clamped = Math.max(1, Math.min(total, nextPage));
    const dwellMs = Date.now() - pageEnterAtRef.current;
    if (publication?.id) {
      enqueueEvent('page_dwell', { page, dwellMs });
      enqueueEvent('page_view', { page: clamped });
    }
    pageEnterAtRef.current = Date.now();
    setPage(clamped);
  };

  if (loading) {
    return (
      <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center text-sm text-slate-600">
        Loading flipbook publication...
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
  const visiblePages =
    layoutMode === 'spread' ? [page, page + 1].filter((p) => p <= (publication.pageCount || 1)) : [page];
  const hotspots = (publication.hotspots || []).filter((h) => visiblePages.includes(h.page));

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div className="space-y-0.5">
          <div className="inline-flex items-center gap-2 text-sm font-bold text-slate-900">
            <BookOpen className="w-4 h-4" style={{ color: accent }} />
            <span>{publication.title || slug}</span>
          </div>
          <p className="text-[11px] text-slate-500 flex items-center gap-2">
            <span>/flipbook/{slug}</span>
            <span>•</span>
            <span className="inline-flex items-center gap-1">
              <Eye className="w-3 h-3" /> Page {visiblePages.join('–')} of {publication.pageCount || 1}
            </span>
          </p>
        </div>

        <div className="flex items-center gap-2">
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
          {visiblePages.map((p) => (
            <div
              key={p}
              className={`rounded-xl bg-white border border-slate-200 p-5 flex items-center justify-center text-xs text-slate-500 ${
                visiblePages.length === 1 ? 'md:col-span-2' : ''
              }`}
            >
              {publication.pageImages?.[p - 1] ? (
                <img
                  src={sanitizeExternalUrl(publication.pageImages[p - 1])}
                  alt={`Page ${p}`}
                  className="max-h-[420px] w-auto object-contain rounded"
                />
              ) : (
                <span>Page {p} rendered from R2 snapshot</span>
              )}
            </div>
          ))}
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
                      enqueueEvent('link_click', { page: spot.page, hotspotId: spot.id });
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
                    enqueueEvent('media_play', {
                      page: spot.page,
                      hotspotId: spot.id,
                      mediaType: spot.mediaType,
                    });
                    flushEvents(publication.id, false);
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
          disabled={page >= (publication.pageCount || 1)}
          onClick={() => goToPage(page + (layoutMode === 'spread' ? 2 : 1))}
          className="inline-flex items-center gap-1 px-4 py-2 rounded-lg border border-slate-200 text-xs font-semibold disabled:opacity-40"
        >
          Next <ChevronRight className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}