import React, { useState } from 'react';

const PRICE_CENTS = 1999; // R19.99 ZAR
const VAT_RATE = 0.15;

const TOOL_LABELS = {
  pdf_to_office: 'PDF to Word / Excel / PowerPoint',
  in_doc_edit: 'In-Document Text & Image Edit',
  burn_in_redact: 'Permanent Redaction Flatten',
  redact_watermark: 'Redaction Watermark',
  blind_cv_redact: 'Blind CV Redaction',
  watermark_pdf: 'PDF Watermark',
  url_to_pdf: 'Web Page URL to PDF',
  merge: 'Merge PDF Documents',
  split: 'Split & Extract PDF Pages',
  sign: 'Sign & Fill PDF',
};

function formatZarFromCents(cents) {
  return `R${(cents / 100).toFixed(2)}`;
}

export default function ItemisedDownloadModal({
  isOpen,
  onClose,
  operation,
  artifactId = null,
  fileName = 'document.pdf',
  apiBaseUrl = '',
  authToken,
  onUpgradeToPro,
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  if (!isOpen) return null;

  const isEnvelope = operation === 'envelope' || operation === 'envelope_send';
  const totalCents = PRICE_CENTS;
  const exclVatCents = Math.round(totalCents / (1 + VAT_RATE));
  const vatCents = totalCents - exclVatCents;

  async function handlePayDownload() {
    if (isEnvelope) {
      setError('Envelopes use plan quotas (Free: 1/mo, Pro: 50/mo) and are excluded from per-download billing.');
      return;
    }

    setLoading(true);
    setError('');

    try {
      const origin = window.location.origin;
      const res = await fetch(`${apiBaseUrl}/api/create-checkout-session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({
          mode: 'itemised_download',
          operation,
          artifactId,
          successUrl: `${origin}/?checkout=itemised_success&op=${encodeURIComponent(operation)}`,
          cancelUrl: `${origin}/?checkout=itemised_cancelled&op=${encodeURIComponent(operation)}`,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.redirectUrl) {
        throw new Error(data?.error || 'Could not start R19.99 Yoco checkout.');
      }

      window.location.assign(data.redirectUrl);
    } catch (err) {
      setError(err?.message || 'Checkout failed.');
      setLoading(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-6 text-slate-100 shadow-2xl">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-amber-400">
              Itemised Download Trial
            </p>
            <h3 className="mt-1 text-lg font-semibold">
              {TOOL_LABELS[operation] || 'PDF Tool Download'}
            </h3>
            <p className="mt-0.5 text-xs text-slate-400 truncate">{fileName}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded px-2 py-1 text-slate-400 hover:bg-slate-800 hover:text-white"
            aria-label="Close modal"
          >
            ✕
          </button>
        </div>

        <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950/70 p-4 text-sm space-y-2">
          <div className="flex justify-between text-slate-300">
            <span>Subtotal (excl. 15% VAT)</span>
            <span>{formatZarFromCents(exclVatCents)}</span>
          </div>
          <div className="flex justify-between text-slate-400">
            <span>VAT (15%)</span>
            <span>{formatZarFromCents(vatCents)}</span>
          </div>
          <div className="flex justify-between border-t border-slate-800 pt-2 font-semibold text-white">
            <span>Total due (one download)</span>
            <span>{formatZarFromCents(totalCents)} ZAR</span>
          </div>
        </div>

        <p className="mt-3 text-xs text-slate-400">
          Free daily ops have been removed. Payment unlocks one download for this job only and does not extend your Pro subscription.
        </p>

        {error && (
          <div className="mt-3 rounded-lg border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
            {error}
          </div>
        )}

        <div className="mt-5 flex flex-col gap-2">
          <button
            type="button"
            disabled={loading || isEnvelope}
            onClick={handlePayDownload}
            className="w-full rounded-lg bg-amber-500 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
          >
            {loading ? 'Redirecting to Yoco…' : 'Pay R19.99 & Unlock Download'}
          </button>

          {onUpgradeToPro && (
            <button
              type="button"
              onClick={onUpgradeToPro}
              className="w-full rounded-lg border border-slate-700 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
            >
              Switch to InkPDF Pro (R150/mo — Unlimited Tools + 50 Envelopes)
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
