import { signReleaseJwt, verifyReleaseJwt } from '../utils/releaseToken.js';

export const RELEASE_TTL_SECONDS = 90;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function toUuidOrNull(value) {
  return typeof value === 'string' && UUID_REGEX.test(value.trim())
    ? value.trim()
    : null;
}

function parseJsonBodySafe(c) {
  return c.req.json().catch(() => null);
}

/**
 * Factory so worker.js supplies its existing auth, subscription,
 * operation-set, and entitlement helpers without hardcoding paths.
 */
export function createDownloadsHandlers(deps = {}) {
  const {
    getDb,
    requireJwtPayload,
    evaluateProSubscription,
    normalizeOperation,
    verifyAndConsumeRedemptionToken,
    findOrClaimDownloadEntitlement,
    ENVELOPE_OPERATIONS = new Set(),
    PRO_ONLY_OPERATIONS = new Set(),
    ITEMISED_OPERATIONS = new Set(),
    ITEMISED_PRICE_CENTS = 1999,
  } = deps;

  async function releaseDownloadHandler(c) {
    const { payload, errorResponse } = await requireJwtPayload(c, c.env);
    if (errorResponse) return errorResponse;

    const body = await parseJsonBodySafe(c);
    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Invalid JSON body.' }, 400);
    }

    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : '';
    const bodyToken =
      typeof body.redemptionToken === 'string' ? body.redemptionToken.trim() : '';
    const headerToken = (c.req.header('X-Redemption-Token') || '').trim();
    const redemptionToken = headerToken || bodyToken || null;

    if (!jobId) {
      return c.json({ error: 'jobId is required.' }, 400);
    }

    if (!toUuidOrNull(jobId)) {
      return c.json({ error: 'Invalid jobId format.' }, 400);
    }

    if (!c.env?.RELEASE_GRANT_SECRET) {
      console.error('Download release error: RELEASE_GRANT_SECRET is missing.');
      return c.json({ error: 'Release signing is not configured.' }, 500);
    }

    let client;
    try {
      client = await getDb(c.env);
      await client.query('BEGIN');

      const jobRes = await client.query(
        `SELECT *
         FROM download_jobs
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [jobId, payload.userId]
      );
      const job = jobRes.rows[0];
      if (!job) {
        await client.query('ROLLBACK');
        return c.json({ error: 'Download job not found.' }, 404);
      }

      if (job.status === 'refunded') {
        await client.query('ROLLBACK');
        return c.json(
          { error: 'Payment was refunded.', code: 'JOB_REFUNDED' },
          409
        );
      }

      const now = new Date();
      if (job.preview_expires_at && new Date(job.preview_expires_at) <= now) {
        await client.query(
          `UPDATE download_jobs
           SET status = 'expired', updated_at = NOW()
           WHERE id = $1`,
          [job.id]
        );
        await client.query('COMMIT');
        return c.json({ error: 'Preview expired.', code: 'JOB_EXPIRED' }, 410);
      }

      if (
        job.status === 'released' &&
        job.release_jti &&
        job.release_expires_at &&
        new Date(job.release_expires_at) > now
      ) {
        const remainingSeconds = Math.max(
          1,
          Math.floor((new Date(job.release_expires_at).getTime() - now.getTime()) / 1000)
        );
        const releaseToken = await signReleaseJwt(c.env.RELEASE_GRANT_SECRET, {
          userId: payload.userId,
          jti: job.release_jti,
          job,
          ttlSeconds: remainingSeconds,
        });
        await client.query('COMMIT');
        return c.json({
          released: true,
          resumed: true,
          jobId: job.id,
          operation: job.operation,
          billingMode: job.billing_mode,
          releaseJti: job.release_jti,
          expiresAt: new Date(job.release_expires_at).toISOString(),
          releaseToken,
        });
      }

      if (job.status === 'completed') {
        await client.query('ROLLBACK');
        return c.json(
          { error: 'Download already completed.', code: 'ALREADY_COMPLETED' },
          409
        );
      }

      const subRes = await client.query(
        `SELECT plan_type, status, current_period_end
         FROM subscriptions
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT 1`,
        [payload.userId]
      );
      const isPro = evaluateProSubscription(subRes.rows[0]);
      const op = normalizeOperation(job.operation);
      const isEnvelopeOp = ENVELOPE_OPERATIONS.has(op);
      const requiresPro = PRO_ONLY_OPERATIONS.has(op);

      if (requiresPro && !isPro) {
        await client.query('ROLLBACK');
        return c.json(
          {
            error: 'InkPDF Pro subscription is required.',
            code: 'PRO_REQUIRED',
            operation: op,
          },
          403
        );
      }

      let billingMode = isEnvelopeOp
        ? 'subscription_quota'
        : isPro
        ? 'pro_unlimited'
        : 'itemised_entitlement';

      // download_entitlements.id is bigint while download_jobs.entitlement_id is uuid,
      // so keep numeric/string entitlement PKs separate from the UUID column bind.
      let jobEntitlementUuid = toUuidOrNull(job.entitlement_id);
      let claimedEntitlementId = null;

      if (!isPro && !isEnvelopeOp && ITEMISED_OPERATIONS.has(op)) {
        const allowedOps =
          op === 'pdf_to_office' ? new Set(['pdf_to_office', 'merge']) : new Set([op]);

        if (!jobEntitlementUuid && redemptionToken && verifyAndConsumeRedemptionToken) {
          const consumed = await verifyAndConsumeRedemptionToken(
            client,
            c.env,
            payload.userId,
            redemptionToken,
            allowedOps,
            job.id
          );
          if (consumed) {
            claimedEntitlementId = consumed.entitlementId ?? null;
            jobEntitlementUuid = toUuidOrNull(claimedEntitlementId) ?? jobEntitlementUuid;
            billingMode = 'itemised_redeemed';
          }
        }

        if (
          !jobEntitlementUuid &&
          claimedEntitlementId === null &&
          job.status !== 'paid' &&
          findOrClaimDownloadEntitlement
        ) {
          const claimed = await findOrClaimDownloadEntitlement(client, {
            userId: payload.userId,
            operation: op,
            artifactId: job.artifact_id,
            jobId: job.id,
            markRedeemed: true,
          });
          if (claimed) {
            claimedEntitlementId = claimed.id ?? null;
            jobEntitlementUuid = toUuidOrNull(claimedEntitlementId) ?? jobEntitlementUuid;
          }
        }

        if (
          !jobEntitlementUuid &&
          claimedEntitlementId === null &&
          job.status !== 'paid'
        ) {
          await client.query('ROLLBACK');
          return c.json(
            {
              error: 'Itemised payment of R19.99 is required to release this download.',
              code: 'ITEMISED_PAYMENT_REQUIRED',
              jobId: job.id,
              operation: op,
              artifactId: job.artifact_id,
              amountCents: ITEMISED_PRICE_CENTS,
              currency: 'ZAR',
              checkoutMode: 'itemised_download',
              gateway: 'yoco',
            },
            402
          );
        }
      }

      const logRes = await client.query(
        `INSERT INTO usage_logs (user_id, operation, download_job_id)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [payload.userId, op, job.id]
      );
      const usageLogId = logRes.rows[0].id;

      const releaseJti = crypto.randomUUID();
      const expiresAt = new Date(now.getTime() + RELEASE_TTL_SECONDS * 1000);

      await client.query(
        `UPDATE download_jobs
         SET status = 'released',
             billing_mode = $2,
             entitlement_id = COALESCE($3::uuid, entitlement_id),
             release_jti = $4,
             released_at = $5,
             release_expires_at = $6,
             release_count = COALESCE(release_count, 0) + 1,
             usage_log_id = $7,
             last_error_code = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [
          job.id,
          billingMode,
          jobEntitlementUuid,
          releaseJti,
          now,
          expiresAt,
          usageLogId,
        ]
      );

      const releaseToken = await signReleaseJwt(c.env.RELEASE_GRANT_SECRET, {
        userId: payload.userId,
        jti: releaseJti,
        job: {
          ...job,
          operation: op,
          billing_mode: billingMode,
          entitlement_id: jobEntitlementUuid ?? claimedEntitlementId ?? job.entitlement_id,
        },
        ttlSeconds: RELEASE_TTL_SECONDS,
      });

      await client.query('COMMIT');

      return c.json({
        released: true,
        resumed: false,
        jobId: job.id,
        operation: op,
        billingMode,
        releaseJti,
        expiresAt: expiresAt.toISOString(),
        releaseToken,
      });
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      console.error('Download release error:', err);
      return c.json({ error: 'Failed to release download.' }, 500);
    } finally {
      if (client) await client.end().catch(() => {});
    }
  }

  async function completeDownloadHandler(c) {
    const { payload, errorResponse } = await requireJwtPayload(c, c.env);
    if (errorResponse) return errorResponse;

    const body = await parseJsonBodySafe(c);
    if (!body || typeof body !== 'object') {
      return c.json({ error: 'Invalid JSON body.' }, 400);
    }

    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : '';
    const releaseToken =
      typeof body.releaseToken === 'string' ? body.releaseToken.trim() : '';
    const artifactHashSha256 =
      typeof body.artifactHashSha256 === 'string'
        ? body.artifactHashSha256.trim().toLowerCase()
        : null;

    if (!jobId || !releaseToken) {
      return c.json({ error: 'jobId and releaseToken are required.' }, 400);
    }

    if (!toUuidOrNull(jobId)) {
      return c.json({ error: 'Invalid jobId format.' }, 400);
    }

    if (!c.env?.RELEASE_GRANT_SECRET) {
      console.error('Download complete error: RELEASE_GRANT_SECRET is missing.');
      return c.json({ error: 'Release signing is not configured.' }, 500);
    }

    let claims;
    try {
      claims = await verifyReleaseJwt(c.env.RELEASE_GRANT_SECRET, releaseToken);
    } catch {
      return c.json(
        { error: 'Invalid or expired release token.', code: 'INVALID_RELEASE_TOKEN' },
        401
      );
    }

    if (
      String(claims.sub) !== String(payload.userId) ||
      claims.jobId !== jobId ||
      !claims.jti
    ) {
      return c.json(
        { error: 'Release token does not match user or job.', code: 'RELEASE_MISMATCH' },
        403
      );
    }

    let client;
    try {
      client = await getDb(c.env);
      await client.query('BEGIN');

      const jobRes = await client.query(
        `SELECT id, status, release_jti, release_expires_at, artifact_hash_sha256, completed_at
         FROM download_jobs
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [jobId, payload.userId]
      );
      const job = jobRes.rows[0];

      if (!job) {
        await client.query('ROLLBACK');
        return c.json({ error: 'Download job not found.' }, 404);
      }

      if (job.status === 'completed') {
        await client.query('COMMIT');
        return c.json({
          completed: true,
          idempotent: true,
          jobId: job.id,
          completedAt: job.completed_at,
        });
      }

      if (job.status !== 'released' || job.release_jti !== claims.jti) {
        await client.query('ROLLBACK');
        return c.json(
          { error: 'Job is not in a releasable state.', code: 'INVALID_JOB_STATE' },
          409
        );
      }

      if (job.release_expires_at && new Date(job.release_expires_at) <= new Date()) {
        await client.query(
          `UPDATE download_jobs
           SET status = 'expired', updated_at = NOW()
           WHERE id = $1`,
          [job.id]
        );
        await client.query('COMMIT');
        return c.json(
          { error: 'Release grant expired.', code: 'RELEASE_EXPIRED' },
          410
        );
      }

      if (
        job.artifact_hash_sha256 &&
        artifactHashSha256 &&
        job.artifact_hash_sha256.toLowerCase() !== artifactHashSha256
      ) {
        await client.query('ROLLBACK');
        return c.json(
          { error: 'Artifact hash mismatch.', code: 'HASH_MISMATCH' },
          422
        );
      }

      const now = new Date();
      await client.query(
        `UPDATE download_jobs
         SET status = 'completed',
             artifact_hash_sha256 = COALESCE($2, artifact_hash_sha256),
             completed_at = $3,
             updated_at = NOW()
         WHERE id = $1`,
        [job.id, artifactHashSha256, now]
      );

      await client.query('COMMIT');

      return c.json({
        completed: true,
        idempotent: false,
        jobId: job.id,
        completedAt: now.toISOString(),
      });
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      console.error('Download complete error:', err);
      return c.json({ error: 'Failed to complete download.' }, 500);
    } finally {
      if (client) await client.end().catch(() => {});
    }
  }

  return { releaseDownloadHandler, completeDownloadHandler };
}