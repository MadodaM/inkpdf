import React, { useState, useEffect, useCallback } from 'react';
import { CreditCard, ExternalLink, Zap, Receipt, XCircle, Download } from 'lucide-react';

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  'https://api.inkpdf.co';

const PENDING_JOB_STORAGE_KEY = 'inkpdf_pending_job_id';

function formatZar(cents = 15000) {
  return `R${(Number(cents || 0) / 100).toFixed(2)}`;
}

function splitVatInclusiveZar(cents = 15000) {
  const total = Number(cents || 0) / 100;
  const exVat = total / 1.15;
  const vat = total - exVat;
  return {
    total: `R${total.toFixed(2)}`,
    exVat: `R${exVat.toFixed(2)}`,
    vat: `R${vat.toFixed(2)}`,
  };
}

export default function BillingPortal({
  onRequireAuth,
  onSubscriptionUpdated,
  onPaymentReturn,
  onOpenDownloads,
  vatNumber = '',
}) {
  const [subscription, setSubscription] = useState(null);
  const [invoices, setInvoices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [cancelLoading, setCancelLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showDownloadsCta, setShowDownloadsCta] = useState(false);

  const fetchBilling = useCallback(async () => {
    try {
      const token = localStorage.getItem('inkpdf_token');
      if (!token) {
        setSubscription({
          plan_name: 'InkPDF Free Plan',
          status: 'active',
          current_period_end: null,
          cancel_at_period_end: false,
          has_paid_access: false,
        });
        setInvoices([]);
        return;
      }

      const headers = { Authorization: `Bearer ${token}` };
      const [subRes, invRes] = await Promise.all([
        fetch(`${API_BASE_URL}/api/subscription`, { headers }),
        fetch(`${API_BASE_URL}/api/billing/invoices`, { headers }),
      ]);

      const subData = await subRes.json();
      if (!subRes.ok) throw new Error(subData.error || 'Failed to fetch subscription');
      setSubscription(subData);

      if (invRes.ok) {
        const invData = await invRes.json();
        setInvoices(Array.isArray(invData.invoices) ? invData.invoices : []);
      }
    } catch (err) {
      console.error(err);
      setError('Unable to load billing details right now. Please try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const paymentStatus = (params.get('payment') || params.get('checkout') || '').toLowerCase();
    const invoiceRef = params.get('ref') || params.get('invoiceReference') || '';
    const queryJobId = params.get('jobId') || '';
    const pendingJobId = sessionStorage.getItem(PENDING_JOB_STORAGE_KEY) || '';

    if (paymentStatus === 'success') {
      const syncRef = invoiceRef || queryJobId || pendingJobId;
      setNotice(
        syncRef
          ? `Payment completed (${syncRef}). Checking your InkPDF Pro subscription and Download Manager...`
          : 'Payment completed. Checking your InkPDF Pro subscription and Download Manager...'
      );
      setShowDownloadsCta(true);
      ['payment', 'checkout', 'ref', 'invoiceReference', 'jobId'].forEach((key) =>
        params.delete(key)
      );
      const nextQuery = params.toString();
      window.history.replaceState(
        {},
        '',
        `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}`
      );
      onPaymentReturn?.(syncRef);
      onSubscriptionUpdated?.();
    } else if (paymentStatus === 'cancelled' || paymentStatus === 'canceled') {
      sessionStorage.removeItem(PENDING_JOB_STORAGE_KEY);
      setError('Checkout was cancelled. No charge was made.');
      ['payment', 'checkout', 'ref', 'invoiceReference', 'jobId'].forEach((key) =>
        params.delete(key)
      );
      const nextQuery = params.toString();
      window.history.replaceState(
        {},
        '',
        `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}`
      );
    }

    fetchBilling();
  }, [fetchBilling, onPaymentReturn, onSubscriptionUpdated]);

  const handleUpgradeCheckout = async () => {
    setCheckoutLoading(true);
    setError('');
    setNotice('');

    try {
      const token = localStorage.getItem('inkpdf_token');
      if (!token) {
        setCheckoutLoading(false);
        if (typeof onRequireAuth === 'function') {
          onRequireAuth();
          return;
        }
        setError('Please sign in first to upgrade to InkPDF Pro.');
        return;
      }

      const existingPendingJobId = sessionStorage.getItem(PENDING_JOB_STORAGE_KEY) || '';
      const res = await fetch(`${API_BASE_URL}/api/create-checkout-session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          successUrl: `${window.location.origin}/?payment=success`,
          cancelUrl: `${window.location.origin}/?payment=cancelled`,
          ...(existingPendingJobId ? { jobId: existingPendingJobId } : {}),
        }),
      });
      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || 'Failed to initialize payment session.');
      }

      const correlationRef =
        data.jobId || data.pendingJobId || data.invoiceReference || existingPendingJobId;
      if (correlationRef) {
        sessionStorage.setItem(PENDING_JOB_STORAGE_KEY, String(correlationRef));
      }

      const redirectTarget = data.redirectUrl || data.url;
      if (redirectTarget) {
        window.location.href = redirectTarget;
      } else {
        throw new Error('No checkout URL was returned.');
      }
    } catch (err) {
      console.error(err);
      setError(err.message || 'Could not redirect to checkout.');
      setCheckoutLoading(false);
    }
  };

  const handleCancelSubscription = async () => {
    setCancelLoading(true);
    setError('');
    setNotice('');

    try {
      const token = localStorage.getItem('inkpdf_token');
      if (!token) {
        if (typeof onRequireAuth === 'function') {
          onRequireAuth();
          return;
        }
        setError('Please sign in first to manage your subscription.');
        return;
      }

      const res = await fetch(`${API_BASE_URL}/api/subscription/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to cancel subscription.');
      }

      setNotice(
        data.message ||
          'Subscription cancelled. Your InkPDF Pro access remains active until the end of your current billing period.'
      );
      await fetchBilling();
      onSubscriptionUpdated?.();
    } catch (err) {
      console.error(err);
      setError(err.message || 'Could not cancel subscription.');
    } finally {
      setCancelLoading(false);
    }
  };

  const isProPlan = Boolean(subscription?.plan_name?.toLowerCase().includes('pro'));
  const isProActive =
    isProPlan &&
    (subscription?.has_paid_access ?? subscription?.status?.toLowerCase() === 'active');
  const cancelAtPeriodEnd = Boolean(subscription?.cancel_at_period_end);

  return (
    <div className="flex flex-col items-center w-full max-w-4xl mx-auto p-6 bg-[#fdfbf7] rounded-2xl text-slate-900 border border-slate-200 shadow-xl">
      <div className="flex items-center justify-between w-full mb-6 pb-4 border-b border-slate-200 gap-4 flex-wrap">
        <div>
          <h2 className="text-xl font-bold text-indigo-600">Billing &amp; ZAR Subscriptions</h2>
          <p className="text-sm text-slate-600">
            Manage your South African Rand (ZAR) plan, VAT receipts, and supported local payment methods.
          </p>
        </div>
        {onOpenDownloads && (
          <button
            type="button"
            onClick={onOpenDownloads}
            className="inline-flex items-center gap-2 px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 rounded-lg text-xs font-semibold transition"
          >
            <Download className="w-4 h-4 text-indigo-600" />
            <span>Download Manager</span>
          </button>
        )}
      </div>

      {notice && (
        <div className="w-full mb-4 p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800 font-medium flex items-center justify-between gap-3 flex-wrap">
          <span>{notice}</span>
          {showDownloadsCta && onOpenDownloads && (
            <button
              type="button"
              onClick={onOpenDownloads}
              className="underline font-semibold text-emerald-950"
            >
              View in Download Manager
            </button>
          )}
        </div>
      )}

      {loading ? (
        <div className="py-12 text-sm text-slate-500">Loading subscription details...</div>
      ) : (
        <div className="w-full space-y-6">
          <div className="p-6 bg-white border border-slate-200 rounded-xl shadow-sm space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-4">
              <div className="flex items-center gap-3">
                <div className="p-3 bg-indigo-50 border border-indigo-200 rounded-xl text-indigo-600">
                  <Zap className="w-6 h-6" />
                </div>
                <div>
                  <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">Current Plan</div>
                  <h3 className="text-lg font-bold text-indigo-900">
                    {subscription?.plan_name || 'InkPDF Free Plan'}
                  </h3>
                </div>
              </div>
              <span className="text-xs px-3 py-1 bg-emerald-50 text-emerald-600 border border-emerald-200 rounded-full font-medium">
                Status: {subscription?.status || 'Active'}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-4 border-t border-slate-100 text-sm">
              <div>
                <span className="text-slate-500 block text-xs">Billing Currency</span>
                <strong className="text-slate-800">ZAR (South African Rand)</strong>
              </div>
              <div>
                <span className="text-slate-500 block text-xs">
                  {cancelAtPeriodEnd ? 'Paid Access Until' : 'Renewal / Expiry Date'}
                </span>
                <strong className="text-slate-800">
                  {subscription?.current_period_end
                    ? new Date(subscription.current_period_end).toLocaleDateString('en-ZA')
                    : 'N/A'}
                </strong>
              </div>
              <div>
                <span className="text-slate-500 block text-xs">Monthly Rate</span>
                <strong className="text-slate-800">R150.00 / month</strong>
              </div>
            </div>
          </div>

          <div className="p-6 bg-white border border-slate-200 rounded-xl shadow-sm space-y-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <CreditCard className="w-5 h-5 text-indigo-600" />
              <span>Secure Checkout &amp; Subscription Controls</span>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              Upgrade to InkPDF Pro for R150/month using supported South African ZAR payment methods (cards, instant bank/PayShap rails, and local options). Cancelling stops future renewals while preserving paid access until the end of your current billing period.
            </p>

            {error && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-800 font-medium">
                {error}
              </div>
            )}

            <div className="flex flex-wrap justify-end gap-3 pt-2">
              {isProActive && !cancelAtPeriodEnd && (
                <button
                  disabled={cancelLoading || checkoutLoading}
                  onClick={handleCancelSubscription}
                  className="flex items-center gap-2 px-4 py-2.5 bg-white hover:bg-slate-50 disabled:opacity-40 text-slate-700 border border-slate-300 font-semibold rounded-lg transition text-sm"
                >
                  <XCircle className="w-4 h-4 text-rose-600" />
                  <span>{cancelLoading ? 'Cancelling...' : 'Cancel Subscription'}</span>
                </button>
              )}

              <button
                disabled={checkoutLoading || cancelLoading}
                onClick={handleUpgradeCheckout}
                className="flex items-center gap-2 px-6 py-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-semibold rounded-lg transition shadow-md shadow-indigo-600/20 text-sm"
              >
                <ExternalLink className="w-4 h-4" />
                <span>
                  {checkoutLoading
                    ? 'Redirecting to checkout...'
                    : cancelAtPeriodEnd
                      ? 'Renew Pro (R150/mo)'
                      : isProActive
                        ? 'Manage / Renew Pro (R150/mo)'
                        : 'Upgrade to Pro (R150/mo)'}
                </span>
              </button>
            </div>
          </div>

          <div className="p-6 bg-white border border-slate-200 rounded-xl shadow-sm space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
                <Receipt className="w-5 h-5 text-indigo-600" />
                <span>Receipts &amp; VAT Invoice Details</span>
              </div>
              {vatNumber && (
                <span className="text-xs text-slate-500 font-medium">
                  Supplier VAT Reg: {vatNumber}
                </span>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500">
                    <th className="py-2 pr-3 font-semibold">Reference</th>
                    <th className="py-2 pr-3 font-semibold">Transaction ID</th>
                    <th className="py-2 pr-3 font-semibold">Excl. VAT</th>
                    <th className="py-2 pr-3 font-semibold">VAT (15%)</th>
                    <th className="py-2 pr-3 font-semibold">Total</th>
                    <th className="py-2 font-semibold">Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {invoices.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-4 text-slate-500">
                        No payment receipts recorded yet.
                      </td>
                    </tr>
                  ) : (
                    invoices.map((inv) => {
                      const vatSplit = splitVatInclusiveZar(inv.amount_cents);
                      return (
                        <tr key={inv.id || inv.transaction_id}>
                          <td className="py-2.5 pr-3 font-medium text-slate-800">
                            {inv.invoice_reference}
                          </td>
                          <td className="py-2.5 pr-3 font-mono text-slate-600">
                            {inv.transaction_id}
                          </td>
                          <td className="py-2.5 pr-3 text-slate-700">{vatSplit.exVat}</td>
                          <td className="py-2.5 pr-3 text-slate-700">{vatSplit.vat}</td>
                          <td className="py-2.5 pr-3 font-semibold text-slate-900">
                            {vatSplit.total || formatZar(inv.amount_cents)}
                          </td>
                          <td className="py-2.5 text-slate-600">
                            {inv.issued_at
                              ? new Date(inv.issued_at).toLocaleDateString('en-ZA')
                              : 'N/A'}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}