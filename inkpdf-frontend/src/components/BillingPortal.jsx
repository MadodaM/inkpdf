import React, { useState, useEffect, useCallback } from 'react';
import { CreditCard, ExternalLink, Zap } from 'lucide-react';

const API_BASE_URL = import.meta.env.VITE_API_URL || 'https://inkpdf-api.madoda.workers.dev';

export default function BillingPortal({ onRequireAuth, onSubscriptionUpdated }) {
  const [subscription, setSubscription] = useState(null);
  const [loading, setLoading] = useState(true);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const fetchSubscription = useCallback(async () => {
    try {
      const token = localStorage.getItem('inkpdf_token');
      if (!token) {
        setSubscription({ plan_name: 'InkPDF Free Plan', status: 'active', current_period_end: null });
        return;
      }

      const res = await fetch(`${API_BASE_URL}/api/subscription`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to fetch subscription');
      setSubscription(data);
    } catch (err) {
      console.error(err);
      setError('Unable to load subscription details right now. Please try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const paymentStatus = params.get('payment');

    if (paymentStatus === 'success') {
      setNotice('Payment completed via Moment! Checking your InkPDF Pro subscription status...');
      window.history.replaceState({}, '', window.location.pathname);
      onSubscriptionUpdated?.();
    } else if (paymentStatus === 'cancelled') {
      setError('Moment checkout was cancelled. No charge was made.');
      window.history.replaceState({}, '', window.location.pathname);
    }

    fetchSubscription();
  }, [fetchSubscription, onSubscriptionUpdated]);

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

      const res = await fetch(`${API_BASE_URL}/api/create-checkout-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || 'Failed to initialize Moment payment session.');
      }

      if (data.url) {
        window.location.href = data.url;
      } else {
        throw new Error('No checkout URL returned from Moment.');
      }
    } catch (err) {
      console.error(err);
      setError(err.message || 'Could not redirect to Moment checkout.');
      setCheckoutLoading(false);
    }
  };

  const isProActive =
    subscription?.status?.toLowerCase() === 'active' &&
    subscription?.plan_name?.toLowerCase().includes('pro');

  return (
    <div className="flex flex-col items-center w-full max-w-4xl mx-auto p-6 bg-[#fdfbf7] rounded-2xl text-slate-900 border border-slate-200 shadow-xl">
      <div className="flex items-center justify-between w-full mb-6 pb-4 border-b border-slate-200">
        <div>
          <h2 className="text-xl font-bold text-indigo-600">Billing & ZAR Subscriptions</h2>
          <p className="text-sm text-slate-600">
            Manage your South African Rand (ZAR) plan and local payment methods via Moment.
          </p>
        </div>
      </div>

      {notice && (
        <div className="w-full mb-4 p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs text-emerald-800 font-medium">
          {notice}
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

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-4 border-t border-slate-100 text-sm">
              <div>
                <span className="text-slate-500 block text-xs">Gateway Processor</span>
                <strong className="text-slate-800">Moment (Secure ZAR)</strong>
              </div>
              <div>
                <span className="text-slate-500 block text-xs">Renewal / Expiry Date</span>
                <strong className="text-slate-800">
                  {subscription?.current_period_end
                    ? new Date(subscription.current_period_end).toLocaleDateString()
                    : 'N/A'}
                </strong>
              </div>
            </div>
          </div>

          <div className="p-6 bg-white border border-slate-200 rounded-xl shadow-sm space-y-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <CreditCard className="w-5 h-5 text-indigo-600" />
              <span>Moment Secure Checkout</span>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              Upgrade to InkPDF Pro for R150/month using Moment&apos;s supported South African ZAR payment methods (cards, bank/PayShap rails, and local options).
            </p>

            {error && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-800 font-medium">
                {error}
              </div>
            )}

            <div className="flex justify-end pt-2">
              <button
                disabled={checkoutLoading}
                onClick={handleUpgradeCheckout}
                className="flex items-center gap-2 px-6 py-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-semibold rounded-lg transition shadow-md shadow-indigo-600/20 text-sm"
              >
                <ExternalLink className="w-4 h-4" />
                <span>
                  {checkoutLoading
                    ? 'Redirecting to Moment...'
                    : isProActive
                      ? 'Manage / Renew Pro (R150/mo)'
                      : 'Upgrade to Pro (R150/mo)'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}