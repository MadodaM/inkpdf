import { Hono } from 'hono';
import { normalizeE164 } from '../services/whatsappTwilio.js';
import { sendEmailVerification } from '../emailService.js'; 

const accountRoutes = new Hono();

async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomTokenHex(bytesLen = 32) {
  const buf = new Uint8Array(bytesLen);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

accountRoutes.patch('/api/account/profile', async (c) => {
  const authUser = c.get('user'); // Populated by your JWT auth middleware
  const db = c.get('db');
  const env = c.env;

  if (!authUser?.id) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const { rows } = await db.query(
    `SELECT id, email, first_name, last_name, company, whatsapp_number,
            whatsapp_opt_in, whatsapp_opted_out_at,
            marketing_consent, marketing_consent_updated_at
       FROM users
      WHERE id = $1`,
    [authUser.id]
  );

  const current = rows[0];
  if (!current) {
    return c.json({ error: 'User not found' }, 404);
  }

  const firstName =
    body.first_name !== undefined ? String(body.first_name).trim() : current.first_name;
  const lastName =
    body.last_name !== undefined ? String(body.last_name).trim() : current.last_name;
  const company =
    body.company !== undefined ? String(body.company).trim() : current.company;

  let whatsappNumber = current.whatsapp_number;
  if (body.whatsapp_number !== undefined) {
    const rawPhone = String(body.whatsapp_number).trim();
    if (!rawPhone) {
      whatsappNumber = null;
    } else {
      const normalized = normalizeE164(rawPhone);
      if (!normalized) {
        return c.json({ error: 'WhatsApp number must be a valid E.164 or SA 10-digit number' }, 400);
      }
      whatsappNumber = normalized;
    }
  }

  const nextWhatsappOptIn =
    body.whatsapp_opt_in !== undefined
      ? Boolean(body.whatsapp_opt_in)
      : Boolean(current.whatsapp_opt_in);

  let nextWhatsappOptedOutAt = current.whatsapp_opted_out_at;
  if (nextWhatsappOptIn !== Boolean(current.whatsapp_opt_in)) {
    nextWhatsappOptedOutAt = nextWhatsappOptIn ? null : new Date().toISOString();
  }

  const nextMarketingConsent =
    body.marketing_consent !== undefined
      ? Boolean(body.marketing_consent)
      : Boolean(current.marketing_consent);

  let nextMarketingConsentUpdatedAt = current.marketing_consent_updated_at;
  if (nextMarketingConsent !== Boolean(current.marketing_consent)) {
    nextMarketingConsentUpdatedAt = new Date().toISOString();
  }

  // Email change: stage in pending_email until verified so login & signing alerts stay anchored
  let emailChangePending = false;
  let pendingEmail = null;

  if (body.email !== undefined) {
    const requestedEmail = String(body.email).trim().toLowerCase();
    if (!isValidEmail(requestedEmail)) {
      return c.json({ error: 'Invalid email address' }, 400);
    }

    if (requestedEmail !== String(current.email).toLowerCase()) {
      const { rows: existing } = await db.query(
        'SELECT id FROM users WHERE LOWER(email) = $1 AND id <> $2',
        [requestedEmail, current.id]
      );
      if (existing.length > 0) {
        return c.json({ error: 'Email address is already in use' }, 409);
      }

      const rawToken = randomTokenHex(32);
      const tokenHash = await sha256Hex(rawToken);
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

      await db.query(
        `UPDATE users
            SET pending_email = $2,
                email_verification_token_hash = $3,
                email_verification_expires_at = $4
          WHERE id = $1`,
        [current.id, requestedEmail, tokenHash, expiresAt]
      );

      // Send verification link via your existing email service (e.g. Resend/Postmark)
      const verifyUrl = `${env.APP_URL || env.APP_BASE_URL || 'https://inkpdf.co'}/verify-email?token=${rawToken}`;
		await sendEmailVerification({
			  toEmail: requestedEmail,
			  verifyUrl,
			  senderCompany: env.SENDER_COMPANY || env.BRAND_COMPANY || 'InkPDF',
			  logoUrl: env.BRAND_LOGO_URL || 'https://inkpdf.co/logo.png',
			  env,
		});

      emailChangePending = true;
      pendingEmail = requestedEmail;
    }
  }

  const { rows: updatedRows } = await db.query(
    `UPDATE users
        SET first_name = $2,
            last_name = $3,
            company = $4,
            whatsapp_number = $5,
            whatsapp_opt_in = $6,
            whatsapp_opted_out_at = $7,
            marketing_consent = $8,
            marketing_consent_updated_at = $9,
            updated_at = NOW()
      WHERE id = $1
      RETURNING id, email, pending_email, first_name, last_name, company,
                whatsapp_number, whatsapp_opt_in, whatsapp_opted_out_at,
                marketing_consent, marketing_consent_updated_at`,
    [
      current.id,
      firstName,
      lastName,
      company,
      whatsappNumber,
      nextWhatsappOptIn,
      nextWhatsappOptedOutAt,
      nextMarketingConsent,
      nextMarketingConsentUpdatedAt,
    ]
  );

  // Optional: record POPIA consent change in your audit log table
  await db.query(
    `INSERT INTO audit_events (actor_user_id, event_type, metadata_json, created_at)
     VALUES ($1, 'account_profile_updated', $2::jsonb, NOW())`,
    [
      current.id,
      JSON.stringify({
        whatsapp_opt_in: nextWhatsappOptIn,
        whatsapp_opted_out_at: nextWhatsappOptedOutAt,
        marketing_consent: nextMarketingConsent,
        marketing_consent_updated_at: nextMarketingConsentUpdatedAt,
        email_change_pending: emailChangePending,
      }),
    ]
  ).catch(() => {});

  return c.json({
    ok: true,
    user: updatedRows[0],
    email_change_pending: emailChangePending,
    pending_email: pendingEmail,
  });
});

accountRoutes.post('/api/account/email/verify', async (c) => {
  const db = c.get('db');
  const { token } = await c.req.json().catch(() => ({}));
  if (!token || typeof token !== 'string') {
    return c.json({ error: 'Verification token is required' }, 400);
  }

  const tokenHash = await sha256Hex(token.trim());
  const { rows } = await db.query(
    `UPDATE users
        SET email = pending_email,
            pending_email = NULL,
            email_verification_token_hash = NULL,
            email_verification_expires_at = NULL,
            updated_at = NOW()
      WHERE email_verification_token_hash = $1
        AND pending_email IS NOT NULL
        AND email_verification_expires_at > NOW()
      RETURNING id, email`,
    [tokenHash]
  );

  if (rows.length === 0) {
    return c.json({ error: 'Invalid or expired verification token' }, 400);
  }

  return c.json({ ok: true, email: rows[0].email });
});

export default accountRoutes;