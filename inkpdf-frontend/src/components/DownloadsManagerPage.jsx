import { useEffect, useState } from 'react';

function formatZar(amountCents, currency = 'ZAR') {
  if (typeof amountCents !== 'number') return 'Included / Pending';
  return `${currency} ${(amountCents / 100).toFixed(2)}`;
}

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const STAGE_LABEL = {
  prepared: 'Preview Ready',
  grant_issued: 'Release Grant Issued (90s)',
  delivered: 'Delivered & Verified',
};

export function DownloadsManagerPage({ apiBase = 'https://api.inkpdf.co', token }) {
  const [data, setData] = useState({ items: [], unlinkedInvoices: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retryingJobId, setRetryingJobId] = useState('');

  async function loadHistory() {
    setLoading(true);
    setError('');
    try {
      const res = await fetch(`${apiBase}/api/downloads/history?limit=25`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `Failed (${res.status})`);
      setData(json);
    } catch (err) {
      setError(err.message || 'Unable to load download history.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (token) loadHistory();
  }, [token]);

  async function retryComplete(jobId) {
    setRetryingJobId(jobId);
    try {
      const res = await fetch(`${apiBase}/api/downloads/complete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jobId }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || `Complete failed (${res.status})`);
      }
      await loadHistory();
    } catch (err) {
      setError(err.message);
    } finally {
      setRetryingJobId('');
    }
  }

  if (loading) return <div className="p-6 text-sm opacity-75">Loading Download Manager…</div>;

  return (
    <section className="space-y-6 p-6">
      <header className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">Download Manager &amp; Delivery Audit</h1>
          <p className="text-sm opacity-75">
            Verify each requested PDF operation, release progress, SHA-256 delivery proof, and Yoco receipt.
          </p>
        </div>
        <button
          type="button"
          onClick={loadHistory}
          className="rounded border px-3 py-1.5 text-sm font-medium"
        >
          Refresh
        </button>
      </header>

      {error && (
        <div className="rounded border border-red-400/50 bg-red-500/10 p-3 text-sm text-red-200">
          {error}
        </div>
      )}

      <div className="space-y-4">
        {data.items.map((item) => {
          const pct =
            item.progress.stage === 'delivered'
              ? 100
              : item.progress.stage === 'grant_issued'
              ? 65
              : 25;

          return (
            <article key={item.jobId} className="rounded-lg border p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-mono text-xs opacity-70">{item.jobId}</span>
                  <h2 className="text-base font-semibold capitalize">
                    {item.requested.operation.replace(/_/g, ' ')}
                  </h2>
                </div>
                <span className="rounded-full border px-2.5 py-0.5 text-xs font-medium">
                  {STAGE_LABEL[item.progress.stage] || item.progress.status}
                </span>
              </div>

              <div className="h-2 w-full overflow-hidden rounded bg-slate-800">
                <div className="h-full bg-indigo-500 transition-all" style={{ width: `${pct}%` }} />
              </div>

              <div className="grid gap-4 md:grid-cols-3 text-sm">
                <div className="rounded border p-3 space-y-1">
                  <div className="text-xs font-semibold uppercase opacity-65">Requested</div>
                  <div>Mode: <span className="font-mono">{item.requested.billingMode}</span></div>
                  <div>Artifact: <span className="font-mono">{item.requested.artifactId || '—'}</span></div>
                  <div>Pages: {item.requested.pageCount ?? '—'}</div>
                  <div>Created: {new Date(item.requested.createdAt).toLocaleString('en-ZA')}</div>
                </div>

                <div className="rounded border p-3 space-y-1">
                  <div className="text-xs font-semibold uppercase opacity-65">Delivered</div>
                  <div>Size: {formatBytes(item.delivered.outputBytes)}</div>
                  <div>Releases: {item.progress.releaseCount}</div>
                  <div>Audit Log: {item.progress.auditLogged ? `#${item.progress.usageLogId}` : 'Pending'}</div>
                  <div className="truncate font-mono text-xs" title={item.delivered.artifactHashSha256 || ''}>
                    SHA-256: {item.delivered.artifactHashSha256 || 'Not recorded'}
                  </div>
                </div>

                <div className="rounded border p-3 space-y-1">
                  <div className="text-xs font-semibold uppercase opacity-65">Transaction</div>
                  {item.transaction ? (
                    <>
                      <div className="font-mono">{item.transaction.invoiceReference}</div>
                      <div className="font-mono text-xs opacity-80">{item.transaction.transactionId}</div>
                      <div>
                        {formatZar(item.transaction.amountCents, item.transaction.currency)} ({item.transaction.status})
                      </div>
                    </>
                  ) : (
                    <div className="opacity-70">No correlated invoice within 30m window</div>
                  )}
                </div>
              </div>

              {item.progress.status === 'released' && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={retryingJobId === item.jobId}
                    onClick={() => retryComplete(item.jobId)}
                    className="rounded bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                  >
                    {retryingJobId === item.jobId ? 'Confirming…' : 'Confirm Delivery (Complete Job)'}
                  </button>
                </div>
              )}
            </article>
          );
        })}
      </div>

      {data.unlinkedInvoices.length > 0 && (
        <div className="rounded-lg border p-4 space-y-2">
          <h3 className="text-sm font-semibold">Receipts Without a Linked Download Job</h3>
          <ul className="space-y-1 text-sm">
            {data.unlinkedInvoices.map((inv) => (
              <li key={inv.transaction_id} className="flex flex-wrap justify-between gap-2 font-mono text-xs">
                <span>{inv.invoice_reference} · {inv.plan_name}</span>
                <span>{formatZar(Number(inv.amount_cents), inv.currency)} · {inv.status}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}