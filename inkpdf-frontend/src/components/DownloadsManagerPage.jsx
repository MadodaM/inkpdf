import React, { useMemo, useState } from 'react';
import { useDownloadManagerSync } from '../hooks/useDownloadManagerSync';

const API_BASE =
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  'https://api.inkpdf.co';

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

  const totals = useMemo(() => {
    const completed = items.filter((item) => item.progress?.status === 'completed').length;
    const totalReleases = items.reduce(
      (sum, item) => sum + Number(item.progress?.releaseCount || 0),
      0
    );
    return { completed, totalReleases };
  }, [items]);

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
            Sign in to view your download jobs, SHA-256 audit trail, and unlinked Yoco receipts.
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

  return (
    <section className="mx-auto max-w-5xl space-y-6 p-6">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b pb-4">
        <div>
          <h1 className="text-2xl font-semibold">Download Manager</h1>
          <p className="text-sm text-slate-600">
            Requested vs. delivered audit trail, SHA-256 verification, and Yoco receipt correlation (SAST).
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div className="rounded-lg border px-3 py-1.5 text-xs text-slate-700">
            Completed: <strong>{totals.completed}</strong> · Releases: <strong>{totals.totalReleases}</strong>
          </div>
          <button
            type="button"
            onClick={() => refreshHistory()}
            className="rounded-lg border px-3 py-1.5 text-sm font-medium hover:bg-slate-50"
          >
            Refresh
          </button>
        </div>
      </header>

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
        <h2 className="text-lg font-medium">Download Jobs</h2>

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

              return (
                <article key={item.jobId} className="rounded-xl border p-4 shadow-sm">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm font-semibold">
                          {item.jobId.slice(0, 8)}…
                        </span>
                        <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium capitalize">
                          {item.requested?.operation || 'pdf'}
                        </span>
                        <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-medium text-emerald-900">
                          {status}
                        </span>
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

                      {hash && (
                        <p className="break-all font-mono text-[11px] text-slate-500">
                          SHA-256: {hash}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-col items-end gap-2">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => retriggerDownload(item, onSaveArtifact)}
                        className="rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                      >
                        {isBusy
                          ? 'Releasing…'
                          : status === 'completed'
                            ? 'Re-trigger Download'
                            : 'Download Copy'}
                      </button>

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
        <h2 className="text-lg font-medium">Receipts Without a Linked Download Job</h2>

        {unlinkedInvoices.length === 0 ? (
          <div className="rounded-xl border border-dashed p-4 text-sm text-slate-600">
            All paid Yoco receipts are linked to download jobs.
          </div>
        ) : (
          <div className="divide-y rounded-xl border">
            {unlinkedInvoices.map((inv) => {
              const isLinking = linkingRef === inv.invoice_reference;
              return (
                <div
                  key={inv.invoice_reference}
                  className="flex flex-wrap items-center justify-between gap-4 p-4"
                >
                  <div>
                    <p className="font-mono text-sm font-semibold">{inv.invoice_reference}</p>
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