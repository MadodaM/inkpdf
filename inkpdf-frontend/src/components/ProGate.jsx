import React, { useState, useEffect, useCallback } from 'react';
import { Lock, Zap } from 'lucide-react';

const API_BASE_URL = import.meta.env.VITE_API_URL || 'https://api.inkpdf.co';

async function parseJsonSafe(res) {
  const raw = await res.text();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { error: raw };
  }
}

export default function ProGate({ featureName, redemptionToken = '', children }) {
  const [isPro, setIsPro] = useState(false);
  const [loading, setLoading] = useState(true);
  const [portalLoading, setPortalLoading] = useState(false);

  const checkSubscriptionStatus = useCallback(async () => {
    try {
      const token =
        typeof window !== 'undefined' ? window.localStorage?.getItem('inkpdf_token') : '';
      if (!token) {
        setIsPro(false);
        return;
      }

      const res = await fetch(`${API_BASE_URL}/api/subscription`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await parseJsonSafe(res);

      const activePro =
        res.ok &&
        data.status === 'active' &&
        typeof data.plan_name === 'string' &&
        data.plan_name.toLowerCase().includes('pro');

      setIsPro(activePro);
    } catch (err) {
      console.error('Failed to verify subscription status:', err);
      setIsPro(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    checkSubscriptionStatus();
  }, [checkSubscriptionStatus]);

  const handleUpgrade = async () => {
    setPortalLoading(true);
    try {
      const token =
        typeof window !== 'undefined' ? window.localStorage?.getItem('inkpdf_token') : '';
      if (!token) {
        alert('Please log in first, then upgrade to InkPDF Pro via Billing.');
        return;
      }

      const res = await fetch(`${API_BASE_URL}/api/create-checkout-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await parseJsonSafe(res);

      if (res.ok && data.url) {
        window.location.href = data.url;
      } else {
        alert(data.error || 'Please subscribe to InkPDF Pro via your billing panel to unlock this feature.');
      }
    } catch (err) {
      console.error(err);
      alert('Could not initiate checkout flow.');
    } finally {
      setPortalLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="py-12 text-center text-sm text-slate-500">
        Checking subscription permissions...
      </div>
    );
  }

  if (isPro || Boolean(String(redemptionToken || '').trim())) {
    return children;
  }

  return (
    <div className="flex flex-col items-center justify-center w-full max-w-4xl mx-auto p-12 bg-[#fdfbf7] rounded-2xl text-slate-900 border border-slate-200 shadow-xl text-center space-y-6">
      <div className="p-4 bg-indigo-50 border border-indigo-200 rounded-2xl text-indigo-600 shadow-inner">
        <Lock className="w-10 h-10" />
      </div>

      <div className="space-y-2 max-w-md">
        <span className="text-xs px-2.5 py-0.5 bg-indigo-50 text-indigo-600 rounded-full border border-indigo-200 font-medium uppercase tracking-wider">
          Pro Feature
        </span>
        <h2 className="text-xl font-bold text-indigo-900">Unlock {featureName} with InkPDF Pro</h2>
        <p className="text-xs text-slate-600">
          This advanced workflow requires an active Pro subscription billed in South African Rand (ZAR). Enjoy unlimited batch operations, priority WASM performance, and advanced tooling.
        </p>
      </div>

      <button
        disabled={portalLoading}
        onClick={handleUpgrade}
        className="flex items-center gap-2 px-6 py-3 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-semibold rounded-xl transition shadow-lg shadow-indigo-600/25 text-sm"
      >
        <Zap className="w-4 h-4" />
        <span>{portalLoading ? 'Connecting to checkout...' : 'Upgrade to Pro (ZAR)'}</span>
      </button>
    </div>
  );
}