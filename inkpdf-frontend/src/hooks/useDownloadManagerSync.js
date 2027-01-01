import { useCallback, useEffect, useRef, useState } from 'react';

const CHECKOUT_CORRELATION_KEY = 'inkpdf_checkout_correlation';
const PENDING_JOB_STORAGE_KEY = 'inkpdf_pending_job_id';

function readSessionJson(key) {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function readPendingJobId() {
  if (typeof window === 'undefined') return '';
  try {
    return window.sessionStorage?.getItem(PENDING_JOB_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function useDownloadManagerSync({
  apiBase = 'https://api.inkpdf.co',
  token,
  onConfirmed,
  onSaveArtifact,
}) {
  const [history, setHistory] = useState({ items: [], unlinkedInvoices: [] });
  const [busyJobId, setBusyJobId] = useState('');
  const [banner, setBanner] = useState(null);

  const pollTimer = useRef(null);
  const autoDownloadedRef = useRef(new Set());
  const seededExistingRef = useRef(false);
  const postPaymentActiveRef = useRef(false);
  const targetInvoiceRef = useRef('');

  const fetchHistory = useCallback(async () => {
    if (!token) return null;
    const res = await fetch(`${apiBase}/api/downloads/history?limit=25`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const json = await res.json();
    setHistory(json);
    return json;
  }, [apiBase, token]);

  // Poll briefly after Yoco redirect until webhook commits the paid invoice / job
  const startPostPaymentSync = useCallback(
    (invoiceRef) => {
      postPaymentActiveRef.current = true;
      targetInvoiceRef.current = invoiceRef || '';

      setBanner({
        type: 'info',
        text: invoiceRef
          ? `Confirming Yoco payment for ${invoiceRef}…`
          : 'Confirming Yoco payment webhook…',
      });

      let attempts = 0;
      clearInterval(pollTimer.current);
      pollTimer.current = setInterval(async () => {
        attempts += 1;
        const json = await fetchHistory();
        const items = Array.isArray(json?.items) ? json.items : [];
        const unlinked = Array.isArray(json?.unlinkedInvoices) ? json.unlinkedInvoices : [];

        const hasPaidMatch =
          unlinked.some((i) => i.status === 'paid') ||
          items.some((it) => it.transaction?.status === 'paid');

        if (hasPaidMatch || attempts >= 8) {
          clearInterval(pollTimer.current);
          if (hasPaidMatch) {
            setBanner({
              type: 'success',
              text: 'Payment confirmed. Your download is ready in Download Manager.',
            });
            onConfirmed?.(json);
          } else {
            postPaymentActiveRef.current = false;
            setBanner({
              type: 'warn',
              text: 'Still waiting on Yoco webhook. Use Refresh to re-check.',
            });
          }
        }
      }, 2500);
    },
    [fetchHistory, onConfirmed]
  );

  // Re-trigger or complete an existing job without starting a new checkout
  const retriggerDownload = useCallback(
    async (item, saveArtifactFn) => {
      setBusyJobId(item.jobId);
      try {
        const headers = {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        };

        const relRes = await fetch(`${apiBase}/api/downloads/release`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ jobId: item.jobId }),
        });
        const rel = await relRes.json();
        if (!relRes.ok) throw new Error(rel.error || 'Release failed');

        let artifactHashSha256 = item.delivered?.artifactHashSha256 || null;
        const saver = typeof saveArtifactFn === 'function' ? saveArtifactFn : onSaveArtifact;
        if (typeof saver === 'function') {
          const saved = await saver(item, rel);
          if (saved?.sha256) artifactHashSha256 = saved.sha256;
        }

        const compRes = await fetch(`${apiBase}/api/downloads/complete`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            jobId: item.jobId,
            releaseToken: rel.releaseToken,
            artifactHashSha256,
          }),
        });
        if (!compRes.ok) {
          const errJson = await compRes.json().catch(() => ({}));
          throw new Error(errJson.error || 'Completion failed');
        }

        await fetchHistory();
        setBanner({
          type: 'success',
          text: `Download verified for job ${item.jobId.slice(0, 8)}…`,
        });
      } catch (err) {
        setBanner({
          type: 'error',
          text: err.message || 'Could not re-trigger download.',
        });
      } finally {
        setBusyJobId('');
      }
    },
    [apiBase, token, fetchHistory, onSaveArtifact]
  );

  // One-shot auto-download for newly completed/confirmed jobs in the active session
  useEffect(() => {
    const items = Array.isArray(history?.items) ? history.items : [];
    if (!items.length) return;

    const correlation = readSessionJson(CHECKOUT_CORRELATION_KEY) || {};
    const pendingJobId = readPendingJobId();
    const expectedJobIds = new Set(
      [correlation?.jobId, pendingJobId].filter(Boolean)
    );
    const expectedArtifactId = correlation?.artifactId || '';
    const expectedInvoiceRef =
      correlation?.invoiceReference || targetInvoiceRef.current || '';

    // Seed pre-existing completed jobs once on initial mount unless post-payment sync is active.
    if (!seededExistingRef.current) {
      seededExistingRef.current = true;
      if (!postPaymentActiveRef.current) {
        for (const item of items) {
          if (item?.jobId && item?.progress?.status === 'completed') {
            autoDownloadedRef.current.add(item.jobId);
          }
        }
        return;
      }
    }

    const newestCompletedJobId = items.find(
      (it) => it?.jobId && it?.progress?.status === 'completed'
    )?.jobId;

    const hasPaidWebhook =
      (Array.isArray(history?.unlinkedInvoices) &&
        history.unlinkedInvoices.some((i) => i.status === 'paid')) ||
      items.some((it) => it?.transaction?.status === 'paid');

    for (const item of items) {
      const id = item?.jobId;
      const status = item?.progress?.status;
      if (!id || status !== 'completed') continue;
      if (autoDownloadedRef.current.has(id)) continue;

      const itemArtifactId = item?.artifactId || item?.delivered?.artifactId || '';
      const itemInvoiceRef =
        item?.transaction?.invoice_reference ||
        item?.invoiceReference ||
        item?.invoice_reference ||
        '';

      const matchesSession =
        expectedJobIds.has(id) ||
        (expectedArtifactId && itemArtifactId && itemArtifactId === expectedArtifactId) ||
        (expectedInvoiceRef && itemInvoiceRef && itemInvoiceRef === expectedInvoiceRef) ||
        (postPaymentActiveRef.current && item?.transaction?.status === 'paid') ||
        (postPaymentActiveRef.current &&
          hasPaidWebhook &&
          expectedJobIds.size === 0 &&
          id === newestCompletedJobId);

      if (!matchesSession) continue;

      autoDownloadedRef.current.add(id);
      postPaymentActiveRef.current = false;

      const enrichedItem = {
        ...item,
        artifactId: itemArtifactId || expectedArtifactId || null,
        invoiceReference: itemInvoiceRef || expectedInvoiceRef || null,
      };
      onSaveArtifact?.(enrichedItem);
    }
  }, [history, onSaveArtifact]);

  useEffect(() => {
    fetchHistory();
    return () => clearInterval(pollTimer.current);
  }, [fetchHistory]);

  return {
    history,
    banner,
    busyJobId,
    fetchHistory,
    startPostPaymentSync,
    retriggerDownload,
  };
}