const API_BASE_URL = (import.meta.env.VITE_API_URL || 'https://inkpdf-api.madoda.workers.dev').replace(/\/$/, '');

function createAuthError(message = 'Please sign in to track and run PDF operations.') {
  const err = new Error(message);
  err.name = 'AuthRequiredError';
  err.status = 401;
  err.isAuthRequired = true;
  return err;
}

function createQuotaError(data = {}) {
  const err = new Error(
    data.error || 'Daily free quota of 3 operations in 24 hours reached. Upgrade to InkPDF Pro for unlimited operations.'
  );
  err.name = 'QuotaExceededError';
  err.status = 429;
  err.isQuotaExceeded = true;
  err.dailyUsageCount = data.usedToday ?? data.dailyUsageCount ?? 3;
  err.dailyLimit = data.dailyLimit ?? 3;
  return err;
}

/**
 * Utility to verify and log WASM PDF operations against backend quota.
 * @param {string} operation - 'edit', 'merge', 'sign', 'split', 'compress'
 * @returns {Promise<object>} Quota status payload if allowed and logged.
 */
export async function trackPdfOperation(operation = 'pdf_operation') {
  const token = localStorage.getItem('inkpdf_token');
  if (!token) {
    throw createAuthError('Please sign in to run and track PDF operations.');
  }

  const res = await fetch(`${API_BASE_URL}/api/usage/log`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify({ operation }),
  });

  const data = await res.json().catch(() => ({}));

  if (res.status === 401 || data?.code === 'AUTH_REQUIRED' || data?.code === 'INVALID_TOKEN') {
    throw createAuthError(data.error || 'Your session has expired. Please sign in again.');
  }

  if (res.status === 429 || data?.code === 'QUOTA_EXCEEDED' || data?.isQuotaExceeded) {
    throw createQuotaError(data);
  }

  if (!res.ok) {
    const err = new Error(data.error || 'Could not log usage action.');
    err.status = res.status;
    throw err;
  }

  return data;
}