import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Download,
  BookOpen,
  RefreshCw,
  ExternalLink,
  Link2,
} from 'lucide-react';
import { useDownloadManagerSync } from '../hooks/useDownloadManagerSync';

const API_BASE =
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  'https://api.inkpdf.co';

const APP_BASE =
  (typeof window !== 'undefined' && window.location.origin) ||
  import.meta.env.VITE_APP_URL ||
  'https://inkpdf.co';

const FLIPBOOK_HANDOFF_KEY = 'inkpdf_flipbook_handoff';

function formatSast(isoString) {
  if (!isoString) return '—';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-ZA', {
    timeZone: 'Africa/Johannesburg',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

function formatZar(amountCents, currency = 'ZAR') {
  const value = Number(amountCents || 0) / 100;
  return new Intl.NumberFormat('en-ZA', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
  }).format(value);
}

function inferOperationFromPlan(planName = '') {
  const match = planName.match(/\(([^)]+)\)/);
  return match?.[1]?.trim().toLowerCase() || 'merge';
}

function readFlipbookHandoff() {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage?.getItem(FLIPBOOK_HANDOFF_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function extractFlipbookSlug(item) {
  const explicitSlug =
    item?.flipbookSlug ||
    item?.slug ||
    item?.metadata?.slug ||
    item?.delivered?.flipbookSlug ||
    '';
  if (explicitSlug) {
    return String(explicitSlug).replace(/^\/?flipbook\//i, '').trim();
  }

  const candidateUrl =
    item?.flipbookUrl ||
    item?.readerUrl ||
    item?.delivered?.flipbookUrl ||
    item?.url ||
    '';
  const match = String(candidateUrl).match(/\/flipbook\/([a-z0-9-]+)/i);
  return match?.[1] || '';
}

function isFlipbookItem(item) {
  const op = String(item?.requested?.operation || item?.operation || '').toLowerCase();
  const kind = String(item?.kind || item?.metadata?.kind || '').toLowerCase();
  return op === 'flipbook' || kind === 'flipbook_publication' || Boolean(extractFlipbookSlug(item));
}

function resolveFlipbookReaderUrl(item, handoff = null) {
  const direct =
    item?.flipbookUrl ||
    item?.readerUrl ||
    item?.delivered?.flipbookUrl ||
    '';
  if (direct) return direct;

  const slug = extractFlipbookSlug(item);
  if (slug) {
    return `${APP_BASE.replace(/\/+$/, '')}/flipbook/${encodeURIComponent(slug)}`;
  }

  if (handoff?.readerUrl && isFlipbookItem(item)) {
    return handoff.readerUrl;
  }
  return '';
}

function resolveFlipbookSlugWithHandoff(item, handoff = null) {
  const slug = extractFlipbookSlug(item);
  if (slug) return slug;
  if (handoff?.slug && isFlipbookItem(item)) return handoff.slug;
  return '';
}

function resolveDirectDownloadUrl(item) {
  return (
    item?.delivered?.downloadUrl ||
    item?.downloadUrl ||
    item?.artifactUrl ||
    ''
  );
}

export default function DownloadsManagerPage({
  token,
  history: controlledHistory,
  banner: controlledBanner,
  busyJobId: controlledBusyJobId,
  onRefresh,
  onRetrigger,
  onRequireAuth,
  onSaveArtifact,
  onJobLinked,
  onOpenFlipbookReader,
}) {
  const [linkingRef, setLinkingRef] = useState('');
  const [linkError, setLinkError] = useState('');

  const isControlled = Boolean(controlledHistory);

  const fallbackSync = useDownloadManagerSync({
    apiBase: API_BASE,
    token: isControlled ? '' : token,
  });

  const history = isControlled ? controlledHistory : fallbackSync.history;
  const banner = controlledBanner ?? fallbackSync.banner;
  const busyJobId = controlledBusyJobId ?? fallbackSync.busyJobId;
  const refreshHistory = onRefresh ?? fallbackSync.fetchHistory;
  const retriggerDownload = onRetrigger ?? fallbackSync.retriggerDownload;

  const items = history?.items ?? [];
  const unlinkedInvoices = history?.unlinkedInvoices ?? [];
  const handoff = useMemo(() => readFlipbookHandoff(), []);

  const totals = useMemo(() => {
    const completed = items.filter((item) => item.progress?.status === 'completed').length;
    const totalReleases = items.reduce(
      (sum, item) => sum + Number(item.progress?.releaseCount || 0),
      0
    );
    return { completed, totalReleases };
  }, [items]);

  const latestCompletedItem = useMemo(
    () => items.find((item) => item.progress?.status === 'completed') || items[0] || null,
    [items]
  );

  async function handleLinkInvoice(invoice) {
    if (!invoice?.invoice_reference) return;
    if (!token) {
      onRequireAuth?.();
      return;
    }

    setLinkError('');
    setLinkingRef(invoice.invoice_reference);

    try {
      const operation = inferOperationFromPlan(invoice.plan_name);
      const res = await fetch(`${API_BASE}/api/downloads/jobs`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          operation,
          invoiceReference: invoice.invoice_reference,
          pageCount: 1,
          outputBytes: 0,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Could not start a download job for this invoice.');
      }

      await refreshHistory();
      onJobLinked?.(data.job ?? data);
    } catch (err) {
      setLinkError(err.message || 'Failed to bind invoice to a download job.');
    } finally {
      setLinkingRef('');
    }
  }

  function handleDownloadClick(e, item) {
    const directUrl = resolveDirectDownloadUrl(item);
    if (typeof retriggerDownload === 'function') {
      if (directUrl) e.preventDefault();
      retriggerDownload(item, onSaveArtifact);
    }
  }

  function handleOpenReaderClick(e, item, readerUrl) {
    const slug = resolveFlipbookSlugWithHandoff(item, handoff);
    if (onOpenFlipbookReader && slug) {
      e.preventDefault();
      onOpenFlipbookReader(slug, readerUrl);
    }
  }

  const bannerStyles = {
    info: 'border-sky-300 bg-sky-50 text-sky-900',
    success: 'border-emerald-300 bg-emerald-50 text-emerald-900',
    warn: 'border-amber-300 bg-amber-50 text-amber-900',
    error: 'border-rose-300 bg-rose-50 text-rose-900',
  };

  if (!token && !isControlled) {
    return (
      <section className="mx-auto max-w-5xl space-y-4 p-6">
        <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm space-y-3">
          <h1 className="text-xl font-semibold text-slate-900">Download Manager</h1>
          <p className="text-sm text-slate-600">
            Sign in to view your download jobs, flipbook reader links, SHA-256 audit trail, and unlinked Yoco receipts.
          </p>
          {onRequireAuth && (
            <button
              type="button"
              onClick={onRequireAuth}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
            >
              Sign In
            </button>
          )}
        </div>
      </section>
    );
  }

  const latestIsFlipbook = latestCompletedItem ? isFlipbookItem(latestCompletedItem) : false;
  const latestReaderUrl = latestCompletedItem
    ? resolveFlipbookReaderUrl(latestCompletedItem, handoff)
    : '';
  const latestSlug = latestCompletedItem
    ? resolveFlipbookSlugWithHandoff(latestCompletedItem, handoff)
    : '';
  const latestDownloadUrl =
    latestCompletedItem && !latestIsFlipbook ? resolveDirectDownloadUrl(latestCompletedItem) : '';

  return (
    <section className="mx-auto max-w-5xl space-y-6 p-6">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b pb-4">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">Process Complete &amp; Downloads</h1>
          <p className="text-sm text-slate-600">
            Requested vs. delivered audit trail, SHA-256 verification, flipbook reader links, and Yoco receipt correlation (SAST).
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div className="rounded-lg border px-3 py-1.5 text-xs text-slate-700">
            Completed: <strong>{totals.completed}</strong> · Releases: <strong>{totals.totalReleases}</strong>
          </div>
          <button
            type="button"
            onClick={() => refreshHistory()}
            className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-medium hover:bg-slate-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>
      </header>

      {latestCompletedItem && (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50/80 p-5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="inline-flex items-center gap-2 text-sm font-semibold text-emerald-950">
                <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                <span>
                  Process Complete —{' '}
                  {latestIsFlipbook
                    ? `${latestSlug || 'Flipbook'} (Web Publication)`
                    : latestCompletedItem.delivered?.fileName ||
                      latestCompletedItem.fileName ||
                      `${latestCompletedItem.requested?.operation || 'Document'} ready`}
                </span>
              </div>
              <p className="text-xs text-emerald-800">
                Job <span className="font-mono">{latestCompletedItem.jobId.slice(0, 8)}…</span> · Completed{' '}
                {formatSast(latestCompletedItem.progress?.completedAt)}
                {latestCompletedItem.transaction?.invoice_reference
                  ? ` · Invoice ${latestCompletedItem.transaction.invoice_reference}`
                  : ''}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              {latestIsFlipbook && latestReaderUrl ? (
                <a
                  href={latestReaderUrl}
                  onClick={(e) => handleOpenReaderClick(e, latestCompletedItem, latestReaderUrl)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
                >
                  <BookOpen className="h-4 w-4" />
                  Open Flipbook Reader
                  {latestSlug ? ` (/${latestSlug})` : ''}
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              ) : (
                <a
                  href={latestDownloadUrl || '#download'}
                  download={latestCompletedItem.delivered?.fileName || 'document.pdf'}
                  onClick={(e) => handleDownloadClick(e, latestCompletedItem)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
                >
                  <Download className="h-4 w-4" />
                  Download Document
                </a>
              )}
            </div>
          </div>
        </div>
      )}

      {banner && (
        <div
          role="status"
          className={`rounded-lg border px-4 py-3 text-sm ${bannerStyles[banner.type] || bannerStyles.info}`}
        >
          {banner.text}
        </div>
      )}

      {linkError && (
        <div role="alert" className="rounded-lg border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-900">
          {linkError}
        </div>
      )}

      <div className="space-y-3">
        <h2 className="text-lg font-medium text-slate-900">Completed Jobs &amp; Deliverables</h2>

        {items.length === 0 ? (
          <div className="rounded-xl border border-dashed p-6 text-sm text-slate-600">
            No download jobs recorded yet. Run a tool export or claim a paid receipt below.
          </div>
        ) : (
          <div className="space-y-3">
            {items.map((item) => {
              const status = item.progress?.status || 'prepared';
              const isBusy = busyJobId === item.jobId;
              const hash = item.delivered?.artifactHashSha256;
              const operation = item.requested?.operation || 'pdf';
              const isFlipbook = isFlipbookItem(item);
              const readerUrl = resolveFlipbookReaderUrl(item, handoff);
              const readerSlug = resolveFlipbookSlugWithHandoff(item, handoff);
              const fileName = isFlipbook
                ? `${readerSlug || 'flipbook'} (Web Flipbook)`
                : item.delivered?.fileName || item.fileName || `${operation}.pdf`;
              const downloadUrl = isFlipbook ? '' : resolveDirectDownloadUrl(item);

              return (
                <article key={item.jobId} className="rounded-xl border bg-white p-4 shadow-sm">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-semibold text-slate-900">
                          {item.jobId.slice(0, 8)}…
                        </span>
                        <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium capitalize text-slate-700">
                          {operation}
                        </span>
                        <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-medium text-emerald-900">
                          {status}
                        </span>
                        <span className="text-xs font-medium text-slate-700">{fileName}</span>
                      </div>

                      <p className="text-xs text-slate-600">
                        Requested: {formatSast(item.requested?.createdAt)} · Completed:{' '}
                        {formatSast(item.progress?.completedAt)} · Releases:{' '}
                        {item.progress?.releaseCount ?? 0}
                      </p>

                      <p className="text-xs text-slate-600">
                        Pages: {item.requested?.pageCount ?? '—'} · Size:{' '}
                        {item.delivered?.outputBytes ? `${item.delivered.outputBytes} bytes` : '—'} · Audit:{' '}
                        {item.progress?.auditLogged ? `#${item.progress.usageLogId}` : 'pending'}
                      </p>

                      {readerUrl && (
                        <p className="text-xs text-indigo-700 flex items-center gap-1">
                          <Link2 className="h-3.5 w-3.5 shrink-0" />
                          <a
                            href={readerUrl}
                            onClick={(e) => handleOpenReaderClick(e, item, readerUrl)}
                            className="font-mono underline hover:text-indigo-900"
                          >
                            {readerUrl}
                          </a>
                        </p>
                      )}

                      {hash && (
                        <p className="break-all font-mono text-[11px] text-slate-500">
                          SHA-256: {hash}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-col items-end gap-2">
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        {isFlipbook ? (
                          readerUrl ? (
                            <a
                              href={readerUrl}
                              onClick={(e) => handleOpenReaderClick(e, item, readerUrl)}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700"
                            >
                              <BookOpen className="h-4 w-4" />
                              Open Flipbook Reader{readerSlug ? ` · ${readerSlug}` : ''}
                            </a>
                          ) : (
                            <span className="text-xs font-medium text-amber-800">
                              Flipbook link pending…
                            </span>
                          )
                        ) : (
                          <a
                            href={downloadUrl || '#download'}
                            download={fileName}
                            aria-disabled={isBusy}
                            onClick={(e) => {
                              if (isBusy) {
                                e.preventDefault();
                                return;
                              }
                              handleDownloadClick(e, item);
                            }}
                            className={`inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700 ${
                              isBusy ? 'pointer-events-none opacity-50' : ''
                            }`}
                          >
                            <Download className="h-4 w-4" />
                            {isBusy
                              ? 'Releasing…'
                              : status === 'completed'
                                ? 'Download Document'
                                : 'Download Copy'}
                          </a>
                        )}
                      </div>

                      {item.transaction?.invoice_reference && (
                        <span className="text-xs text-slate-600">
                          Invoice: <strong>{item.transaction.invoice_reference}</strong>
                        </span>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      <div className="space-y-3">
        <h2 className="text-lg font-medium text-slate-900">Receipts Without a Linked Download Job</h2>

        {unlinkedInvoices.length === 0 ? (
          <div className="rounded-xl border border-dashed p-4 text-sm text-slate-600">
            All paid Yoco receipts are linked to download jobs.
          </div>
        ) : (
          <div className="divide-y rounded-xl border bg-white">
            {unlinkedInvoices.map((inv) => {
              const isLinking = linkingRef === inv.invoice_reference;
              return (
                <div
                  key={inv.invoice_reference}
                  className="flex flex-wrap items-center justify-between gap-4 p-4"
                >
                  <div>
                    <p className="font-mono text-sm font-semibold text-slate-900">
                      {inv.invoice_reference}
                    </p>
                    <p className="text-xs text-slate-600">
                      {inv.plan_name} · {formatZar(inv.amount_cents, inv.currency)} · {inv.status} · Issued{' '}
                      {formatSast(inv.issued_at)}
                    </p>
                  </div>

                  <button
                    type="button"
                    disabled={isLinking}
                    onClick={() => handleLinkInvoice(inv)}
                    className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium hover:bg-slate-50 disabled:opacity-50"
                  >
                    {isLinking ? 'Starting Job…' : 'Link & Start Job'}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}