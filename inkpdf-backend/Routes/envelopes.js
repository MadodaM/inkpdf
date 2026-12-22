import express from 'express';
import crypto from 'node:crypto';
import { appendAuditCertificatePdf } from '../utils/envelopePdfCert.js';

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function generateRawToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function resolveAppOrigin(req) {
  const configured = (process.env.APP_ORIGIN || process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .find(Boolean);
  if (configured) return configured.replace(/\/+$/, '');
  if (process.env.NODE_ENV === 'production') return 'https://inkpdf.co';
  const reqOrigin = req?.headers?.origin;
  return reqOrigin ? String(reqOrigin).replace(/\/+$/, '') : 'http://localhost:5173';
}

export function createEnvelopesRouter({
  pool,
  requireAuth,
  requirePro,
  sendSigningInviteEmail,
  loadSourcePdf = null,
  saveCertifiedPdf = null,
}) {
  const router = express.Router();

  // --- TEMPLATES (Auth + Pro) ---

  router.post('/templates', requireAuth, requirePro('tier6_templates'), async (req, res) => {
    const ownerId = req.user.userId ?? req.user.id;
    const { title, docHash, storageKey = null, fieldSchema = [] } = req.body || {};

    if (!title || !/^[a-f0-9]{64}$/i.test(String(docHash || ''))) {
      return res.status(400).json({ error: 'title and valid SHA-256 docHash are required.' });
    }

    const { rows } = await pool.query(
      `INSERT INTO signing_templates (owner_id, title, doc_hash, storage_key, field_schema)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING *`,
      [ownerId, String(title).slice(0, 200), docHash.toLowerCase(), storageKey, JSON.stringify(fieldSchema)]
    );

    res.status(201).json({ template: rows[0] });
  });

  router.get('/templates', requireAuth, requirePro('tier6_templates'), async (req, res) => {
    const ownerId = req.user.userId ?? req.user.id;
    const { rows } = await pool.query(
      `SELECT id, title, doc_hash, field_schema, created_at, updated_at
         FROM signing_templates
        WHERE owner_id = $1
        ORDER BY updated_at DESC`,
      [ownerId]
    );
    res.json({ templates: rows });
  });

  // --- ENVELOPES: CREATE, SEND, VOID & REMIND (Auth + Pro) ---

  router.post('/', requireAuth, requirePro('tier6_envelopes'), async (req, res) => {
    const ownerId = req.user.userId ?? req.user.id;
    const {
      templateId = null,
      title,
      docHash,
      storageKey = null,
      routingMode = 'sequential',
      fieldSchema = [],
      recipients = [],
      expiresInDays = 14,
    } = req.body || {};

    if (!title || !/^[a-f0-9]{64}$/i.test(String(docHash || ''))) {
      return res.status(400).json({ error: 'title and valid SHA-256 docHash are required.' });
    }
    if (!Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ error: 'At least one recipient is required.' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const expiresAt = new Date(Date.now() + Math.max(1, Number(expiresInDays) || 14) * 86400_000);
      const envRes = await client.query(
        `INSERT INTO envelopes (owner_id, template_id, title, doc_hash, storage_key, routing_mode, field_schema, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
         RETURNING *`,
        [
          ownerId,
          templateId,
          String(title).slice(0, 200),
          docHash.toLowerCase(),
          storageKey,
          routingMode === 'parallel' ? 'parallel' : 'sequential',
          JSON.stringify(fieldSchema),
          expiresAt.toISOString(),
        ]
      );

      const envelope = envRes.rows[0];
      const insertedRecipients = [];

      for (const r of recipients) {
        const order = routingMode === 'parallel' ? 1 : Math.max(1, Number(r.routingOrder) || 1);
        const rRes = await client.query(
          `INSERT INTO envelope_recipients (envelope_id, role_name, name, email, routing_order)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id, role_name, name, email, routing_order, status`,
          [envelope.id, r.roleName || 'Signer', r.name || r.email, String(r.email).toLowerCase().trim(), order]
        );
        insertedRecipients.push(rRes.rows[0]);
      }

      await client.query(
        `INSERT INTO envelope_audit_events (envelope_id, event_type, ip_address, user_agent, doc_hash_after, meta)
         VALUES ($1, 'created', $2, $3, $4, $5::jsonb)`,
        [
          envelope.id,
          req.ip || null,
          req.headers['user-agent'] || null,
          envelope.doc_hash,
          JSON.stringify({ recipientCount: insertedRecipients.length, routingMode: envelope.routing_mode }),
        ]
      );

      await client.query('COMMIT');
      res.status(201).json({ envelope, recipients: insertedRecipients });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('Create envelope error:', err);
      res.status(500).json({ error: 'Failed to create envelope.' });
    } finally {
      client.release();
    }
  });

  // Trigger routing: sends magic links to lowest routing_order (or all if parallel)
  router.post('/:id/send', requireAuth, requirePro('tier6_envelopes'), async (req, res) => {
    const ownerId = req.user.userId ?? req.user.id;
    const envelopeId = req.params.id;
    const appOrigin = resolveAppOrigin(req);

    const client = await pool.connect();
    const pendingEmails = [];

    try {
      await client.query('BEGIN');

      const envRes = await client.query(
        `SELECT * FROM envelopes WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
        [envelopeId, ownerId]
      );
      if (envRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Envelope not found.' });
      }

      const envelope = envRes.rows[0];
      if (envelope.status !== 'draft') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `Cannot send envelope in status '${envelope.status}'.` });
      }

      const minOrderRes = await client.query(
        `SELECT MIN(routing_order) AS min_order FROM envelope_recipients WHERE envelope_id = $1 AND status = 'pending'`,
        [envelopeId]
      );
      const targetOrder = minOrderRes.rows[0]?.min_order;

      const recRes =
        targetOrder === null || targetOrder === undefined
          ? { rows: [] }
          : await client.query(
              `SELECT * FROM envelope_recipients WHERE envelope_id = $1 AND routing_order = $2 AND status = 'pending'`,
              [envelopeId, targetOrder]
            );

      for (const r of recRes.rows) {
        const rawToken = generateRawToken();
        const tokenHash = hashToken(rawToken);
        await client.query(
          `UPDATE envelope_recipients
              SET access_token_hash = $2, status = 'sent', sent_at = NOW(), last_reminded_at = NOW()
            WHERE id = $1`,
          [r.id, tokenHash]
        );
        pendingEmails.push({
          toEmail: r.email,
          recipientName: r.name,
          envelopeTitle: envelope.title,
          signUrl: `${appOrigin}/sign/${rawToken}`,
          expiresAt: envelope.expires_at,
          isReminder: false,
        });
      }

      await client.query(
        `UPDATE envelopes SET status = 'sent', updated_at = NOW() WHERE id = $1`,
        [envelopeId]
      );

      await client.query(
        `INSERT INTO envelope_audit_events (envelope_id, event_type, ip_address, user_agent, meta)
         VALUES ($1, 'sent', $2, $3, $4::jsonb)`,
        [
          envelopeId,
          req.ip || null,
          req.headers['user-agent'] || null,
          JSON.stringify({ routingOrder: targetOrder, count: pendingEmails.length }),
        ]
      );

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('Send envelope error:', err);
      return res.status(500).json({ error: 'Failed to send envelope.' });
    } finally {
      client.release();
    }

    if (sendSigningInviteEmail) {
      for (const mail of pendingEmails) {
        sendSigningInviteEmail(mail).catch((err) => console.error('Signing invite email failed:', err));
      }
    }

    res.json({ sent: true, dispatchedCount: pendingEmails.length });
  });

  // Void an in-flight envelope and invalidate active magic links
  router.post('/:id/void', requireAuth, requirePro('tier6_envelopes'), async (req, res) => {
    const ownerId = req.user.userId ?? req.user.id;
    const envelopeId = req.params.id;
    const reason = String(req.body?.reason || '').trim().slice(0, 300);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const envRes = await client.query(
        `SELECT id, status FROM envelopes WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
        [envelopeId, ownerId]
      );
      if (envRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Envelope not found.' });
      }

      const currentStatus = envRes.rows[0].status;
      if (currentStatus === 'completed' || currentStatus === 'voided') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `Cannot void envelope in status '${currentStatus}'.` });
      }

      await client.query(
        `UPDATE envelopes SET status = 'voided', updated_at = NOW() WHERE id = $1`,
        [envelopeId]
      );
      await client.query(
        `UPDATE envelope_recipients SET access_token_hash = NULL WHERE envelope_id = $1`,
        [envelopeId]
      );
      await client.query(
        `INSERT INTO envelope_audit_events (envelope_id, event_type, ip_address, user_agent, meta)
         VALUES ($1, 'voided', $2, $3, $4::jsonb)`,
        [envelopeId, req.ip || null, req.headers['user-agent'] || null, JSON.stringify({ reason })]
      );

      await client.query('COMMIT');
      res.json({ voided: true, envelopeId });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('Void envelope error:', err);
      res.status(500).json({ error: 'Failed to void envelope.' });
    } finally {
      client.release();
    }
  });

  // Re-issue a fresh magic link and send a reminder to active recipients (capped at 3)
  router.post('/:id/remind', requireAuth, requirePro('tier6_envelopes'), async (req, res) => {
    const ownerId = req.user.userId ?? req.user.id;
    const envelopeId = req.params.id;
    const appOrigin = resolveAppOrigin(req);

    const client = await pool.connect();
    const reminderEmails = [];

    try {
      await client.query('BEGIN');

      const envRes = await client.query(
        `SELECT * FROM envelopes WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
        [envelopeId, ownerId]
      );
      if (envRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Envelope not found.' });
      }

      const envelope = envRes.rows[0];
      if (!['sent', 'in_progress'].includes(envelope.status)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `Cannot send reminders for envelope in status '${envelope.status}'.` });
      }
      if (envelope.expires_at && new Date(envelope.expires_at).getTime() < Date.now()) {
        await client.query('ROLLBACK');
        return res.status(410).json({ error: 'Envelope has expired.' });
      }

      const recRes = await client.query(
        `SELECT * FROM envelope_recipients
          WHERE envelope_id = $1
            AND status IN ('sent', 'viewed')
            AND reminder_count < 3
          FOR UPDATE`,
        [envelopeId]
      );

      for (const r of recRes.rows) {
        const rawToken = generateRawToken();
        const updatedRes = await client.query(
          `UPDATE envelope_recipients
              SET access_token_hash = $2,
                  reminder_count = reminder_count + 1,
                  last_reminded_at = NOW()
            WHERE id = $1
            RETURNING reminder_count`,
          [r.id, hashToken(rawToken)]
        );
        const reminderNumber = updatedRes.rows[0]?.reminder_count ?? r.reminder_count + 1;
        await client.query(
          `INSERT INTO envelope_audit_events (envelope_id, recipient_id, event_type, ip_address, user_agent, meta)
           VALUES ($1, $2, 'reminded', $3, $4, $5::jsonb)`,
          [envelopeId, r.id, req.ip || null, req.headers['user-agent'] || null, JSON.stringify({ reminderNumber })]
        );
        reminderEmails.push({
          toEmail: r.email,
          recipientName: r.name,
          envelopeTitle: envelope.title,
          signUrl: `${appOrigin}/sign/${rawToken}`,
          expiresAt: envelope.expires_at,
          isReminder: true,
        });
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('Remind envelope error:', err);
      return res.status(500).json({ error: 'Failed to dispatch reminders.' });
    } finally {
      client.release();
    }

    if (sendSigningInviteEmail) {
      for (const mail of reminderEmails) {
        sendSigningInviteEmail(mail).catch((err) => console.error('Reminder email failed:', err));
      }
    }

    res.json({ reminded: true, dispatchedCount: reminderEmails.length });
  });

  // --- PUBLIC SIGNER MAGIC-LINK ROUTES (No JWT required) ---

  router.get('/sign/:token', async (req, res) => {
    const tokenHash = hashToken(req.params.token);
    const { rows } = await pool.query(
      `SELECT r.id AS recipient_id, r.role_name, r.name, r.email, r.status AS recipient_status,
              e.id AS envelope_id, e.title, e.doc_hash, e.field_schema, e.signed_values, e.status AS envelope_status, e.expires_at
         FROM envelope_recipients r
         JOIN envelopes e ON e.id = r.envelope_id
        WHERE r.access_token_hash = $1`,
      [tokenHash]
    );

    if (rows.length === 0) return res.status(404).json({ error: 'Invalid or expired signing link.' });
    const row = rows[0];

    if (['voided', 'completed'].includes(row.envelope_status)) {
      return res.status(410).json({ error: `This envelope is ${row.envelope_status}.` });
    }
    if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
      return res.status(410).json({ error: 'This signing link has expired.' });
    }

    if (row.recipient_status === 'sent') {
      await pool.query(
        `UPDATE envelope_recipients SET status = 'viewed', viewed_at = NOW() WHERE id = $1`,
        [row.recipient_id]
      );
      await pool.query(
        `INSERT INTO envelope_audit_events (envelope_id, recipient_id, event_type, ip_address, user_agent)
         VALUES ($1, $2, 'viewed', $3, $4)`,
        [row.envelope_id, row.recipient_id, req.ip || null, req.headers['user-agent'] || null]
      );
    }

    res.json({ signingSession: row });
  });

  router.post('/sign/:token/submit', async (req, res) => {
    const tokenHash = hashToken(req.params.token);
    const { fieldValues = {} } = req.body || {};
    const appOrigin = resolveAppOrigin(req);

    const client = await pool.connect();
    const nextEmails = [];
    let envelopeCompleted = false;
    let completedEnvelope = null;

    try {
      await client.query('BEGIN');

      const { rows } = await client.query(
        `SELECT r.*, e.title, e.doc_hash, e.storage_key, e.routing_mode, e.signed_values,
                e.status AS envelope_status, e.expires_at
           FROM envelope_recipients r
           JOIN envelopes e ON e.id = r.envelope_id
          WHERE r.access_token_hash = $1
          FOR UPDATE`,
        [tokenHash]
      );

      if (rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Invalid signing link.' });
      }

      const rec = rows[0];
      if (['voided', 'completed'].includes(rec.envelope_status)) {
        await client.query('ROLLBACK');
        return res.status(410).json({ error: `This envelope is ${rec.envelope_status}.` });
      }
      if (rec.expires_at && new Date(rec.expires_at).getTime() < Date.now()) {
        await client.query('ROLLBACK');
        return res.status(410).json({ error: 'This signing link has expired.' });
      }
      if (rec.status === 'signed') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'You have already signed this document.' });
      }

      const mergedValues = { ...(rec.signed_values || {}), ...fieldValues };

      await client.query(
        `UPDATE envelope_recipients SET status = 'signed', signed_at = NOW(), access_token_hash = NULL WHERE id = $1`,
        [rec.id]
      );

      await client.query(
        `UPDATE envelopes SET signed_values = $2::jsonb, status = 'in_progress', updated_at = NOW() WHERE id = $1`,
        [rec.envelope_id, JSON.stringify(mergedValues)]
      );

      await client.query(
        `INSERT INTO envelope_audit_events (envelope_id, recipient_id, event_type, ip_address, user_agent, doc_hash_before, meta)
         VALUES ($1, $2, 'signed', $3, $4, $5, $6::jsonb)`,
        [
          rec.envelope_id,
          rec.id,
          req.ip || null,
          req.headers['user-agent'] || null,
          rec.doc_hash,
          JSON.stringify({ fieldsCount: Object.keys(fieldValues).length }),
        ]
      );

      const sameOrderLeft = await client.query(
        `SELECT COUNT(*) FROM envelope_recipients
          WHERE envelope_id = $1 AND routing_order = $2 AND status IN ('pending', 'sent', 'viewed')`,
        [rec.envelope_id, rec.routing_order]
      );

      if (Number(sameOrderLeft.rows[0].count) === 0) {
        const nextOrderRes = await client.query(
          `SELECT MIN(routing_order) AS next_order FROM envelope_recipients
            WHERE envelope_id = $1 AND status = 'pending'`,
          [rec.envelope_id]
        );
        const nextOrder = nextOrderRes.rows[0]?.next_order;

        if (nextOrder !== null && nextOrder !== undefined) {
          const nextRecs = await client.query(
            `SELECT * FROM envelope_recipients WHERE envelope_id = $1 AND routing_order = $2 AND status = 'pending'`,
            [rec.envelope_id, nextOrder]
          );
          for (const nr of nextRecs.rows) {
            const rawToken = generateRawToken();
            await client.query(
              `UPDATE envelope_recipients
                  SET access_token_hash = $2, status = 'sent', sent_at = NOW(), last_reminded_at = NOW()
                WHERE id = $1`,
              [nr.id, hashToken(rawToken)]
            );
            nextEmails.push({
              toEmail: nr.email,
              recipientName: nr.name,
              envelopeTitle: rec.title,
              signUrl: `${appOrigin}/sign/${rawToken}`,
              expiresAt: rec.expires_at,
              isReminder: false,
            });
          }
        } else {
          envelopeCompleted = true;
          const completedAt = new Date().toISOString();
          await client.query(
            `UPDATE envelopes SET status = 'completed', completed_at = $2, updated_at = NOW() WHERE id = $1`,
            [rec.envelope_id, completedAt]
          );
          await client.query(
            `INSERT INTO envelope_audit_events (envelope_id, event_type, ip_address, user_agent, meta)
             VALUES ($1, 'completed', $2, $3, '{"allSigned": true}'::jsonb)`,
            [rec.envelope_id, req.ip || null, req.headers['user-agent'] || null]
          );
          completedEnvelope = {
            id: rec.envelope_id,
            title: rec.title,
            routing_mode: rec.routing_mode,
            doc_hash: rec.doc_hash,
            storage_key: rec.storage_key,
            completed_at: completedAt,
          };
        }
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('Submit signature error:', err);
      return res.status(500).json({ error: 'Failed to submit signature.' });
    } finally {
      client.release();
    }

    let certificateDocSha256 = null;
    if (envelopeCompleted && completedEnvelope && typeof loadSourcePdf === 'function') {
      try {
        const sourcePdfBytes = await loadSourcePdf(completedEnvelope);
        if (sourcePdfBytes?.length) {
          const [recRows, evRows] = await Promise.all([
            pool.query(
              `SELECT name, email, role_name, routing_order, status, signed_at
                 FROM envelope_recipients WHERE envelope_id = $1 ORDER BY routing_order ASC, id ASC`,
              [completedEnvelope.id]
            ),
            pool.query(
              `SELECT event_type, ip_address, created_at
                 FROM envelope_audit_events WHERE envelope_id = $1 ORDER BY created_at ASC`,
              [completedEnvelope.id]
            ),
          ]);

          const cert = await appendAuditCertificatePdf({
            sourcePdfBytes,
            envelope: completedEnvelope,
            recipients: recRows.rows,
            auditEvents: evRows.rows,
          });
          certificateDocSha256 = cert.certificateDocSha256;

          if (typeof saveCertifiedPdf === 'function') {
            await saveCertifiedPdf({
              envelope: completedEnvelope,
              pdfBytes: cert.pdfBytes,
              certificateDocSha256,
            });
          }

          await pool.query(
            `INSERT INTO envelope_audit_events (envelope_id, event_type, doc_hash_after, meta)
             VALUES ($1, 'certificate_appended', $2, $3::jsonb)`,
            [
              completedEnvelope.id,
              certificateDocSha256,
              JSON.stringify({ bytes: cert.pdfBytes.length }),
            ]
          );
        }
      } catch (certErr) {
        console.error('Audit certificate append failed:', certErr);
      }
    }

    if (sendSigningInviteEmail) {
      for (const mail of nextEmails) {
        sendSigningInviteEmail(mail).catch((err) => console.error('Next-order invite email failed:', err));
      }
    }

    res.json({
      signed: true,
      envelopeCompleted,
      advancedCount: nextEmails.length,
      certificateDocSha256,
    });
  });

  return router;
}