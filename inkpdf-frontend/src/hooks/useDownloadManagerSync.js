import { useCallback, useEffect, useRef, useState } from 'react';

export function useDownloadManagerSync({ apiBase = 'https://api.inkpdf.co', token, onConfirmed }) {
  const [history, setHistory] = useState({ items: [], unlinkedInvoices: [] });
  const [busyJobId, setBusyJobId] = useState('');
  const [banner, setBanner] = useState(null);
  const pollTimer = useRef(null);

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
        const hasPaidMatch =
          json?.unlinkedInvoices?.some((i) => i.status === 'paid') ||
          json?.items?.some((it) => it.transaction?.status === 'paid');

        if (hasPaidMatch || attempts >= 8) {
          clearInterval(pollTimer.current);
          if (hasPaidMatch) {
            setBanner({ type: 'success', text: 'Payment confirmed. Your download is ready in Download Manager.' });
            onConfirmed?.(json);
          } else {
            setBanner({ type: 'warn', text: 'Still waiting on Yoco webhook. Use Refresh to re-check.' });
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
        if (typeof saveArtifactFn === 'function') {
          const saved = await saveArtifactFn(item, rel);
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
        setBanner({ type: 'success', text: `Download verified for job ${item.jobId.slice(0, 8)}…` });
      } catch (err) {
        setBanner({ type: 'error', text: err.message || 'Could not re-trigger download.' });
      } finally {
        setBusyJobId('');
      }
    },
    [apiBase, token, fetchHistory]
  );

  useEffect(() => {
    fetchHistory();
    return () => clearInterval(pollTimer.current);
  }, [fetchHistory]);

  return { history, banner, busyJobId, fetchHistory, startPostPaymentSync, retriggerDownload };
}