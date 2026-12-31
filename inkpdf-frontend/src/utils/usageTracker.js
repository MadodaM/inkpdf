const DEFAULT_API_BASE_URL = (
  import.meta.env?.VITE_API_URL || 'https://api.inkpdf.co'
).replace(/\/+$/, '');

const DEFAULT_TIMEOUT_MS = 15000;
const ENVELOPE_OPERATIONS = new Set(['envelope', 'envelope_send']);

function resolveApiBaseUrl(explicitBaseUrl) {
  if (typeof explicitBaseUrl === 'string' && explicitBaseUrl.trim()) {
    return explicitBaseUrl.trim().replace(/\/+$/, '');
  }
  return DEFAULT_API_BASE_URL;
}

function resolveToken(explicitToken) {
  if (explicitToken) return String(explicitToken).trim();
  if (typeof window === 'undefined') return '';
  for (const key of ['inkpdf_token', 'auth_token', 'token', 'access_token']) {
    const val = window.localStorage?.getItem(key);
    if (val) return String(val).trim();
  }
  return '';
}

function validateRedemptionTokenClient(token) {
  const normalized = String(token || '').trim();
  if (!normalized) {
    return { valid: false, reason: 'missing', token: '' };
  }

  if (/\s/.test(normalized) || normalized.length < 16 || normalized.length > 2048) {
    return { valid: false, reason: 'malformed', token: normalized };
  }

  const parts = normalized.split('.');
  if (parts.length === 3) {
    try {
      const base64 = parts[1]
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .padEnd(Math.ceil(parts[1].length / 4) * 4, '=');
      const payload = JSON.parse(atob(base64));
      if (typeof payload?.exp === 'number') {
        const nowSec = Math.floor(Date.now() / 1000);
        if (payload.exp <= nowSec) {
          return { valid: false, reason: 'expired', token: normalized };
        }
      }
    } catch {
      return { valid: false, reason: 'invalid_jwt', token: normalized };
    }
  }

  return { valid: true, reason: 'ok', token: normalized };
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
  err.artifactId = data.artifactId ?? data.artifact_id ?? artifactId ?? null;
  err.amountCents = data.amountCents ?? data.amount_cents ?? 1999;
  err.currency = data.currency || 'ZAR';
  return err;
}

function createQuotaError(data = {}) {
  const err = new Error(data.error || 'Usage quota exceeded.');
  err.name = 'QuotaExceededError';
  err.status = 429;
  err.code = data?.code || 'QUOTA_EXCEEDED';
  err.isQuotaExceeded = true;
  return err;
}

/**
 * Verify and log non-envelope PDF operations against backend entitlements.
 * Envelopes are excluded from R19.99 per-download billing and use plan quotas.
 *
 * @param {string} operation - e.g. 'merge', 'split', 'sign', 'pdf_to_office', 'in_doc_edit', 'burn_in_redact', 'url_to_pdf'
 * @param {{
 *   artifactId?: string | null,
 *   redemptionToken?: string | null,
 *   token?: string,
 *   apiBaseUrl?: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<object>} Entitlement / usage payload if allowed.
 */
export async function trackPdfOperation(operation = 'pdf_operation', options = {}) {
  const {
    artifactId = null,
    redemptionToken = null,
    token: explicitToken,
    apiBaseUrl,
    signal: externalSignal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options || {};

  const token = resolveToken(explicitToken);
  if (!token) {
    throw createAuthError('Please sign in to run and track PDF operations.');
  }

  const tokenCheck = validateRedemptionTokenClient(redemptionToken);
  const payload = {
    operation,
    artifactId,
    billingMode: ENVELOPE_OPERATIONS.has(operation)
      ? 'subscription_quota'
      : 'itemised_download',
    ...(tokenCheck.valid ? { redemptionToken: tokenCheck.token } : {}),
  };

  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('Usage check timed out.', 'TimeoutError'));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(
      externalSignal?.reason instanceof Error
        ? externalSignal.reason
        : new DOMException('Usage check aborted.', 'AbortError')
    );
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const baseUrl = resolveApiBaseUrl(apiBaseUrl);
  let res;

  try {
    res = await fetch(`${baseUrl}/api/usage/log`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut || err?.name === 'TimeoutError') {
      const timeoutErr = new Error(
        `Usage verification timed out after ${Math.round(timeoutMs / 1000)}s.`
      );
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  const data = await res.json().catch(() => ({}));

  if (res.status === 401 || data?.code === 'AUTH_REQUIRED' || data?.code === 'INVALID_TOKEN') {
    throw createAuthError(data.error || 'Your session has expired. Please sign in again.');
  }

  if (res.status === 402 || data?.code === 'ITEMISED_PAYMENT_REQUIRED') {
    throw createItemisedPaymentError(data, operation, artifactId);
  }

  if (res.status === 429 || data?.code === 'QUOTA_EXCEEDED') {
    throw createQuotaError(data);
  }

  if (!res.ok) {
    const err = new Error(data.error || 'Could not log usage action.');
    err.status = res.status;
    err.code = data?.code;
    throw err;
  }

  return data;
}