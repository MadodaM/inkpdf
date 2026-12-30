const API_BASE_URL = (import.meta.env.VITE_API_URL || 'https://api.inkpdf.co').replace(/\/$/, '');

const ENVELOPE_OPERATIONS = new Set(['envelope', 'envelope_send']);

function resolveToken(explicitToken) {
  if (explicitToken) return String(explicitToken);
  if (typeof window === 'undefined') return '';
  for (const key of ['inkpdf_token', 'auth_token', 'token', 'access_token']) {
    const val = window.localStorage?.getItem(key);
    if (val) return val;
  }
  return '';
}

function createAuthError(message = 'Please sign in to track and run PDF operations.') {
  const err = new Error(message);
  err.name = 'AuthRequiredError';
  err.status = 401;
  err.isAuthRequired = true;
  return err;
}

function createItemisedPaymentError(data = {}, operation, artifactId) {
  const err = new Error(
    data.error || 'Itemised payment of R19.99 is required to download this PDF operation.'
  );
  err.name = 'ItemisedPaymentRequiredError';
  err.status = 402;
  err.code = 'ITEMISED_PAYMENT_REQUIRED';
  err.operation = data.operation || operation;
  err.artifactId = data.artifactId ?? artifactId ?? null;
  err.amountCents = data.amountCents ?? 1999;
  err.currency = data.currency || 'ZAR';
  return err;
}

/**
 * Verify and log non-envelope PDF operations against backend entitlements.
 * Envelopes are excluded from R19.99 per-download billing and use plan quotas.
 *
 * @param {string} operation - e.g. 'merge', 'split', 'sign', 'pdf_to_office', 'in_doc_edit', 'burn_in_redact', 'url_to_pdf'
 * @param {{ artifactId?: string | null, redemptionToken?: string | null, token?: string }} [options]
 * @returns {Promise<object>} Entitlement / usage payload if allowed.
 */
export async function trackPdfOperation(operation = 'pdf_operation', options = {}) {
  const { artifactId = null, redemptionToken = null, token: explicitToken } = options || {};
  const token = resolveToken(explicitToken);

  if (!token) {
    throw createAuthError('Please sign in to run and track PDF operations.');
  }

  const payload = {
    operation,
    artifactId,
    billingMode: ENVELOPE_OPERATIONS.has(operation) ? 'subscription_quota' : 'itemised_download',
    ...(redemptionToken ? { redemptionToken } : {}),
  };

  const res = await fetch(`${API_BASE_URL}/api/usage/log`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));

  if (res.status === 401 || data?.code === 'AUTH_REQUIRED' || data?.code === 'INVALID_TOKEN') {
    throw createAuthError(data.error || 'Your session has expired. Please sign in again.');
  }

  if (res.status === 402 || data?.code === 'ITEMISED_PAYMENT_REQUIRED') {
    throw createItemisedPaymentError(data, operation, artifactId);
  }

  if (!res.ok) {
    const err = new Error(data.error || 'Could not log usage action.');
    err.status = res.status;
    err.code = data?.code;
    throw err;
  }

  return data;
}