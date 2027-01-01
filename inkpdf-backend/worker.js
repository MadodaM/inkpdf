import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { sign, verify } from 'hono/jwt';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import bcrypt from 'bcryptjs';
import { Client } from 'pg';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { Container, getContainer } from "@cloudflare/containers";
import {
  sendSigningInviteEmail,
  sendEnvelopeCompletedEmail,
  sendPaymentReceiptEmail,
} from './emailService.js';
import {
  normalizeE164,
  verifyTwilioSignature,
  sendEnvelopeWhatsAppTemplate,
} from './services/whatsappTwilio.js';
import accountRoutes from './Routes/account.js';
export class PdfOfficeContainer extends Container {
	defaultPort = 3001;
	sleepAfter = "10m";
}

import { createDownloadsHandlers } from './Routes/downloads.js';

const app = new Hono();
const APPLE_JWKS = createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));

const MAX_PROXY_PDF_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_CONVERT_FILE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_FINAL_PDF_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_EMAIL_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB
const PROXY_FETCH_TIMEOUT_MS = 12000;
const CONVERT_TIMEOUT_MS = 30000;
const ALLOWED_OFFICE_FORMATS = new Set(['docx', 'xlsx', 'pptx']);

const ITEMISED_PRICE_CENTS = 1999; // R19.99 ZAR
const PRO_SUBSCRIPTION_CENTS = 15000; // R150.00 ZAR

const ENVELOPE_OPERATIONS = new Set(['envelope', 'envelope_send']);

const ITEMISED_OPERATIONS = new Set([
  'merge',
  'split',
  'compress',
  'sign',
  'edit',
  'pdf_operation',
  'pdf_to_office',
  'in_doc_edit',
  'burn_in_redact',
  'redact_watermark',
  'blind_cv_redact',
  'watermark_pdf',
  'url_to_pdf',
]);

const PRO_ONLY_OPERATIONS = new Set([
  'redact_watermark',
  'burn_in_redact',
  'blind_cv_redact',
  'watermark_pdf',
  'pdf_to_office',
  'in_doc_edit',
]);

app.use('*', async (c, next) => {
  const allowed = (
    c.env.ALLOWED_ORIGINS ||
    'https://inkpdf.madoda.workers.dev,https://inkpdf.co,https://www.inkpdf.co'
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const origin = c.req.header('Origin') || '';
  const isAllowed = isAllowedOrigin(origin, allowed);

  if (c.req.method === 'OPTIONS') {
    const headers = new Headers();
    if (isAllowed) {
      headers.set('Access-Control-Allow-Origin', origin);
      headers.set('Vary', 'Origin');
      if (!origin.startsWith('chrome-extension://')) {
        headers.set('Access-Control-Allow-Credentials', 'true');
      }
    }
    headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    headers.set(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Redemption-Token'
    );
    headers.set('Access-Control-Max-Age', '86400');
    return new Response(null, { status: 204, headers });
  }

  await next();

  if (isAllowed && c.res) {
    const headers = new Headers(c.res.headers);
    headers.set('Access-Control-Allow-Origin', origin);
    if (!origin.startsWith('chrome-extension://')) {
      headers.set('Access-Control-Allow-Credentials', 'true');
    }
    const vary = headers.get('Vary') || '';
    if (!vary.toLowerCase().includes('origin')) {
      headers.append('Vary', 'Origin');
    }
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers,
    });
  }
});

app.use('/api/account/*', async (c, next) => {
  if (c.req.method === 'OPTIONS') return next();

  const isPublicVerify =
    c.req.path === '/api/account/email/verify' && c.req.method === 'POST';

  let payload = null;
  if (!isPublicVerify) {
    const auth = await requireJwtPayload(c, c.env);
    if (auth.errorResponse) return auth.errorResponse;
    payload = auth.payload;
  }

  const client = await getDb(c.env);
  try {
    c.set('db', { query: (text, params) => client.query(text, params) });
    if (payload) {
      c.set('user', { id: payload.userId, email: payload.email });
    }
    await next();
  } finally {
    await client.end().catch(() => {});
  }
});

app.route('/', accountRoutes);

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function timingSafeHexEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function forwardToPdfOffice(request, env) {
  if (!env.PDF_OFFICE_CONTAINER) {
    return Response.json(
      { error: 'PDF_OFFICE_CONTAINER binding missing' },
      { status: 501 }
    );
  }

  const stub = getContainer(env.PDF_OFFICE_CONTAINER, 'pdf-office-singleton');
  const headers = new Headers(request.headers);
  const sidecarKey = String(env.PDF_TO_OFFICE_API_KEY || '').trim();
  if (sidecarKey) {
    headers.set('Authorization', `Bearer ${sidecarKey}`);
  } else {
    headers.delete('Authorization');
  }

  const targetUrl = new URL(request.url);
  targetUrl.pathname = '/convert/pdf-to-office';

  return stub.fetch(
    new Request(targetUrl.toString(), {
      method: request.method,
      headers,
      body: request.body,
    })
  );
}

export async function verifyMetaSignature(rawBodyText, signatureHeader, appSecret) {
  if (!signatureHeader?.startsWith('sha256=') || !appSecret) return false;
  const expectedHex = signatureHeader.slice('sha256='.length).trim().toLowerCase();

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(appSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBodyText));
  const actualHex = [...new Uint8Array(sigBuf)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return timingSafeHexEqual(actualHex, expectedHex);
}

export async function handleWhatsAppWebhook(request, env, db) {
  if (request.method === 'GET') {
    return new Response('OK', { status: 200 });
  }

  const rawBody = await request.text();
  const form = new URLSearchParams(rawBody);
  const params = Object.fromEntries(form.entries());

  const sigHeader = request.headers.get('X-Twilio-Signature');
  const webhookUrl = env.TWILIO_WEBHOOK_URL || request.url;
  const valid = await verifyTwilioSignature(
    webhookUrl,
    params,
    sigHeader,
    env.TWILIO_AUTH_TOKEN
  );
  if (!valid) {
    return new Response('Invalid signature', { status: 401 });
  }

  const messageSid = params.MessageSid || params.SmsSid;
  const messageStatus = params.MessageStatus || params.SmsStatus;
  const errDetail = params.ErrorMessage || params.ErrorCode || null;

  if (messageSid && messageStatus) {
    await db.query(
      `UPDATE envelope_notifications
          SET status = $2,
              error_detail = COALESCE($3, error_detail),
              updated_at = NOW()
        WHERE provider_message_id = $1`,
      [messageSid, messageStatus, errDetail]
    );
  }

  const text = String(params.Body || '').trim().toUpperCase();
  const fromE164 = normalizeE164(params.From);
  if (fromE164 && ['STOP', 'UNSUBSCRIBE', 'OPT OUT', 'OPTOUT'].includes(text)) {
    await db.query(
      `UPDATE envelope_recipients
          SET whatsapp_opt_in = FALSE,
              whatsapp_opted_out_at = COALESCE(whatsapp_opted_out_at, NOW())
        WHERE phone_e164 = $1`,
      [fromE164]
    );
  }

  return new Response('<Response></Response>', {
    status: 200,
    headers: { 'Content-Type': 'text/xml' },
  });
}

async function recordEnvelopeNotification(db, {
  envelopeId,
  recipientId = null,
  channel,
  eventType,
  recipient,
  providerMessageId = null,
  status = 'queued',
  errorDetail = null,
}) {
  if (!envelopeId || !channel || !eventType || !recipient) return null;
  if (providerMessageId) {
    const res = await db.query(
      `INSERT INTO envelope_notifications (
         envelope_id, recipient_id, channel, event_type, recipient,
         provider_message_id, status, error_detail
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (provider_message_id) DO NOTHING
       RETURNING id, provider_message_id, status`,
      [envelopeId, recipientId, channel, eventType, recipient, providerMessageId, status, errorDetail]
    );
    return res.rows[0] || null;
  }
  const res = await db.query(
    `INSERT INTO envelope_notifications (
       envelope_id, recipient_id, channel, event_type, recipient,
       provider_message_id, status, error_detail
     )
     VALUES ($1, $2, $3, $4, $5, NULL, $6, $7)
     RETURNING id, provider_message_id, status`,
    [envelopeId, recipientId, channel, eventType, recipient, status, errorDetail]
  );
  return res.rows[0] || null;
}

async function dispatchEnvelopeWhatsApp(env, db, {
  envelopeId,
  recipientId,
  recipientName,
  phoneE164,
  whatsappOptIn,
  eventType,
  templateName,
  parameters,
  languageCode = 'en',
}) {
  const normalizedPhone = normalizeE164(phoneE164);
  if (!normalizedPhone) return { skipped: 'no_phone' };

  if (!whatsappOptIn) {
    await recordEnvelopeNotification(db, {
      envelopeId,
      recipientId,
      channel: 'whatsapp',
      eventType,
      recipient: normalizedPhone,
      status: 'opted_out',
      errorDetail: 'Recipient has not opted in to WhatsApp notifications',
    }).catch(() => {});
    return { skipped: 'opted_out' };
  }

  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || (!env.TWILIO_WHATSAPP_FROM && !env.TWILIO_MESSAGING_SERVICE_SID)) {
    return { skipped: 'not_configured' };
  }

  try {
    const { wamid } = await sendEnvelopeWhatsAppTemplate(env, {
      toE164: normalizedPhone,
      templateName,
      languageCode,
      parameters,
    });
    await recordEnvelopeNotification(db, {
      envelopeId,
      recipientId,
      channel: 'whatsapp',
      eventType,
      recipient: normalizedPhone,
      providerMessageId: wamid,
      status: 'sent',
    });
    return { sent: true, wamid };
  } catch (err) {
    const errMsg = err?.message || 'WhatsApp dispatch failed';
    await recordEnvelopeNotification(db, {
      envelopeId,
      recipientId,
      channel: 'whatsapp',
      eventType,
      recipient: normalizedPhone,
      status: 'failed',
      errorDetail: errMsg,
    }).catch(() => {});
    console.error(`WhatsApp ${eventType} error for ${recipientName || normalizedPhone}:`, err);
    return { failed: true, error: errMsg };
  }
}

async function sha256Hex(value) {
  const bytes =
    value instanceof Uint8Array
      ? value
      : new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function verifyYocoSignature(rawBody, headers, secret) {
  const webhookId = headers.get('webhook-id');
  const webhookTimestamp = headers.get('webhook-timestamp');
  const webhookSignature = headers.get('webhook-signature');

  if (!rawBody || !webhookId || !webhookTimestamp || !webhookSignature || !secret) {
    return false;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const tsSec = Number(webhookTimestamp);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) {
    return false;
  }

  try {
    const base64Secret = secret.startsWith('whsec_') ? secret.slice(6) : secret;
    const decoded = atob(base64Secret);
    const secretBytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) {
      secretBytes[i] = decoded.charCodeAt(i);
    }

    const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
    const encoder = new TextEncoder();

    const key = await crypto.subtle.importKey(
      'raw',
      secretBytes,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );

    const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(signedContent));
    const computedBytes = new Uint8Array(sigBuffer);
    let binary = '';
    for (let i = 0; i < computedBytes.length; i++) {
      binary += String.fromCharCode(computedBytes[i]);
    }
    const computedBase64 = btoa(binary);

    const candidates = webhookSignature.split(/\s+/);
    for (const candidate of candidates) {
      const commaIdx = candidate.indexOf(',');
      if (commaIdx === -1) continue;
      const version = candidate.slice(0, commaIdx);
      const sig = candidate.slice(commaIdx + 1);
      if (version === 'v1' && sig && timingSafeEqual(computedBase64, sig)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isAllowedOrigin(origin, allowedList) {
  if (!origin) return false;
  if (allowedList.includes(origin)) return true;
  if (origin.startsWith('chrome-extension://')) return true;
  return false;
}

function buildServiceUrl(baseUrl, path) {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const normalizedPath = path.replace(/^\/+/, '');
  return new URL(normalizedPath, normalizedBase).toString();
}

function isBlockedProxyHostname(hostname) {
  const host = (hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true;
  }

  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = ipv4Match.slice(1).map(Number);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
  }

  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
    return true;
  }

  return false;
}

function startsWithPdfHeader(bytes) {
  return (
    bytes &&
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

function decodeBase64Pdf(base64Input) {
  if (typeof base64Input !== 'string' || !base64Input.trim()) return null;
  const cleaned = base64Input.includes(',')
    ? base64Input.slice(base64Input.indexOf(',') + 1)
    : base64Input;
  const binary = atob(cleaned.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function evaluateProSubscription(row) {
  if (!row) return false;
  const status = String(row.status || '').toLowerCase();
  const isEntitledStatus = status === 'active' || status === 'cancelled' || status === 'canceled';
  if (!isEntitledStatus) return false;
  const isProPlan = Boolean(row.plan_type?.toLowerCase().includes('pro'));
  if (!isProPlan) return false;

  if (!row.current_period_end) return status === 'active';
  const periodEndMs = new Date(row.current_period_end).getTime();
  if (Number.isNaN(periodEndMs)) return false;
  return periodEndMs > Date.now();
}

async function requireJwtPayload(c, env) {
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { errorResponse: c.json({ error: 'Missing authorization header', code: 'AUTH_REQUIRED' }, 401) };
  }
  try {
    const token = authHeader.replace('Bearer ', '').trim();
    const payload = await verify(token, env.JWT_SECRET, 'HS256');
    return { payload };
  } catch {
    return { errorResponse: c.json({ error: 'Invalid or expired session.', code: 'INVALID_TOKEN' }, 401) };
  }
}

async function getDb(env) {
  const client = new Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  return client;
}

async function isActiveProUser(env, userId) {
  let client;
  try {
    client = await getDb(env);
    const subRes = await client.query(
      `SELECT plan_type, status, current_period_end
       FROM subscriptions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [userId]
    );
    return evaluateProSubscription(subRes.rows[0]);
  } finally {
    if (client) await client.end().catch(() => {});
  }
}

async function ensureConsumedRedemptionTokensTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS consumed_redemption_tokens (
      jti TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      entitlement_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      consumed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function verifyAndConsumeRedemptionToken(
  client,
  env,
  userId,
  rawToken,
  allowedOperations
) {
  if (!rawToken || typeof rawToken !== 'string') return null;
  let claim;
  try {
    claim = await verify(rawToken.trim(), env.JWT_SECRET, 'HS256');
  } catch {
    return null;
  }

  if (claim?.purpose !== 'itemised_redemption') return null;
  if (String(claim?.userId) !== String(userId)) return null;
  if (!claim?.entitlementId || !claim?.jti) return null;
  if (!allowedOperations.has(normalizeOperation(claim?.operation))) return null;

  await ensureConsumedRedemptionTokensTable(client);
  const inserted = await client.query(
    `INSERT INTO consumed_redemption_tokens (jti, user_id, entitlement_id, operation)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (jti) DO NOTHING
     RETURNING jti`,
    [
      String(claim.jti),
      String(userId),
      String(claim.entitlementId),
      normalizeOperation(claim.operation),
    ]
  );

  if (inserted.rows.length === 0) return null;
  return claim;
}

async function releaseConsumedRedemptionToken(client, jti) {
  if (!jti) return;
  await client
    .query(`DELETE FROM consumed_redemption_tokens WHERE jti = $1`, [String(jti)])
    .catch(() => {});
}

async function enforceProRoute(c, featureCode, errorMessage) {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return { errorResponse };

  try {
    const isPro = await isActiveProUser(c.env, payload.userId);
    if (!isPro) {
      return {
        errorResponse: c.json(
          {
            error:
              errorMessage ||
              'InkPDF Pro subscription is required for this operation.',
            code: 'PRO_REQUIRED',
            feature: featureCode,
            plan: 'InkPDF Pro (ZAR)',
            amountZar: 150,
            checkoutEndpoint: '/api/create-checkout-session',
          },
          403
        ),
      };
    }
    return { payload };
  } catch {
    return {
      errorResponse: c.json({ error: 'Unable to verify subscription status.' }, 500),
    };
  }
}

async function parseUpstreamError(upstream, fallback) {
  try {
    const data = await upstream.clone().json();
    if (typeof data?.error === 'string' && data.error.trim()) {
      return data.error;
    }
  } catch {
    // non-JSON body
  }
  return `${fallback} (${upstream.status})`;
}

function generateSigningToken() {
  return `${crypto.randomUUID().replace(/-/g, '')}${crypto.randomUUID().replace(/-/g, '')}`;
}

function envelopePdfKey(envelopeId) {
  return `envelopes/${envelopeId}/final.pdf`;
}

function envelopeSourcePdfKey(envelopeId) {
  return `envelopes/${envelopeId}/source.pdf`;
}

function uint8ToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

async function storeEnvelopePdf(env, envelopeId, pdfBytes, meta = {}) {
  if (!env.ENVELOPES_BUCKET) return null;
  const key = envelopePdfKey(envelopeId);
  await env.ENVELOPES_BUCKET.put(key, pdfBytes, {
    httpMetadata: {
      contentType: 'application/pdf',
      cacheControl: 'private, no-store',
    },
    customMetadata: {
      envelopeId: String(envelopeId),
      ...meta,
    },
  });
  return key;
}

async function storeEnvelopeSourcePdf(env, envelopeId, pdfBytes, meta = {}) {
  if (!env.ENVELOPES_BUCKET) return null;
  const key = envelopeSourcePdfKey(envelopeId);
  await env.ENVELOPES_BUCKET.put(key, pdfBytes, {
    httpMetadata: {
      contentType: 'application/pdf',
      cacheControl: 'private, no-store',
    },
    customMetadata: {
      envelopeId: String(envelopeId),
      kind: 'source',
      ...meta,
    },
  });
  return key;
}

function parseDataUrlPng(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^data:image\/(png|jpeg|jpg);base64,(.+)$/i);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const bytes = decodeBase64Pdf(match[2]);
  return bytes ? { mime, bytes } : null;
}

function resolveFieldRect(field, placementOverride, page, imgDims) {
  const { width: pageW, height: pageH } = page.getSize();
  const boxW = Math.max(40, Number(placementOverride?.w ?? field?.w) || 160);
  const boxH = Math.max(24, Number(placementOverride?.h ?? field?.h) || 70);

  const coordSpace = placementOverride?.coord_space || field?.coord_space;
  const anchorRatio = placementOverride?.anchor_ratio || field?.anchor_ratio;
  const rawX = placementOverride?.x ?? field?.x;
  const rawY = placementOverride?.y ?? field?.y;

  let x;
  let y;

  if (coordSpace === 'pdf_bottom_left' && Number.isFinite(Number(rawX)) && Number.isFinite(Number(rawY))) {
    x = Number(rawX);
    y = Number(rawY);
  } else if (
    anchorRatio &&
    typeof anchorRatio.x === 'number' &&
    typeof anchorRatio.y === 'number'
  ) {
    x = anchorRatio.x * pageW - boxW / 2;
    y = (1 - anchorRatio.y) * pageH - boxH / 2;
  } else {
    x = Number(rawX) || 72;
    const topY = Number(rawY) || 100;
    y = pageH - topY - boxH;
  }

  x = Math.max(12, Math.min(pageW - boxW - 12, x));
  y = Math.max(12, Math.min(pageH - boxH - 12, y));

  if (!imgDims) {
    return { x, y, width: boxW, height: boxH, boxW, boxH };
  }

  const scale = Math.min(boxW / (imgDims.width || 1), boxH / (imgDims.height || 1));
  const drawW = imgDims.width * scale;
  const drawH = imgDims.height * scale;

  return {
    x: x + (boxW - drawW) / 2,
    y: y + (boxH - drawH) / 2,
    width: drawW,
    height: drawH,
    boxW,
    boxH,
  };
}

function findSchemaFieldForSubmission(fieldSchema, sub, fieldId, fieldKey) {
  const actorEmail = String(sub.meta?.actorEmail || '').trim().toLowerCase();
  const byIdAndEmail = fieldSchema.find(
    (f) =>
      f.id === fieldId &&
      f.recipient_email &&
      String(f.recipient_email).trim().toLowerCase() === actorEmail
  );
  if (byIdAndEmail) return byIdAndEmail;

  const byId = fieldSchema.find((f) => f.id === fieldId);
  if (byId) return byId;

  if (fieldKey === 'signature' || fieldId === 'signature') {
    const sigByEmail = fieldSchema.find(
      (f) =>
        f.type === 'signature' &&
        f.recipient_email &&
        String(f.recipient_email).trim().toLowerCase() === actorEmail
    );
    if (sigByEmail) return sigByEmail;
    return fieldSchema.find((f) => f.type === 'signature') || null;
  }

  return null;
}

function formatSastTimestamp(value) {
  const date = value instanceof Date ? value : new Date(value || Date.now());
  if (Number.isNaN(date.getTime())) return 'N/A';
  const formatted = new Intl.DateTimeFormat('en-ZA', {
    timeZone: 'Africa/Johannesburg',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
  return `${formatted} SAST (UTC+2)`;
}

function sanitizePdfText(value) {
  return String(value ?? '')
    .replace(/[\u2014\u2013]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function safeDrawText(page, text, options) {
  const clean = sanitizePdfText(text);
  if (!clean) return;
  try {
    page.drawText(clean, options);
  } catch {
    const asciiOnly = clean.replace(/[^\x20-\x7E]/g, '?');
    page.drawText(asciiOnly, options);
  }
}

async function buildFinalizedEnvelopePdf({
  sourceBytes,
  envelope,
  recipients,
  submissions,
  fallbackSignedBytes,
}) {
  const baseBytes =
    sourceBytes && startsWithPdfHeader(sourceBytes)
      ? sourceBytes
      : fallbackSignedBytes && startsWithPdfHeader(fallbackSignedBytes)
      ? fallbackSignedBytes
      : null;

  const pdfDoc = baseBytes
    ? await PDFDocument.load(baseBytes, { ignoreEncryption: true })
    : await PDFDocument.create();

  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const pages = pdfDoc.getPages();
  const fieldSchema = Array.isArray(envelope?.field_schema) ? envelope.field_schema : [];

  for (const sub of submissions) {
    const fieldValues = sub.fieldValues || {};
    const placementOverride = sub.meta?.placement || null;

    for (const [key, rawVal] of Object.entries(fieldValues)) {
      if (!rawVal) continue;
      const schemaField = findSchemaFieldForSubmission(fieldSchema, sub, key, key);
      const isSignature = schemaField?.type === 'signature' || key === 'signature';

      const targetPageNum =
        Number(
          (isSignature && placementOverride?.page) ||
            schemaField?.page ||
            1
        ) || 1;
      const pageIdx = Math.max(0, Math.min(pages.length - 1, targetPageNum - 1));
      const page = pages[pageIdx];
      if (!page) continue;

      if (isSignature) {
        const parsedImg = parseDataUrlPng(rawVal);
        if (!parsedImg) continue;
        const embedded =
          parsedImg.mime === 'png'
            ? await pdfDoc.embedPng(parsedImg.bytes)
            : await pdfDoc.embedJpg(parsedImg.bytes);
        const rect = resolveFieldRect(schemaField, placementOverride, page, {
          width: embedded.width,
          height: embedded.height,
        });
        page.drawImage(embedded, {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
        });
      } else if (typeof rawVal === 'string' && !rawVal.startsWith('data:image/')) {
        const rect = resolveFieldRect(schemaField, null, page, null);
        page.drawText(`${schemaField?.label || key}: ${rawVal}`, {
          x: rect.x,
          y: rect.y,
          size: Number(schemaField?.fontSize) || 10,
          font,
          color: rgb(0.1, 0.12, 0.25),
        });
      }
    }
  }

  const certPage = pdfDoc.addPage([595.28, 841.89]); // A4
  let y = 790;
  safeDrawText(certPage, 'InkPDF Completion & Integrity Certificate (ECT Act s 13(3))', {
    x: 48,
    y,
    size: 14,
    font: fontBold,
    color: rgb(0.11, 0.14, 0.35),
  });
  y -= 28;

  const originalHash = envelope?.doc_hash || 'N/A';
  const lines = [
    `Envelope ID: ${envelope?.id || ''}`,
    `Title: ${envelope?.title || 'Untitled Envelope'}`,
    `Completed At: ${formatSastTimestamp(new Date())}`,
    `Original Document SHA-256: ${originalHash}`,
    `Source PDF Attached: ${sourceBytes ? `Yes (envelopes/${envelope?.id}/source.pdf)` : 'No (legacy envelope)'}`,
  ];
  const precomputedFinalHash = await sha256Hex(await pdfDoc.save());
  const fullLines = [
    ...lines,
    `Finalized Document SHA-256: ${precomputedFinalHash}`,
  ];
  for (const line of fullLines) {
    safeDrawText(certPage, line, { x: 48, y, size: 10, font, color: rgb(0.15, 0.18, 0.24) });
    y -= 18;
  }

  y -= 10;
  safeDrawText(certPage, 'Signatories & Audit Trail', {
    x: 48,
    y,
    size: 12,
    font: fontBold,
    color: rgb(0.11, 0.14, 0.35),
  });
  y -= 20;

  for (const r of recipients) {
    const sub = submissions.find((s) => s.recipientId === r.id);
    const meta = sub?.meta || {};
    const signedAtSast = r.signed_at ? formatSastTimestamp(r.signed_at) : 'N/A';
    const summary = `${r.routing_order}. ${r.name || r.email} <${r.email}> - ${r.status} @ ${signedAtSast}`;
    safeDrawText(certPage, summary, { x: 48, y, size: 9.5, font, color: rgb(0.12, 0.15, 0.2) });
    y -= 15;
    if (meta.ip || meta.country) {
      safeDrawText(certPage, `    IP: ${meta.ip || 'N/A'} | Country: ${meta.country || 'N/A'}`, {
        x: 48,
        y,
        size: 8.5,
        font,
        color: rgb(0.4, 0.45, 0.52),
      });
      y -= 16;
    }
    if (y < 72) break;
  }

  const finalBytes = new Uint8Array(await pdfDoc.save());
  const finalHash = await sha256Hex(finalBytes);
  return { finalBytes, finalHash };
}

// Meta WhatsApp Cloud API Webhook (verification challenge + signature-verified statuses/opt-outs)
app.on(['GET', 'POST'], '/api/webhooks/whatsapp', async (c) => {
  let client;
  try {
    client = await getDb(c.env);
    const dbAdapter = { query: (text, params) => client.query(text, params) };
    return await handleWhatsAppWebhook(c.req.raw, c.env, dbAdapter);
  } catch (err) {
    console.error('WhatsApp webhook error:', err);
    return c.json({ error: 'Failed to process WhatsApp webhook' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

async function findOrCreateOAuthUser(client, { email, provider, providerSub }) {
  const normalizedEmail = email?.toLowerCase().trim();

  if (providerSub) {
    const bySub = await client.query(
      'SELECT id, email FROM users WHERE auth_provider = $1 AND provider_sub = $2 LIMIT 1',
      [provider, providerSub]
    );
    if (bySub.rows.length > 0) return bySub.rows[0];
  }

  if (normalizedEmail) {
    const byEmail = await client.query(
      'SELECT id, email FROM users WHERE LOWER(email) = $1 LIMIT 1',
      [normalizedEmail]
    );
    if (byEmail.rows.length > 0) {
      await client.query(
        'UPDATE users SET auth_provider = COALESCE(auth_provider, $1), provider_sub = COALESCE(provider_sub, $2) WHERE id = $3',
        [provider, providerSub || null, byEmail.rows[0].id]
      );
      return byEmail.rows[0];
    }

    const inserted = await client.query(
      'INSERT INTO users (email, password_hash, auth_provider, provider_sub) VALUES ($1, NULL, $2, $3) RETURNING id, email',
      [normalizedEmail, provider, providerSub || null]
    );
    return inserted.rows[0];
  }

  throw new Error('Provider did not supply a verified email address.');
}

// Remote PDF Proxy Route
app.get('/api/proxy-pdf', async (c) => {
  const rawTarget = c.req.query('url');
  if (!rawTarget) {
    return c.json({ error: 'Missing url query parameter' }, 400);
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(rawTarget);
  } catch {
    return c.json({ error: 'Invalid target URL' }, 400);
  }

  if (!['http:', 'https:'].includes(parsedTarget.protocol)) {
    return c.json({ error: 'Only HTTP/HTTPS URLs are allowed' }, 400);
  }

  if (isBlockedProxyHostname(parsedTarget.hostname)) {
    return c.json({ error: 'Target hostname is not permitted' }, 403);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), PROXY_FETCH_TIMEOUT_MS);

  try {
    const upstreamRes = await fetch(parsedTarget.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'application/pdf,*/*;q=0.8',
        'User-Agent': 'InkPDF-Proxy/1.0 (+https://inkpdf.co)',
      },
    });

    clearTimeout(timeoutId);

    if (!upstreamRes.ok) {
      return c.json({ error: `Upstream returned ${upstreamRes.status}` }, 502);
    }

    const declaredLength = Number(upstreamRes.headers.get('content-length') || 0);
    if (declaredLength > MAX_PROXY_PDF_BYTES) {
      return c.json(
        { error: `PDF exceeds maximum allowed size of ${MAX_PROXY_PDF_BYTES / (1024 * 1024)} MB` },
        413
      );
    }

    const reader = upstreamRes.body?.getReader();
    if (!reader) {
      return c.json({ error: 'Empty upstream body' }, 502);
    }

    const chunks = [];
    let totalBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_PROXY_PDF_BYTES) {
        await reader.cancel();
        return c.json(
          { error: `PDF exceeds maximum allowed size of ${MAX_PROXY_PDF_BYTES / (1024 * 1024)} MB` },
          413
        );
      }
      chunks.push(value);
    }

    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    const looksLikePdf =
      contentType.includes('application/pdf') ||
      parsedTarget.pathname.toLowerCase().endsWith('.pdf') ||
      startsWithPdfHeader(combined);

    if (!looksLikePdf || !startsWithPdfHeader(combined)) {
      return c.json({ error: 'Target resource is not a valid PDF' }, 415);
    }

    return new Response(combined, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(combined.byteLength),
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    clearTimeout(timeoutId);
    const isTimeout = err?.name === 'AbortError';
    return c.json(
      { error: isTimeout ? 'Upstream PDF request timed out' : 'Failed to proxy PDF' },
      isTimeout ? 504 : 502
    );
  }
});

// Tier 2 Format Conversion: Web Page URL -> PDF
app.post('/api/convert/url-to-pdf', async (c) => {
  
	  // Inside your router / fetch handler for POST /api/convert/url-to-pdf
	if (url.pathname === "/api/convert/url-to-pdf" && request.method === "POST") {
	  // 1. CORS headers helper ready (so 503 still includes Access-Control-Allow-Origin)
	  // 2. Auth / JWT check (keep rejected requests as 401)

	  // 3. PAUSE GUARD — right here, BEFORE billing/credits and BEFORE calling the renderer
	  if (env.ENABLE_URL_CONVERSIONS !== "true") {
		return new Response(
		  JSON.stringify({
			error: "Web conversion is temporarily unavailable while we upgrade our renderer.",
			code: "FEATURE_PAUSED",
		  }),
		  {
			status: 503,
			headers: {
			  "Content-Type": "application/json",
			  "Cache-Control": "no-store",
			  "Access-Control-Allow-Origin": "https://inkpdf.co",
			  "Access-Control-Allow-Credentials": "true",
			},
		  }
		);
	  }

	  // 4. Credit / quota check & deduction
	  // 5. fetch(rendererUrl, ...)
	}
  
  const { errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  let body = {};
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON request body' }, 400);
  }

  const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
  if (!rawUrl) {
    return c.json({ error: 'Missing url field' }, 400);
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(rawUrl);
  } catch {
    return c.json({ error: 'Invalid target URL' }, 400);
  }

  if (!['http:', 'https:'].includes(parsedTarget.protocol)) {
    return c.json({ error: 'Only HTTP/HTTPS URLs are supported' }, 400);
  }

  if (isBlockedProxyHostname(parsedTarget.hostname)) {
    return c.json({ error: 'Target hostname is not permitted' }, 403);
  }

  const rendererUrl = c.env.RENDERER_URL || c.env.CONVERTER_SERVICE_URL;
  if (!rendererUrl) {
    return c.json(
      { error: 'Web-to-PDF conversion engine is not configured (missing RENDERER_URL).' },
      501
    );
  }

  const targetUrl = parsedTarget.toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (c.env.RENDERER_API_KEY) {
      headers['x-renderer-key'] = c.env.RENDERER_API_KEY;
    }

    const upstream = await fetch(rendererUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        url: targetUrl,
        waitUntil: 'domcontentloaded',
        timeoutMs: 20_000,
      }),
      signal: controller.signal,
    });

    if (!upstream.ok) {
      const detail = (await upstream.text().catch(() => '')).slice(0, 200);
      console.error('url-to-pdf upstream error', {
        status: upstream.status,
        cfRay: upstream.headers.get('cf-ray'),
        detail,
      });
      return c.json(
        {
          error: 'Web page renderer failed',
          code: 'RENDERER_UPSTREAM_ERROR',
          upstreamStatus: upstream.status,
        },
        upstream.status === 504 ? 504 : 502
      );
    }

    const pdfBytes = await upstream.arrayBuffer();
    const bytes = new Uint8Array(pdfBytes);
    if (bytes.byteLength > MAX_CONVERT_FILE_BYTES) {
      return c.json({ error: 'Generated PDF exceeds 25 MB limit' }, 413);
    }
    if (!startsWithPdfHeader(bytes)) {
      return c.json({ error: 'Renderer did not return a valid PDF' }, 502);
    }

    return new Response(pdfBytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    console.error('url-to-pdf exception', { isTimeout, message: err?.message });
    return c.json(
      {
        error: isTimeout ? 'Web page render timed out' : 'Web page renderer unavailable',
        code: isTimeout ? 'RENDERER_TIMEOUT' : 'RENDERER_UNAVAILABLE',
      },
      isTimeout ? 504 : 502
    );
  } finally {
    clearTimeout(timer);
  }
});

// Tier 2 Format Conversion: PDF -> Word / Excel / PowerPoint (Pro OR valid single-use R19.99 redemptionToken)
const OFFICE_MIME = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function hasZipMagic(bytes) {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

function hasPdfMagic(bytes) {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46
  );
}

app.post('/api/convert/pdf-to-office', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  const isPro = await isActiveProUser(c.env, payload.userId);
  const headerToken = c.req.header('X-Redemption-Token') || '';

  const incoming = await c.req.parseBody();
  const file = incoming.file;
  const targetFormat = String(incoming.targetFormat || 'docx').toLowerCase();
  const bodyToken = typeof incoming.redemptionToken === 'string' ? incoming.redemptionToken : '';
  const redemptionToken = (headerToken || bodyToken).trim();

  let consumedClaim = null;
  if (!isPro) {
    let client;
    try {
      client = await getDb(c.env);
      await client.query('BEGIN');
      consumedClaim = await verifyAndConsumeRedemptionToken(
        client,
        c.env,
        payload.userId,
        redemptionToken,
        new Set(['pdf_to_office'])
      );
      await client.query('COMMIT');
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      console.error('Redemption token check error:', err);
      return c.json({ error: 'Unable to verify download entitlement.' }, 500);
    } finally {
      if (client) await client.end().catch(() => {});
    }

    if (!consumedClaim) {
      return c.json(
        {
          error: 'InkPDF Pro subscription or a valid single-use R19.99 download token is required.',
          code: 'ITEMISED_PAYMENT_REQUIRED',
          operation: 'pdf_to_office',
          amountCents: ITEMISED_PRICE_CENTS,
          currency: 'ZAR',
        },
        402
      );
    }
  }

  const refundConsumedToken = async () => {
    if (!consumedClaim?.jti) return;
    let client;
    try {
      client = await getDb(c.env);
      await releaseConsumedRedemptionToken(client, consumedClaim.jti);
    } finally {
      if (client) await client.end().catch(() => {});
    }
  };

  if (!file || typeof file.arrayBuffer !== 'function') {
    await refundConsumedToken();
    return c.json({ error: 'Missing PDF file upload' }, 400);
  }
  if (!OFFICE_MIME[targetFormat]) {
    await refundConsumedToken();
    return c.json({ error: 'Unsupported targetFormat' }, 400);
  }
  if (typeof file.size === 'number' && file.size > MAX_CONVERT_FILE_BYTES) {
    await refundConsumedToken();
    return c.json({ error: 'PDF exceeds 25 MB limit' }, 413);
  }

  const rawBytes = new Uint8Array(await file.arrayBuffer());
  if (rawBytes.byteLength > MAX_CONVERT_FILE_BYTES) {
    await refundConsumedToken();
    return c.json({ error: 'PDF exceeds 25 MB limit' }, 413);
  }
  if (!startsWithPdfHeader(rawBytes)) {
    await refundConsumedToken();
    return c.json({ error: 'Uploaded file is not a valid PDF' }, 415);
  }

  const forwardForm = new FormData();
  forwardForm.append(
    'file',
    new Blob([rawBytes], { type: 'application/pdf' }),
    file.name || 'document.pdf'
  );
  forwardForm.append('targetFormat', targetFormat);

  const forwardReq = new Request(c.req.url, {
    method: 'POST',
    body: forwardForm,
  });

  let upstream;
  try {
    upstream = await forwardToPdfOffice(forwardReq, c.env);
  } catch (err) {
    await refundConsumedToken();
    return c.json(
      {
        error: 'Failed to reach PDF-to-Office container',
        detail: String(err?.message || err).slice(0, 300),
      },
      502
    );
  }

  if (!upstream.ok) {
    await refundConsumedToken();
    const detail = await upstream.text().catch(() => '');
    return c.json(
      {
        error: 'Container conversion failed',
        status: upstream.status,
        detail: detail.slice(0, 500),
      },
      502
    );
  }

  const buf = new Uint8Array(await upstream.arrayBuffer());
  if (hasPdfMagic(buf)) {
    await refundConsumedToken();
    return c.json(
      { error: 'Upstream returned PDF bytes instead of an Office archive' },
      502
    );
  }
  if (!hasZipMagic(buf)) {
    await refundConsumedToken();
    return c.json(
      { error: 'Upstream returned invalid/corrupted OOXML bytes' },
      502
    );
  }

  const baseName = String(file.name || 'converted').replace(/\.pdf$/i, '');
  return new Response(buf, {
    status: 200,
    headers: {
      'Content-Type': OFFICE_MIME[targetFormat],
      'Content-Disposition': `attachment; filename="${baseName}.${targetFormat}"`,
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

// Tier 3 In-Document Text & Image Editing
app.post('/api/edit/apply', async (c) => {
  const { errorResponse } = await enforceProRoute(
    c,
    'in_doc_edit',
    'InkPDF Pro subscription is required for in-document text and image editing.'
  );
  if (errorResponse) return errorResponse;

  if (!c.env.CONVERTER_SERVICE_URL) {
    return c.json(
      { error: 'In-document editing engine is not configured (missing CONVERTER_SERVICE_URL).' },
      501
    );
  }

  let formData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json({ error: 'Expected multipart/form-data payload' }, 400);
  }

  const file = formData.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') {
    return c.json({ error: 'Missing PDF file in form data' }, 400);
  }

  if (typeof file.size === 'number' && file.size > MAX_CONVERT_FILE_BYTES) {
    return c.json({ error: 'PDF exceeds 25 MB limit' }, 413);
  }

  const rawBytes = new Uint8Array(await file.arrayBuffer());
  if (rawBytes.byteLength > MAX_CONVERT_FILE_BYTES) {
    return c.json({ error: 'PDF exceeds 25 MB limit' }, 413);
  }
  if (!startsWithPdfHeader(rawBytes)) {
    return c.json({ error: 'Uploaded file is not a valid PDF' }, 415);
  }

  const textEdits = String(formData.get('textEdits') || '{}');
  const imageReplacements = String(formData.get('imageReplacements') || '{}');

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CONVERT_TIMEOUT_MS);

  try {
    const forwardForm = new FormData();
    forwardForm.append(
      'file',
      new Blob([rawBytes], { type: 'application/pdf' }),
      file.name || 'document.pdf'
    );
    forwardForm.append('textEdits', textEdits);
    forwardForm.append('imageReplacements', imageReplacements);

    for (const entry of formData.getAll('images')) {
      if (entry && typeof entry.arrayBuffer === 'function') {
        const imgBytes = new Uint8Array(await entry.arrayBuffer());
        forwardForm.append(
          'images',
          new Blob([imgBytes], { type: entry.type || 'application/octet-stream' }),
          entry.name || 'image'
        );
      }
    }

    const headers = {};
    if (c.env.CONVERTER_API_KEY) {
      headers.Authorization = `Bearer ${c.env.CONVERTER_API_KEY}`;
    }

    const upstream = await fetch(
      buildServiceUrl(c.env.CONVERTER_SERVICE_URL, '/edit/apply'),
      {
        method: 'POST',
        headers,
        body: forwardForm,
        signal: controller.signal,
      }
    );

    clearTimeout(timeoutId);

    if (!upstream.ok) {
      return c.json(
        { error: await parseUpstreamError(upstream, 'Edit service failed') },
        502
      );
    }

    const editedBytes = new Uint8Array(await upstream.arrayBuffer());
    if (!startsWithPdfHeader(editedBytes)) {
      return c.json({ error: 'Edit service did not return a valid PDF' }, 502);
    }

    return new Response(editedBytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(editedBytes.byteLength),
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    clearTimeout(timeoutId);
    const isTimeout = err?.name === 'AbortError';
    return c.json(
      { error: isTimeout ? 'In-document edit timed out' : 'Failed to apply in-document edits' },
      isTimeout ? 504 : 502
    );
  }
});

// Tier 3 Redaction
app.post('/api/redact/flatten', async (c) => {
  const { errorResponse } = await enforceProRoute(
    c,
    'burn_in_redact',
    'InkPDF Pro subscription is required for server-side permanent redaction flattening.'
  );
  if (errorResponse) return errorResponse;

  if (!c.env.CONVERTER_SERVICE_URL) {
    return c.json(
      { error: 'Redaction flattening engine is not configured (missing CONVERTER_SERVICE_URL).' },
      501
    );
  }

  let formData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json({ error: 'Expected multipart/form-data payload' }, 400);
  }

  const file = formData.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') {
    return c.json({ error: 'Missing PDF file in form data' }, 400);
  }

  if (typeof file.size === 'number' && file.size > MAX_CONVERT_FILE_BYTES) {
    return c.json({ error: 'PDF exceeds 25 MB limit' }, 413);
  }

  const rawBytes = new Uint8Array(await file.arrayBuffer());
  if (rawBytes.byteLength > MAX_CONVERT_FILE_BYTES) {
    return c.json({ error: 'PDF exceeds 25 MB limit' }, 413);
  }
  if (!startsWithPdfHeader(rawBytes)) {
    return c.json({ error: 'Uploaded file is not a valid PDF' }, 415);
  }

  const redactionsRaw = String(formData.get('redactions') || '{}');
  const stripMetadata = String(formData.get('stripMetadata') || 'true');
  const dpi = String(formData.get('dpi') || '180');

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CONVERT_TIMEOUT_MS);

  try {
    const forwardForm = new FormData();
    forwardForm.append(
      'file',
      new Blob([rawBytes], { type: 'application/pdf' }),
      file.name || 'document.pdf'
    );
    forwardForm.append('redactions', redactionsRaw);
    forwardForm.append('stripMetadata', stripMetadata);
    forwardForm.append('dpi', dpi);

    const headers = {};
    if (c.env.CONVERTER_API_KEY) {
      headers.Authorization = `Bearer ${c.env.CONVERTER_API_KEY}`;
    }

    const upstream = await fetch(
      buildServiceUrl(c.env.CONVERTER_SERVICE_URL, '/redact/flatten'),
      {
        method: 'POST',
        headers,
        body: forwardForm,
        signal: controller.signal,
      }
    );

    clearTimeout(timeoutId);

    if (!upstream.ok) {
      return c.json(
        { error: await parseUpstreamError(upstream, 'Redaction service failed') },
        502
      );
    }

    const flattenedBytes = new Uint8Array(await upstream.arrayBuffer());
    if (!startsWithPdfHeader(flattenedBytes)) {
      return c.json({ error: 'Redaction service did not return a valid PDF' }, 502);
    }

    return new Response(flattenedBytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(flattenedBytes.byteLength),
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    clearTimeout(timeoutId);
    const isTimeout = err?.name === 'AbortError';
    return c.json(
      { error: isTimeout ? 'Redaction flattening timed out' : 'Failed to flatten redacted PDF' },
      isTimeout ? 504 : 502
    );
  }
});

// Tier 6 Multi-Signer Envelope Creation, Status Inbox & Magic-Link Signing Routes
app.get('/api/envelopes', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  const rawStatus = String(c.req.query('status') || '').trim();
  const allowedStatuses = new Set(['draft', 'sent', 'in_progress', 'completed', 'expired']);
  const statuses = rawStatus
    ? rawStatus.split(',').map((s) => s.trim()).filter((s) => allowedStatuses.has(s))
    : [];

  let client;
  try {
    client = await getDb(c.env);
    const params = [payload.userId];
    let whereStatus = '';
    if (statuses.length > 0) {
      params.push(statuses);
      whereStatus = 'AND e.status = ANY($2::text[])';
    }

    const res = await client.query(
      `SELECT e.id,
              e.title,
              e.doc_hash,
              e.source_pdf_key,
              e.signed_pdf_key,
              e.routing_mode,
              e.status,
              e.expires_at,
              e.created_at,
              e.updated_at,
              COALESCE(
                json_agg(
                  json_build_object(
                    'id', r.id,
                    'name', r.name,
                    'email', r.email,
                    'role_name', r.role_name,
                    'routing_order', r.routing_order,
                    'status', r.status,
                    'signed_at', r.signed_at
                  ) ORDER BY r.routing_order, r.email
                ) FILTER (WHERE r.id IS NOT NULL),
                '[]'::json
              ) AS recipients
       FROM envelopes e
       LEFT JOIN envelope_recipients r ON r.envelope_id = e.id
       WHERE e.owner_id = $1 ${whereStatus}
       GROUP BY e.id
       ORDER BY e.updated_at DESC NULLS LAST, e.created_at DESC
       LIMIT 100`,
      params
    );

    return c.json({ envelopes: res.rows });
  } catch (err) {
    console.error('List envelopes error:', err);
    return c.json({ error: 'Failed to load envelopes' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

app.get('/api/envelopes/:id', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  const envelopeId = String(c.req.param('id') || '').trim();
  if (!envelopeId) return c.json({ error: 'Missing envelope id' }, 400);

  let client;
  try {
    client = await getDb(c.env);
    const envRes = await client.query(
      `SELECT id, title, doc_hash, source_pdf_key, signed_pdf_key, routing_mode, status, expires_at, created_at, updated_at
       FROM envelopes
       WHERE id = $1 AND owner_id = $2
       LIMIT 1`,
      [envelopeId, payload.userId]
    );
    if (envRes.rows.length === 0) {
      return c.json({ error: 'Envelope not found' }, 404);
    }

    const recRes = await client.query(
      `SELECT id, name, email, phone_e164, whatsapp_opt_in, whatsapp_opted_out_at,
              role_name, routing_order, status, sent_at, viewed_at, signed_at, declined_at
       FROM envelope_recipients
       WHERE envelope_id = $1
       ORDER BY routing_order, email`,
      [envelopeId]
    );

    const notifRes = await client.query(
      `SELECT id, recipient_id, channel, event_type, recipient, provider_message_id,
              status, error_detail, created_at, updated_at
       FROM envelope_notifications
       WHERE envelope_id = $1
       ORDER BY created_at DESC
       LIMIT 200`,
      [envelopeId]
    );

    const auditRes = await client.query(
      `SELECT id, recipient_id, event_type, meta, created_at
       FROM envelope_audit_events
       WHERE envelope_id = $1
       ORDER BY created_at ASC`,
      [envelopeId]
    );

    return c.json({
      envelope: envRes.rows[0],
      recipients: recRes.rows,
      notifications: notifRes.rows,
      auditEvents: auditRes.rows,
    });
  } catch (err) {
    console.error('Get envelope detail error:', err);
    return c.json({ error: 'Failed to load envelope details' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

app.get('/api/envelopes/:id/download', async (c) => {
  const envelopeId = String(c.req.param('id') || '').trim();
  if (!envelopeId) return c.json({ error: 'Missing envelope id' }, 400);

  if (!c.env.ENVELOPES_BUCKET) {
    return c.json({ error: 'Envelope PDF storage is not configured' }, 501);
  }

  let client;
  try {
    client = await getDb(c.env);

    const envRes = await client.query(
      `SELECT id, owner_id, title, status, doc_hash, signed_pdf_key
       FROM envelopes
       WHERE id = $1
       LIMIT 1`,
      [envelopeId]
    );
    if (envRes.rows.length === 0) {
      return c.json({ error: 'Envelope not found' }, 404);
    }
    const envelope = envRes.rows[0];

    let authorized = false;
    const authHeader = c.req.header('Authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const { payload, errorResponse } = await requireJwtPayload(c, c.env);
      if (errorResponse) return errorResponse;
      authorized = String(payload.userId) === String(envelope.owner_id);
    }

    if (!authorized) {
      const rawToken = String(c.req.query('token') || '').trim();
      if (rawToken) {
        const tokenHash = await sha256Hex(rawToken);
        const recRes = await client.query(
          `SELECT id
           FROM envelope_recipients
           WHERE envelope_id = $1
             AND (
               TRIM(access_token_hash) = $2
               OR TRIM(COALESCE(used_token_hash, '')) = $2
             )
           LIMIT 1`,
          [envelopeId, tokenHash]
        );
        authorized = recRes.rows.length > 0;
      }
    }

    if (!authorized) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const key = envelope.signed_pdf_key || envelopePdfKey(envelopeId);
    const obj = await c.env.ENVELOPES_BUCKET.get(key);
    if (!obj) {
      return c.json(
        { error: 'Finalized PDF is not available yet for this envelope' },
        404
      );
    }

    const safeTitle =
      String(envelope.title || 'envelope')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'envelope';

    return new Response(obj.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="Signed-${safeTitle}.pdf"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Envelope-Doc-Hash': envelope.doc_hash || '',
      },
    });
  } catch (err) {
    console.error('Download envelope PDF error:', err);
    return c.json({ error: 'Failed to download envelope PDF' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

app.post('/api/envelopes/:id/finalize-pdf', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  const envelopeId = String(c.req.param('id') || '').trim();
  if (!envelopeId) return c.json({ error: 'Missing envelope id' }, 400);

  if (!c.env.ENVELOPES_BUCKET) {
    return c.json({ error: 'Envelope PDF storage is not configured' }, 501);
  }

  let pdfBytes = null;
  let updateDocHash = false;

  const contentType = (c.req.header('Content-Type') || '').toLowerCase();
  try {
    if (contentType.includes('multipart/form-data')) {
      const formData = await c.req.formData();
      const file = formData.get('file');
      if (!file || typeof file.arrayBuffer !== 'function') {
        return c.json({ error: 'Missing file in form data' }, 400);
      }
      if (typeof file.size === 'number' && file.size > MAX_FINAL_PDF_BYTES) {
        return c.json({ error: 'PDF exceeds 15 MB limit' }, 413);
      }
      pdfBytes = new Uint8Array(await file.arrayBuffer());
      updateDocHash = String(formData.get('updateDocHash') || 'false') === 'true';
    } else if (contentType.includes('application/pdf')) {
      pdfBytes = new Uint8Array(await c.req.arrayBuffer());
    } else {
      const body = await c.req.json().catch(() => null);
      pdfBytes = decodeBase64Pdf(body?.pdfBase64 || body?.signedPdfBase64);
      updateDocHash = Boolean(body?.updateDocHash);
    }
  } catch {
    return c.json({ error: 'Invalid PDF payload' }, 400);
  }

  if (!pdfBytes || pdfBytes.byteLength === 0) {
    return c.json({ error: 'Missing PDF bytes' }, 400);
  }
  if (pdfBytes.byteLength > MAX_FINAL_PDF_BYTES) {
    return c.json({ error: 'PDF exceeds 15 MB limit' }, 413);
  }
  if (!startsWithPdfHeader(pdfBytes)) {
    return c.json({ error: 'Uploaded payload is not a valid PDF' }, 415);
  }

  let client;
  try {
    client = await getDb(c.env);
    const envRes = await client.query(
      `SELECT id, owner_id, doc_hash
       FROM envelopes
       WHERE id = $1 AND owner_id = $2
       LIMIT 1`,
      [envelopeId, payload.userId]
    );
    if (envRes.rows.length === 0) {
      return c.json({ error: 'Envelope not found' }, 404);
    }

    const finalHash = await sha256Hex(pdfBytes);
    const key = await storeEnvelopePdf(c.env, envelopeId, pdfBytes, {
      finalDocHash: finalHash,
    });

    await client.query(
      `UPDATE envelopes
       SET signed_pdf_key = $1,
           doc_hash = CASE WHEN $2 THEN $3 ELSE doc_hash END,
           updated_at = NOW()
       WHERE id = $4`,
      [key, updateDocHash, finalHash, envelopeId]
    );

    await client.query(
      `INSERT INTO envelope_audit_events (envelope_id, event_type, meta)
       VALUES ($1, 'envelope_pdf_finalized', $2::jsonb)`,
      [
        envelopeId,
        JSON.stringify({
          actorEmail: payload.email,
          storageKey: key,
          sizeBytes: pdfBytes.byteLength,
          finalDocHash: finalHash,
          previousDocHash: envRes.rows[0].doc_hash,
        }),
      ]
    );

    return c.json({
      ok: true,
      signed_pdf_key: key,
      final_doc_hash: finalHash,
      size_bytes: pdfBytes.byteLength,
    });
  } catch (err) {
    console.error('Finalize envelope PDF error:', err);
    return c.json({ error: 'Failed to store finalized PDF' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

app.post('/api/envelopes', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  let sourcePdfBytes = null;
  let title = '';
  let docHash = '';
  let routingMode = 'sequential';
  let expiresAt = null;
  let recipients = [];
  let fieldSchema = [];
  let senderNameInput = '';

  const reqCt = (c.req.header('Content-Type') || '').toLowerCase();
  if (reqCt.includes('multipart/form-data')) {
    const formData = await c.req.formData().catch(() => null);
    const file = formData?.get('file');
    const rawPayload = formData?.get('payload');
    let parsed = {};
    try {
      parsed = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : {};
    } catch {
      return c.json({ error: 'Invalid payload JSON in multipart form' }, 400);
    }

    title = String(parsed?.title || '').trim();
    docHash = String(parsed?.doc_hash || '').trim();
    routingMode = parsed?.routing_mode === 'parallel' ? 'parallel' : 'sequential';
    expiresAt = parsed?.expires_at ? new Date(parsed.expires_at) : null;
    recipients = Array.isArray(parsed?.recipients) ? parsed.recipients : [];
    fieldSchema = Array.isArray(parsed?.field_schema) ? parsed.field_schema : [];
    senderNameInput = String(parsed?.sender_name || '').trim();

    if (file && typeof file.arrayBuffer === 'function') {
      if (typeof file.size === 'number' && file.size > MAX_FINAL_PDF_BYTES) {
        return c.json({ error: 'Source PDF exceeds 15 MB limit' }, 413);
      }
      sourcePdfBytes = new Uint8Array(await file.arrayBuffer());
      if (sourcePdfBytes.byteLength > MAX_FINAL_PDF_BYTES) {
        return c.json({ error: 'Source PDF exceeds 15 MB limit' }, 413);
      }
      if (!startsWithPdfHeader(sourcePdfBytes)) {
        return c.json({ error: 'Uploaded source file is not a valid PDF' }, 415);
      }
      if (!docHash) docHash = await sha256Hex(sourcePdfBytes);
    }
  } else {
    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON request body' }, 400);
    }

    title = String(body?.title || '').trim();
    docHash = String(body?.doc_hash || '').trim();
    routingMode = body?.routing_mode === 'parallel' ? 'parallel' : 'sequential';
    expiresAt = body?.expires_at ? new Date(body.expires_at) : null;
    recipients = Array.isArray(body?.recipients) ? body.recipients : [];
    fieldSchema = Array.isArray(body?.field_schema) ? body.field_schema : [];
    senderNameInput = String(body?.sender_name || '').trim();
  }

  if (!title || !docHash) {
    return c.json({ error: 'title and doc_hash are required' }, 400);
  }

  const cleanRecipients = recipients
    .map((r, i) => ({
      name: String(r?.name || '').trim(),
      email: String(r?.email || '').trim().toLowerCase(),
      phone_e164: normalizeE164(r?.phone_e164 ?? r?.phone),
      whatsapp_opt_in: Boolean(r?.whatsapp_opt_in),
      role_name: String(r?.role_name || 'signer').trim() || 'signer',
      routing_order: Math.max(1, Number(r?.routing_order) || i + 1),
    }))
    .filter((r) => r.email);

  if (cleanRecipients.length < 2) {
    return c.json({ error: 'At least 2 recipients with valid emails are required' }, 400);
  }

  if (expiresAt && Number.isNaN(expiresAt.getTime())) {
    return c.json({ error: 'Invalid expires_at timestamp' }, 400);
  }

  let client;
  try {
    client = await getDb(c.env);
    const subRes = await client.query(
      `SELECT plan_type, status, current_period_end
       FROM subscriptions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [payload.userId]
    );
    if (!evaluateProSubscription(subRes.rows[0])) {
      return c.json(
        {
          error: 'InkPDF Pro subscription is required to create multi-signer envelopes.',
          code: 'PRO_REQUIRED',
        },
        403
      );
    }

    await client.query('BEGIN');
    const envRes = await client.query(
      `INSERT INTO envelopes (owner_id, title, doc_hash, routing_mode, status, expires_at, field_schema)
       VALUES ($1, $2, $3, $4, 'sent', $5, $6::jsonb)
       RETURNING id, title, status, routing_mode, expires_at, created_at`,
      [
        payload.userId,
        title,
        docHash,
        routingMode,
        expiresAt ? expiresAt.toISOString() : null,
        JSON.stringify(fieldSchema),
      ]
    );
    const envelope = envRes.rows[0];

    let sourcePdfKey = null;
    if (sourcePdfBytes && c.env.ENVELOPES_BUCKET) {
      sourcePdfKey = await storeEnvelopeSourcePdf(c.env, envelope.id, sourcePdfBytes, {
        sourceDocHash: docHash,
      });
      await client.query(
        `UPDATE envelopes SET source_pdf_key = $1 WHERE id = $2`,
        [sourcePdfKey, envelope.id]
      );
    }

    const appBaseUrl = (c.env.APP_BASE_URL || 'https://inkpdf.co').replace(/\/+$/, '');
    const senderName = senderNameInput || payload.name || payload.email;
    const senderCompany = c.env.SENDER_COMPANY || c.env.BRAND_COMPANY || 'InkPDF';
    const minOrder = cleanRecipients.reduce(
      (min, r) => Math.min(min, r.routing_order),
      Infinity
    );
    const insertedRecipients = [];

    for (const r of cleanRecipients) {
      const rawToken = generateSigningToken();
      const tokenHash = await sha256Hex(rawToken);
      const recRes = await client.query(
        `INSERT INTO envelope_recipients (
           envelope_id, name, email, phone_e164, whatsapp_opt_in,
           role_name, routing_order, access_token_hash, status, sent_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'sent', NOW())
         RETURNING id, name, email, phone_e164, whatsapp_opt_in, role_name, routing_order, status`,
        [
          envelope.id,
          r.name || r.email,
          r.email,
          r.phone_e164,
          r.whatsapp_opt_in,
          r.role_name,
          r.routing_order,
          tokenHash,
        ]
      );
      const rec = recRes.rows[0];
      const signUrl = `${appBaseUrl}/sign/${encodeURIComponent(rawToken)}`;

      await sendSigningInviteEmail({
        toEmail: r.email,
        recipientName: r.name || r.email,
        envelopeTitle: title,
        signUrl,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
        routingMode,
        senderName,
        senderCompany,
        replyTo: payload.email,
        logoUrl: c.env.BRAND_LOGO_URL || 'https://inkpdf.co/logo.png',
        isReminder: false,
        env: c.env,
      }).catch((err) => {
        console.error('Envelope invite email error:', err);
      });

      const isActiveTurn = routingMode !== 'sequential' || r.routing_order === minOrder;
      if (isActiveTurn && rec.phone_e164) {
        await dispatchEnvelopeWhatsApp(c.env, client, {
          envelopeId: envelope.id,
          recipientId: rec.id,
          recipientName: rec.name || rec.email,
          phoneE164: rec.phone_e164,
          whatsappOptIn: rec.whatsapp_opt_in,
          eventType: 'dispatched',
          templateName: c.env.WHATSAPP_TEMPLATE_DISPATCH || c.env.WHATSAPP_TEMPLATE_INVITE,
          languageCode: c.env.WHATSAPP_TEMPLATE_LANG || 'en',
          parameters: [rec.name || rec.email, title, senderCompany, signUrl],
        });
      }

      insertedRecipients.push(rec);
    }

    await client.query(
      `INSERT INTO envelope_audit_events (envelope_id, event_type, meta)
       VALUES ($1, 'envelope_sent', $2::jsonb)`,
      [
        envelope.id,
        JSON.stringify({
          actorEmail: payload.email,
          recipientCount: insertedRecipients.length,
          routingMode,
          sourcePdfKey,
        }),
      ]
    );

    await client.query('COMMIT');
    return c.json(
      { envelope: { ...envelope, source_pdf_key: sourcePdfKey, recipients: insertedRecipients } },
      201
    );
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Create envelope error:', err);
    return c.json({ error: 'Failed to create envelope' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

app.get('/api/envelopes/sign/:token/pdf', async (c) => {
  const token = String(c.req.param('token') || '').trim();
  if (!token) return c.json({ error: 'Missing signing token' }, 400);
  if (!c.env.ENVELOPES_BUCKET) {
    return c.json({ error: 'Envelope storage is not configured' }, 501);
  }

  let client;
  try {
    const tokenHash = await sha256Hex(token);
    client = await getDb(c.env);
    const res = await client.query(
      `SELECT r.status AS recipient_status,
              e.id AS envelope_id,
              e.title,
              e.status AS envelope_status,
              e.expires_at,
              e.source_pdf_key
       FROM envelope_recipients r
       JOIN envelopes e ON e.id = r.envelope_id
       WHERE TRIM(r.access_token_hash) = $1
       LIMIT 1`,
      [tokenHash]
    );
    if (res.rows.length === 0) return c.json({ error: 'Signing link not found' }, 404);
    const row = res.rows[0];
    if (row.envelope_status === 'expired' || (row.expires_at && new Date(row.expires_at) <= new Date())) {
      return c.json({ error: 'This signing link has expired' }, 410);
    }
    if (row.recipient_status === 'signed') {
      return c.json({ error: 'This signing link has already been used' }, 409);
    }

    const key = row.source_pdf_key || envelopeSourcePdfKey(row.envelope_id);
    const obj = await c.env.ENVELOPES_BUCKET.get(key);
    if (!obj) return c.json({ error: 'Source PDF not found for envelope' }, 404);

    return new Response(obj.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    console.error('Fetch envelope source PDF error:', err);
    return c.json({ error: 'Unable to load source PDF' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

app.get('/api/envelopes/sign/:token', async (c) => {
  const token = String(c.req.param('token') || '').trim();
  if (!token) return c.json({ error: 'Missing signing token' }, 400);

  let client;
  try {
    const tokenHash = await sha256Hex(token);
    client = await getDb(c.env);
    const res = await client.query(
      `SELECT r.id AS recipient_id,
              r.name,
              r.email,
              r.role_name,
              r.routing_order,
              r.status AS recipient_status,
              r.signed_at,
              (r.access_token_hash IS NULL AND r.used_token_hash IS NOT NULL) AS is_used_token,
              e.id AS envelope_id,
              e.title,
              e.doc_hash,
              e.source_pdf_key,
              e.signed_pdf_key,
              e.routing_mode,
              e.status AS envelope_status,
              e.expires_at,
              e.field_schema
       FROM envelope_recipients r
       JOIN envelopes e ON e.id = r.envelope_id
       WHERE TRIM(r.access_token_hash) = $1
          OR TRIM(COALESCE(r.used_token_hash, '')) = $1
       LIMIT 1`,
      [tokenHash]
    );
    if (res.rows.length === 0) {
      return c.json({ error: 'Signing link not found or already used', status: 'not_found' }, 404);
    }

    const row = res.rows[0];
    const isExpired =
      row.envelope_status === 'expired' ||
      (row.expires_at && new Date(row.expires_at) <= new Date());

    if (isExpired) {
      return c.json(
        {
          error: 'This signing link has expired.',
          status: 'expired',
          title: row.title,
          envelope_id: row.envelope_id,
          expires_at: row.expires_at,
          can_download: false,
        },
        410
      );
    }

    if (row.recipient_status === 'signed' || row.envelope_status === 'completed') {
      const stateStatus = row.envelope_status === 'completed' ? 'completed' : 'signed';
      let canDownload = false;
      if (stateStatus === 'completed' && c.env.ENVELOPES_BUCKET) {
        const finalKey = row.signed_pdf_key || envelopePdfKey(row.envelope_id);
        const headObj = await c.env.ENVELOPES_BUCKET.head(finalKey).catch(() => null);
        canDownload = Boolean(headObj);
      }

      return c.json(
        {
          error:
            stateStatus === 'completed'
              ? 'This document has been completed and finalized.'
              : 'This signing link has already been used.',
          status: stateStatus,
          title: row.title,
          envelope_id: row.envelope_id,
          signed_at: row.signed_at || null,
          can_download: canDownload,
        },
        409
      );
    }

    const { signed_pdf_key: _omitted, signed_at: _omittedSignedAt, ...signingSession } = row;
    return c.json({ signingSession });
  } catch (err) {
    console.error('Load signing session error:', err);
    return c.json({ error: 'Unable to load signing session' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

app.post('/api/envelopes/sign/:token/submit', async (c) => {
  const token = String(c.req.param('token') || '').trim();
  if (!token) return c.json({ error: 'Missing signing token' }, 400);

  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON request body' }, 400);
  }

  const fieldValues = body?.fieldValues && typeof body.fieldValues === 'object' ? body.fieldValues : {};
  const placement = body?.placement && typeof body.placement === 'object' ? body.placement : null;
  let signedPdfBytes = null;
  if (body?.signedPdfBase64) {
    try {
      signedPdfBytes = decodeBase64Pdf(body.signedPdfBase64);
    } catch {
      return c.json({ error: 'Invalid signedPdfBase64 payload' }, 400);
    }
    if (!signedPdfBytes || signedPdfBytes.byteLength > MAX_FINAL_PDF_BYTES || !startsWithPdfHeader(signedPdfBytes)) {
      return c.json({ error: 'signedPdfBase64 must be a valid PDF under 15 MB' }, 415);
    }
  }

  let client;
  let storedPdfKey = null;
  let envelopeCompleted = false;
  let envelopeId = null;

  try {
    const tokenHash = await sha256Hex(token);
    client = await getDb(c.env);
    await client.query('BEGIN');

    const recRes = await client.query(
      `SELECT r.id, r.envelope_id, r.email, r.name, r.status, r.routing_order, e.routing_mode
       FROM envelope_recipients r
       JOIN envelopes e ON e.id = r.envelope_id
       WHERE TRIM(r.access_token_hash) = $1
       FOR UPDATE`,
      [tokenHash]
    );
    if (recRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return c.json({ error: 'Invalid signing link' }, 404);
    }

    const rec = recRes.rows[0];
    envelopeId = rec.envelope_id;

    if (rec.status === 'signed') {
      await client.query('ROLLBACK');
      return c.json({ error: 'Signature already submitted' }, 409);
    }

    await client.query(
      `UPDATE envelope_recipients
       SET status = 'signed',
           signed_at = NOW(),
           used_token_hash = COALESCE(used_token_hash, access_token_hash),
           access_token_hash = NULL
       WHERE id = $1`,
      [rec.id]
    );

    const remainingRes = await client.query(
      `SELECT COUNT(*) AS remaining
       FROM envelope_recipients
       WHERE envelope_id = $1 AND status <> 'signed'`,
      [rec.envelope_id]
    );
    envelopeCompleted = Number(remainingRes.rows[0]?.remaining || 0) === 0;

    let storedPdfHash = null;
    if (signedPdfBytes && c.env.ENVELOPES_BUCKET) {
      storedPdfHash = await sha256Hex(signedPdfBytes);
      storedPdfKey = await storeEnvelopePdf(c.env, rec.envelope_id, signedPdfBytes, {
        finalDocHash: storedPdfHash,
      });
    }

    await client.query(
      `UPDATE envelopes
       SET status = $1,
           signed_pdf_key = COALESCE($2, signed_pdf_key),
           updated_at = NOW()
       WHERE id = $3`,
      [envelopeCompleted ? 'completed' : 'in_progress', storedPdfKey, rec.envelope_id]
    );

    await client.query(
      `INSERT INTO envelope_audit_events (envelope_id, recipient_id, event_type, meta)
       VALUES ($1, $2, 'recipient_signed', $3::jsonb)`,
      [
        rec.envelope_id,
        rec.id,
        JSON.stringify({
          actorEmail: rec.email,
          envelopeCompleted,
          signedPdfKey: storedPdfKey,
          signedPdfHash: storedPdfHash,
          fieldKeys: Object.keys(fieldValues),
          fieldValues,
          placement,
          ip: c.req.header('CF-Connecting-IP') || null,
          userAgent: c.req.header('User-Agent') || null,
          country: c.req.header('CF-IPCountry') || null,
        }),
      ]
    );

    await client.query('COMMIT');

    if (envelopeCompleted) {
      let finalAttachments = [];
      let finalKey = storedPdfKey || envelopePdfKey(rec.envelope_id);
      let completedDocHash = '';

      const partiesRes = await client.query(
        `SELECT e.id, e.title, e.doc_hash, e.source_pdf_key, e.signed_pdf_key, e.field_schema, u.email AS owner_email
         FROM envelopes e
         JOIN users u ON u.id = e.owner_id
         WHERE e.id = $1`,
        [rec.envelope_id]
      );
      const metaRow = partiesRes.rows[0];
      completedDocHash = metaRow?.doc_hash || '';

      const recListRes = await client.query(
        `SELECT id, name, email, phone_e164, whatsapp_opt_in, routing_order, status, signed_at
         FROM envelope_recipients
         WHERE envelope_id = $1
         ORDER BY routing_order, email`,
        [rec.envelope_id]
      );

      if (c.env.ENVELOPES_BUCKET) {
        try {
          const auditSubsRes = await client.query(
            `SELECT recipient_id, meta
             FROM envelope_audit_events
             WHERE envelope_id = $1 AND event_type = 'recipient_signed'
             ORDER BY created_at ASC`,
            [rec.envelope_id]
          );

          const submissions = auditSubsRes.rows.map((row) => ({
            recipientId: row.recipient_id,
            meta: row.meta || {},
            fieldValues: row.meta?.fieldValues || {},
          }));

          const sourceKey = metaRow?.source_pdf_key || envelopeSourcePdfKey(rec.envelope_id);
          const sourceObj = await c.env.ENVELOPES_BUCKET.get(sourceKey);
          const sourceBytes = sourceObj ? new Uint8Array(await sourceObj.arrayBuffer()) : null;

          const { finalBytes, finalHash } = await buildFinalizedEnvelopePdf({
            sourceBytes,
            envelope: metaRow,
            recipients: recListRes.rows,
            submissions,
            fallbackSignedBytes: signedPdfBytes,
          });

          finalKey = await storeEnvelopePdf(c.env, rec.envelope_id, finalBytes, {
            finalDocHash: finalHash,
            sourceKey: sourceObj ? sourceKey : 'none',
          });
          storedPdfKey = finalKey;
          completedDocHash = sourceBytes ? finalHash : (metaRow?.doc_hash || finalHash);

          await client.query(
            `UPDATE envelopes
             SET signed_pdf_key = $1,
                 doc_hash = COALESCE($2, doc_hash),
                 updated_at = NOW()
             WHERE id = $3`,
            [finalKey, sourceBytes ? finalHash : null, rec.envelope_id]
          );

          if (finalBytes.byteLength > 0 && finalBytes.byteLength <= MAX_EMAIL_ATTACHMENT_BYTES) {
            const safeTitle =
              String(metaRow?.title || 'envelope')
                .replace(/[^a-zA-Z0-9._-]+/g, '_')
                .replace(/^_+|_+$/g, '') || 'envelope';
            finalAttachments = [
              {
                filename: `Signed-${safeTitle}.pdf`,
                content: uint8ToBase64(finalBytes),
              },
            ];
          } else {
            console.warn('Completion broadcast skipped PDF attachment: size limit', {
              envelopeId: rec.envelope_id,
              key: finalKey,
              byteLength: finalBytes.byteLength,
            });
          }
        } catch (finalizeErr) {
          console.error('Server-side envelope finalization error:', finalizeErr);
        }
      } else {
        console.warn('Completion broadcast skipped PDF attachment: ENVELOPES_BUCKET unbound', {
          envelopeId: rec.envelope_id,
        });
      }

      if (c.env.RESEND_API_KEY) {
        try {
          const recipientNameByEmail = new Map(
            recListRes.rows.map((r) => [String(r.email || '').trim().toLowerCase(), r.name || r.email])
          );
          const recipientsSet = new Set(
            [metaRow?.owner_email, ...recListRes.rows.map((r) => r.email)]
              .map((e) => String(e || '').trim().toLowerCase())
              .filter(Boolean)
          );

          const appBaseUrl = (c.env.APP_BASE_URL || 'https://inkpdf.co').replace(/\/+$/, '');
          const portalUrl = `${appBaseUrl}/envelopes/${encodeURIComponent(rec.envelope_id)}`;
          const senderCompany = c.env.SENDER_COMPANY || c.env.BRAND_COMPANY || 'InkPDF';

          for (const partyEmail of recipientsSet) {
            await sendEnvelopeCompletedEmail({
              toEmail: partyEmail,
              recipientName: recipientNameByEmail.get(partyEmail) || partyEmail,
              envelopeTitle: metaRow?.title || 'Signed Envelope',
              envelopeId: rec.envelope_id,
              docHash: completedDocHash,
              statusUrl: portalUrl,
              senderName: metaRow?.owner_email || '',
              senderCompany,
              replyTo: metaRow?.owner_email,
              logoUrl: c.env.BRAND_LOGO_URL || 'https://inkpdf.co/logo.png',
              attachments: finalAttachments,
              env: c.env,
            }).catch((err) => console.error('Completion broadcast error:', err));
          }

          await client
            .query(
              `INSERT INTO envelope_audit_events (envelope_id, event_type, meta)
               VALUES ($1, 'envelope_completed_broadcast', $2::jsonb)`,
              [
                rec.envelope_id,
                JSON.stringify({
                  recipients: Array.from(recipientsSet),
                  attachmentIncluded: finalAttachments.length > 0,
                  storageKey: finalKey,
                }),
              ]
            )
            .catch(() => {});

          const waCompletedTemplate =
            c.env.WHATSAPP_TEMPLATE_COMPLETED ||
            c.env.WHATSAPP_TEMPLATE_DISPATCH ||
            c.env.WHATSAPP_TEMPLATE_INVITE;
          if (waCompletedTemplate) {
            for (const party of recListRes.rows) {
              if (!party.phone_e164) continue;
              await dispatchEnvelopeWhatsApp(c.env, client, {
                envelopeId: rec.envelope_id,
                recipientId: party.id,
                recipientName: party.name || party.email,
                phoneE164: party.phone_e164,
                whatsappOptIn: party.whatsapp_opt_in,
                eventType: 'completed',
                templateName: waCompletedTemplate,
                languageCode: c.env.WHATSAPP_TEMPLATE_LANG || 'en',
                parameters: [party.name || party.email, metaRow?.title || 'Signed Envelope', portalUrl],
              });
            }
          }
        } catch (broadcastErr) {
          console.error('Envelope completion broadcast error:', broadcastErr);
        }
      }
    }

    if (!envelopeCompleted && rec.routing_mode === 'sequential') {
      try {
        const envMetaRes = await client.query(
          `SELECT e.id, e.title, e.expires_at, u.email AS owner_email
           FROM envelopes e
           JOIN users u ON u.id = e.owner_id
           WHERE e.id = $1
           LIMIT 1`,
          [rec.envelope_id]
        );
        const envMeta = envMetaRes.rows[0];

        const nextOrderRes = await client.query(
          `SELECT MIN(routing_order) AS next_order
           FROM envelope_recipients
           WHERE envelope_id = $1 AND status <> 'signed'`,
          [rec.envelope_id]
        );
        const nextOrder = nextOrderRes.rows[0]?.next_order;

        if (nextOrder !== null && nextOrder !== undefined) {
          const nextRecsRes = await client.query(
            `SELECT id, name, email, phone_e164, whatsapp_opt_in, routing_order, status
             FROM envelope_recipients
             WHERE envelope_id = $1 AND routing_order = $2 AND status <> 'signed'
             ORDER BY email`,
            [rec.envelope_id, nextOrder]
          );

          const appBaseUrl = (c.env.APP_BASE_URL || 'https://inkpdf.co').replace(/\/+$/, '');
          const portalUrl = `${appBaseUrl}/envelopes/${encodeURIComponent(rec.envelope_id)}`;
          const senderCompany = c.env.SENDER_COMPANY || c.env.BRAND_COMPANY || 'InkPDF';
          const waHandoffTemplate =
            c.env.WHATSAPP_TEMPLATE_HANDOFF ||
            c.env.WHATSAPP_TEMPLATE_DISPATCH ||
            c.env.WHATSAPP_TEMPLATE_INVITE;

          for (const nextRec of nextRecsRes.rows) {
            await sendSigningInviteEmail({
              toEmail: nextRec.email,
              recipientName: nextRec.name || nextRec.email,
              envelopeTitle: envMeta?.title || 'Document awaiting your signature',
              signUrl: portalUrl,
              expiresAt: envMeta?.expires_at || null,
              routingMode: 'sequential',
              senderName: envMeta?.owner_email || '',
              senderCompany,
              replyTo: envMeta?.owner_email,
              logoUrl: c.env.BRAND_LOGO_URL || 'https://inkpdf.co/logo.png',
              isReminder: false,
              env: c.env,
            }).catch((err) => console.error('Sequential handoff email error:', err));

            if (nextRec.phone_e164) {
              await dispatchEnvelopeWhatsApp(c.env, client, {
                envelopeId: rec.envelope_id,
                recipientId: nextRec.id,
                recipientName: nextRec.name || nextRec.email,
                phoneE164: nextRec.phone_e164,
                whatsappOptIn: nextRec.whatsapp_opt_in,
                eventType: 'handoff',
                templateName: waHandoffTemplate,
                languageCode: c.env.WHATSAPP_TEMPLATE_LANG || 'en',
                parameters: [
                  nextRec.name || nextRec.email,
                  envMeta?.title || 'Document awaiting your signature',
                  senderCompany,
                  portalUrl,
                ],
              });
            }

            await client
              .query(
                `INSERT INTO envelope_audit_events (envelope_id, recipient_id, event_type, meta)
                 VALUES ($1, $2, 'sequential_handoff_dispatched', $3::jsonb)`,
                [
                  rec.envelope_id,
                  nextRec.id,
                  JSON.stringify({
                    previousRecipientId: rec.id,
                    previousRecipientEmail: rec.email,
                    nextRecipientEmail: nextRec.email,
                    routingOrder: nextOrder,
                  }),
                ]
              )
              .catch(() => {});
          }
        }
      } catch (handoffErr) {
        console.error('Sequential handoff dispatch error:', handoffErr);
      }
    }

    return c.json({ ok: true, envelopeCompleted, signed_pdf_key: storedPdfKey, envelope_id: envelopeId });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Submit envelope signature error:', err);
    return c.json({ error: 'Failed to submit signature' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Envelope Maintenance
async function runWorkerEnvelopeMaintenance(env, { maxReminders = 3, reminderIntervalHours = 48 } = {}) {
  let client;
  const summary = { expiredCount: 0, remindersSent: 0, errors: [] };

  try {
    client = await getDb(env);

    const expiredRes = await client.query(
      `UPDATE envelopes
          SET status = 'expired', updated_at = NOW()
        WHERE status IN ('draft', 'sent', 'in_progress')
          AND expires_at IS NOT NULL
          AND expires_at <= NOW()
        RETURNING id, owner_id`
    );
    summary.expiredCount = expiredRes.rowCount || 0;

    for (const envRow of expiredRes.rows) {
      await client
        .query(
          `INSERT INTO envelope_audit_events (envelope_id, event_type, meta)
           VALUES ($1, 'envelope_expired', $2::jsonb)`,
          [envRow.id, JSON.stringify({ runner: 'cloudflare_worker', actorEmail: 'system@inkpdf.co' })]
        )
        .catch(() => {});
    }

    const dueRecipients = await client.query(
      `SELECT r.id AS recipient_id,
              r.envelope_id,
              r.email,
              r.name,
              r.phone_e164,
              r.whatsapp_opt_in,
              r.reminder_count,
              e.title,
              e.updated_at
         FROM envelope_recipients r
         JOIN envelopes e ON e.id = r.envelope_id
        WHERE e.status IN ('sent', 'in_progress')
          AND (e.expires_at IS NULL OR e.expires_at > NOW())
          AND r.status IN ('pending', 'sent', 'viewed')
          AND COALESCE(r.reminder_count, 0) < $1
          AND COALESCE(r.last_reminded_at, r.sent_at, r.created_at, e.updated_at) <= NOW() - ($2 || ' hours')::interval
          AND (
            e.routing_mode <> 'sequential'
            OR r.routing_order = (
              SELECT MIN(r2.routing_order)
                FROM envelope_recipients r2
               WHERE r2.envelope_id = e.id
                 AND r2.status <> 'signed'
            )
          )
        LIMIT 100`,
      [maxReminders, String(reminderIntervalHours)]
    );

    const appBaseUrl = (env.APP_BASE_URL || 'https://inkpdf.co').replace(/\/+$/, '');
    const senderCompany = env.SENDER_COMPANY || env.BRAND_COMPANY || 'InkPDF';

    for (const row of dueRecipients.rows) {
      try {
        const portalUrl = `${appBaseUrl}/envelopes/${encodeURIComponent(row.envelope_id)}`;
        const nextReminderNumber = (row.reminder_count || 0) + 1;

        await sendSigningInviteEmail({
          toEmail: row.email,
          recipientName: row.name || row.email,
          envelopeTitle: row.title || 'Document awaiting your signature',
          signUrl: portalUrl,
          senderCompany,
          logoUrl: env.BRAND_LOGO_URL || 'https://inkpdf.co/logo.png',
          isReminder: true,
          env,
        });

        if (row.phone_e164) {
          await dispatchEnvelopeWhatsApp(env, client, {
            envelopeId: row.envelope_id,
            recipientId: row.recipient_id,
            recipientName: row.name || row.email,
            phoneE164: row.phone_e164,
            whatsappOptIn: row.whatsapp_opt_in,
            eventType: 'reminder',
            templateName: env.WHATSAPP_TEMPLATE_REMINDER || env.WHATSAPP_TEMPLATE_DISPATCH || env.WHATSAPP_TEMPLATE_INVITE,
            languageCode: env.WHATSAPP_TEMPLATE_LANG || 'en',
            parameters: [row.name || row.email, row.title || 'Document awaiting your signature', senderCompany, portalUrl],
          });
        }

        await client.query(
          `UPDATE envelope_recipients
              SET reminder_count = COALESCE(reminder_count, 0) + 1,
                  last_reminded_at = NOW()
            WHERE id = $1`,
          [row.recipient_id]
        );

        await client
          .query(
            `INSERT INTO envelope_audit_events (envelope_id, recipient_id, event_type, meta)
             VALUES ($1, $2, 'reminder_sent', $3::jsonb)`,
            [
              row.envelope_id,
              row.recipient_id,
              JSON.stringify({ actorEmail: row.email, reminderNumber: nextReminderNumber }),
            ]
          )
          .catch(() => {});

        summary.remindersSent += 1;
      } catch (err) {
        summary.errors.push({ recipientId: row.recipient_id, error: err.message });
      }
    }

    return summary;
  } finally {
    if (client) await client.end().catch(() => {});
  }
}

app.post('/api/envelopes/maintenance/run', async (c) => {
  const expected = c.env?.CRON_SECRET;
  const auth = c.req.header('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';

  if (!expected || !timingSafeEqual(token, expected)) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  try {
    const result = await runWorkerEnvelopeMaintenance(c.env);
    return c.json({ ok: true, ...result });
  } catch (err) {
    console.error('Worker envelope maintenance error:', err);
    return c.json({ error: 'Maintenance run failed.' }, 500);
  }
});

app.patch('/api/envelopes/:id/recipients/:recipientId/whatsapp', async (c) => {
  const envelopeId = String(c.req.param('id') || '').trim();
  const recipientId = String(c.req.param('recipientId') || '').trim();
  if (!envelopeId || !recipientId) {
    return c.json({ error: 'Missing envelope id or recipient id' }, 400);
  }

  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON request body' }, 400);
  }

  const hasPhoneField =
    Object.prototype.hasOwnProperty.call(body || {}, 'phone_e164') ||
    Object.prototype.hasOwnProperty.call(body || {}, 'phone');
  const rawPhone = body?.phone_e164 ?? body?.phone;
  const normalizedPhone = rawPhone === null || rawPhone === '' ? null : normalizeE164(rawPhone);
  if (hasPhoneField && rawPhone !== null && rawPhone !== '' && !normalizedPhone) {
    return c.json({ error: 'Invalid E.164 phone number' }, 400);
  }

  const hasOptInField = Object.prototype.hasOwnProperty.call(body || {}, 'whatsapp_opt_in');
  if (hasOptInField && typeof body.whatsapp_opt_in !== 'boolean') {
    return c.json({ error: 'whatsapp_opt_in must be a boolean' }, 400);
  }

  let client;
  try {
    client = await getDb(c.env);

    let authorized = false;
    let actorEmail = null;

    const authHeader = c.req.header('Authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const { payload, errorResponse } = await requireJwtPayload(c, c.env);
      if (errorResponse) return errorResponse;
      const envRes = await client.query(
        `SELECT id, owner_id FROM envelopes WHERE id = $1 LIMIT 1`,
        [envelopeId]
      );
      if (envRes.rows.length === 0) return c.json({ error: 'Envelope not found' }, 404);
      authorized = String(envRes.rows[0].owner_id) === String(payload.userId);
      actorEmail = payload.email || null;
    }

    if (!authorized) {
      const rawToken = String(body?.token || c.req.query('token') || '').trim();
      if (rawToken) {
        const tokenHash = await sha256Hex(rawToken);
        const recTokenRes = await client.query(
          `SELECT id, email
           FROM envelope_recipients
           WHERE envelope_id = $1
             AND id = $2
             AND (
               TRIM(access_token_hash) = $3
               OR TRIM(COALESCE(used_token_hash, '')) = $3
             )
           LIMIT 1`,
          [envelopeId, recipientId, tokenHash]
        );
        if (recTokenRes.rows.length > 0) {
          authorized = true;
          actorEmail = recTokenRes.rows[0].email;
        }
      }
    }

    if (!authorized) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const existingRes = await client.query(
      `SELECT id, email, phone_e164, whatsapp_opt_in, whatsapp_opted_out_at
       FROM envelope_recipients
       WHERE envelope_id = $1 AND id = $2
       LIMIT 1`,
      [envelopeId, recipientId]
    );
    if (existingRes.rows.length === 0) {
      return c.json({ error: 'Recipient not found' }, 404);
    }
    const existing = existingRes.rows[0];

    const nextPhone = hasPhoneField ? normalizedPhone : existing.phone_e164;
    const nextOptIn = hasOptInField ? body.whatsapp_opt_in : existing.whatsapp_opt_in;
    const nextOptedOutAt =
      nextOptIn === false
        ? (existing.whatsapp_opted_out_at || new Date().toISOString())
        : null;

    const updatedRes = await client.query(
      `UPDATE envelope_recipients
       SET phone_e164 = $1,
           whatsapp_opt_in = $2,
           whatsapp_opted_out_at = $3
       WHERE envelope_id = $4 AND id = $5
       RETURNING id, name, email, phone_e164, whatsapp_opt_in, whatsapp_opted_out_at, status`,
      [nextPhone, nextOptIn, nextOptedOutAt, envelopeId, recipientId]
    );

    await client
      .query(
        `INSERT INTO envelope_audit_events (envelope_id, recipient_id, event_type, meta)
         VALUES ($1, $2, 'whatsapp_preferences_updated', $3::jsonb)`,
        [
          envelopeId,
          recipientId,
          JSON.stringify({
            actorEmail,
            phone_e164: nextPhone,
            whatsapp_opt_in: nextOptIn,
          }),
        ]
      )
      .catch(() => {});

    return c.json({ ok: true, recipient: updatedRes.rows[0] });
  } catch (err) {
    console.error('Update recipient WhatsApp preferences error:', err);
    return c.json({ error: 'Failed to update WhatsApp preferences' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

app.post('/api/envelopes/:id/notify', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  const envelopeId = String(c.req.param('id') || '').trim();
  if (!envelopeId) return c.json({ error: 'Missing envelope id' }, 400);

  let body = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const eventType = ['dispatched', 'reminder', 'completed'].includes(body?.event_type)
    ? body.event_type
    : 'reminder';
  const recipientIdFilter = body?.recipient_id ? String(body.recipient_id).trim() : null;
  const channels = Array.isArray(body?.channels) && body.channels.length > 0
    ? body.channels
    : ['email', 'whatsapp'];

  let client;
  try {
    client = await getDb(c.env);
    const envRes = await client.query(
      `SELECT id, title, status, routing_mode, expires_at
       FROM envelopes
       WHERE id = $1 AND owner_id = $2
       LIMIT 1`,
      [envelopeId, payload.userId]
    );
    if (envRes.rows.length === 0) return c.json({ error: 'Envelope not found' }, 404);
    const envelope = envRes.rows[0];

    const recQuery = recipientIdFilter
      ? `SELECT id, name, email, phone_e164, whatsapp_opt_in, routing_order, status
         FROM envelope_recipients WHERE envelope_id = $1 AND id = $2`
      : `SELECT id, name, email, phone_e164, whatsapp_opt_in, routing_order, status
         FROM envelope_recipients WHERE envelope_id = $1 ORDER BY routing_order, email`;
    const recRes = await client.query(
      recQuery,
      recipientIdFilter ? [envelopeId, recipientIdFilter] : [envelopeId]
    );

    const appBaseUrl = (c.env.APP_BASE_URL || 'https://inkpdf.co').replace(/\/+$/, '');
    const portalUrl = `${appBaseUrl}/envelopes/${encodeURIComponent(envelopeId)}`;
    const senderCompany = c.env.SENDER_COMPANY || c.env.BRAND_COMPANY || 'InkPDF';
    const results = [];

    for (const rec of recRes.rows) {
      const entry = { recipient_id: rec.id, email: rec.email, whatsapp: null, emailStatus: null };

      if (channels.includes('email')) {
        try {
          if (eventType === 'completed') {
            await sendEnvelopeCompletedEmail({
              toEmail: rec.email,
              recipientName: rec.name || rec.email,
              envelopeTitle: envelope.title,
              envelopeId,
              docHash: '',
              statusUrl: portalUrl,
              senderName: payload.email,
              senderCompany,
              replyTo: payload.email,
              logoUrl: c.env.BRAND_LOGO_URL || 'https://inkpdf.co/logo.png',
              env: c.env,
            });
          } else {
            await sendSigningInviteEmail({
              toEmail: rec.email,
              recipientName: rec.name || rec.email,
              envelopeTitle: envelope.title,
              signUrl: portalUrl,
              expiresAt: envelope.expires_at,
              routingMode: envelope.routing_mode,
              senderName: payload.email,
              senderCompany,
              replyTo: payload.email,
              logoUrl: c.env.BRAND_LOGO_URL || 'https://inkpdf.co/logo.png',
              isReminder: eventType === 'reminder',
              env: c.env,
            });
          }
          entry.emailStatus = 'sent';
        } catch (err) {
          entry.emailStatus = 'failed';
          entry.emailError = err?.message || 'Email send failed';
        }
      }

      if (channels.includes('whatsapp') && rec.phone_e164) {
        const templateName =
          eventType === 'completed'
            ? (c.env.WHATSAPP_TEMPLATE_COMPLETED || c.env.WHATSAPP_TEMPLATE_DISPATCH || c.env.WHATSAPP_TEMPLATE_INVITE)
            : eventType === 'reminder'
            ? (c.env.WHATSAPP_TEMPLATE_REMINDER || c.env.WHATSAPP_TEMPLATE_DISPATCH || c.env.WHATSAPP_TEMPLATE_INVITE)
            : (c.env.WHATSAPP_TEMPLATE_DISPATCH || c.env.WHATSAPP_TEMPLATE_INVITE);

        entry.whatsapp = await dispatchEnvelopeWhatsApp(c.env, client, {
          envelopeId,
          recipientId: rec.id,
          recipientName: rec.name || rec.email,
          phoneE164: rec.phone_e164,
          whatsappOptIn: rec.whatsapp_opt_in,
          eventType,
          templateName,
          languageCode: c.env.WHATSAPP_TEMPLATE_LANG || 'en',
          parameters: [rec.name || rec.email, envelope.title, senderCompany, portalUrl],
        });
      }

      results.push(entry);
    }

    return c.json({ ok: true, event_type: eventType, results });
  } catch (err) {
    console.error('Notify envelope error:', err);
    return c.json({ error: 'Failed to dispatch notifications' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Health Check
app.get('/api/health', async (c) => {
  let client;
  try {
    client = await getDb(c.env);
    const res = await client.query('SELECT NOW()');
    return c.json({
      status: 'success',
      domain: 'inkpdf.co',
      message: 'InkPDF API running natively on Cloudflare Worker',
      timestamp: res.rows[0].now,
    });
  } catch (err) {
    return c.json({ status: 'error', message: err.message }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// User Registration
app.post('/api/auth/register', async (c) => {
  const { email, password } = await c.req.json();
  if (!email || !password) return c.json({ error: 'Email and password required' }, 400);

  let client;
  try {
    client = await getDb(c.env);
    const passwordHash = await bcrypt.hash(password, 10);
    const res = await client.query(
      'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
      [email, passwordHash]
    );
    const user = res.rows[0];
    const token = await sign({ userId: user.id, email: user.email }, c.env.JWT_SECRET);
    return c.json({ message: 'User registered successfully', user, token }, 201);
  } catch (err) {
    if (err.code === '23505') return c.json({ error: 'Email already registered' }, 409);
    return c.json({ error: 'Internal server error' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// User Login
app.post('/api/auth/login', async (c) => {
  const { email, password } = await c.req.json();
  if (!email || !password) return c.json({ error: 'Email and password required' }, 400);

  let client;
  try {
    client = await getDb(c.env);
    const res = await client.query('SELECT * FROM users WHERE email = $1', [email]);
    if (res.rows.length === 0) {
      return c.json({ error: 'Invalid email or password' }, 401);
    }

    const user = res.rows[0];
    if (!user.password_hash) {
      return c.json({ error: 'This account uses Google or Apple sign-in.' }, 401);
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return c.json({ error: 'Invalid email or password' }, 401);
    }

    const token = await sign({ userId: user.id, email: user.email }, c.env.JWT_SECRET);
    return c.json({ message: 'Login successful', token, user: { id: user.id, email: user.email } });
  } catch {
    return c.json({ error: 'Internal server error' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Google Sign-In / Sign-Up
app.post('/api/auth/google', async (c) => {
  const { credential } = await c.req.json();
  if (!credential) return c.json({ error: 'Missing Google credential' }, 400);

  let client;
  try {
    const verifyRes = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
    );
    if (!verifyRes.ok) {
      return c.json({ error: 'Invalid Google token' }, 401);
    }

    const googlePayload = await verifyRes.json();
    const expectedAud = c.env.GOOGLE_CLIENT_ID;
    if (expectedAud && googlePayload.aud !== expectedAud) {
      return c.json({ error: 'Google token audience mismatch' }, 401);
    }
    if (googlePayload.email_verified !== 'true') {
      return c.json({ error: 'Google email is not verified' }, 401);
    }

    client = await getDb(c.env);
    const user = await findOrCreateOAuthUser(client, {
      email: googlePayload.email,
      provider: 'google',
      providerSub: googlePayload.sub,
    });
    const token = await sign({ userId: user.id, email: user.email }, c.env.JWT_SECRET);
    return c.json({ message: 'Google sign-in successful', token, user });
  } catch (err) {
    return c.json({ error: err.message || 'Google authentication failed' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Apple Sign-In / Sign-Up
app.post('/api/auth/apple', async (c) => {
  const { idToken, user: appleProfile } = await c.req.json();
  if (!idToken) return c.json({ error: 'Missing Apple ID token' }, 400);

  let client;
  try {
    const { payload } = await jwtVerify(idToken, APPLE_JWKS, {
      issuer: 'https://appleid.apple.com',
      audience: c.env.APPLE_CLIENT_ID,
    });

    const email = payload.email || appleProfile?.email;
    client = await getDb(c.env);
    const dbUser = await findOrCreateOAuthUser(client, {
      email,
      provider: 'apple',
      providerSub: payload.sub,
    });
    const token = await sign({ userId: dbUser.id, email: dbUser.email }, c.env.JWT_SECRET);
    return c.json({
      message: 'Apple sign-in successful',
      token,
      user: {
        id: dbUser.id,
        email: dbUser.email,
        name: appleProfile?.name
          ? `${appleProfile.name.firstName || ''} ${appleProfile.name.lastName || ''}`.trim()
          : undefined,
      },
    });
  } catch {
    return c.json({ error: 'Apple authentication failed' }, 401);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Subscription Status
app.get('/api/subscription', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  let client;
  try {
    client = await getDb(c.env);
    const res = await client.query(
      `SELECT plan_type AS plan_name, status, current_period_end
       FROM subscriptions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [payload.userId]
    );

    if (res.rows.length === 0) {
      return c.json({
        plan_name: 'InkPDF Free Plan',
        status: 'active',
        current_period_end: null,
        cancel_at_period_end: false,
        amount_zar: 150,
      });
    }

    const row = res.rows[0];
    const isProPlan = Boolean(row.plan_name?.toLowerCase().includes('pro'));
    const periodEndMs = row.current_period_end ? new Date(row.current_period_end).getTime() : null;
    const hasFutureAccess =
      isProPlan && periodEndMs !== null && !Number.isNaN(periodEndMs) && periodEndMs > Date.now();
    const isCancelled = row.status === 'cancelled' || row.status === 'canceled';
    const effectiveStatus = hasFutureAccess ? row.status : isProPlan ? 'expired' : row.status;

    return c.json({
      ...row,
      status: effectiveStatus,
      cancel_at_period_end: isCancelled && hasFutureAccess,
      has_paid_access: hasFutureAccess,
      amount_zar: 150,
    });
  } catch {
    return c.json({
      plan_name: 'InkPDF Free Plan',
      status: 'active',
      current_period_end: null,
      cancel_at_period_end: false,
      amount_zar: 150,
    });
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Cancel recurring subscription without revoking paid access before current_period_end
app.post('/api/subscription/cancel', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  let client;
  try {
    client = await getDb(c.env);
    const updated = await client.query(
      `UPDATE subscriptions
       SET status = 'cancelled'
       WHERE id = (
         SELECT id FROM subscriptions
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT 1
       )
       AND LOWER(plan_type) LIKE '%pro%'
       RETURNING plan_type AS plan_name, status, current_period_end`,
      [payload.userId]
    );

    if (updated.rows.length === 0) {
      return c.json({ error: 'No active Pro subscription found to cancel.' }, 404);
    }

    const row = updated.rows[0];
    return c.json({
      ok: true,
      ...row,
      cancel_at_period_end: true,
      message:
        'Subscription cancelled. Your InkPDF Pro access remains active until the end of your current billing period.',
    });
  } catch (err) {
    console.error('Cancel subscription error:', err);
    return c.json({ error: 'Failed to cancel subscription.' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Billing Invoices / Payment Receipts
app.get('/api/billing/invoices', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  let client;
  try {
    client = await getDb(c.env);
    const res = await client.query(
      `SELECT id, invoice_reference, transaction_id, amount_cents, currency, plan_name, status, issued_at
       FROM billing_invoices
       WHERE user_id = $1
       ORDER BY issued_at DESC
       LIMIT 50`,
      [payload.userId]
    );
    return c.json({ invoices: res.rows });
  } catch {
    return c.json({ invoices: [] });
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Usage & Envelope Quota Status (legacy 24-hour 3-op cap removed)
app.get('/api/usage/status', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  let client;
  try {
    client = await getDb(c.env);
    const subRes = await client.query(
      `SELECT plan_type, status, current_period_end
       FROM subscriptions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [payload.userId]
    );
    const isPro = evaluateProSubscription(subRes.rows[0]);
    const envelopeLimit = isPro ? 50 : 1;

    const envRes = await client.query(
      `SELECT COUNT(*)::int AS used
       FROM envelopes
       WHERE owner_id = $1 AND created_at >= DATE_TRUNC('month', NOW())`,
      [payload.userId]
    );
    const envelopeUsed = Number(envRes.rows[0]?.used || 0);

    return c.json({
      isPro,
      canUseRedaction: isPro,
      itemisedPriceCents: ITEMISED_PRICE_CENTS,
      itemisedPriceZar: ITEMISED_PRICE_CENTS / 100,
      envelopeUsed,
      envelopeLimit,
    });
  } catch {
    return c.json({ error: 'Failed to fetch usage status.' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Helper: claim one unredeemed entitlement inside an open transaction
function normalizeOperation(op) {
  const raw = String(op || 'merge').trim().toLowerCase().replace(/-/g, '_');
  if (
    raw === 'pdf_to_docx' ||
    raw === 'pdf_to_xlsx' ||
    raw === 'pdf_to_pptx' ||
    raw === 'convert_pdf_to_docx' ||
    raw === 'convert_pdf_to_xlsx' ||
    raw === 'convert_pdf_to_pptx' ||
    raw === 'convert_pdf_to_office'
  ) {
    return 'pdf_to_office';
  }
  return raw || 'merge';
}

function operationsMatch(storedOp, requestedOp) {
  const a = normalizeOperation(storedOp);
  const b = normalizeOperation(requestedOp);
  return a === b;
}

async function findOrClaimDownloadEntitlement(
  client,
  { userId, operation, artifactId = null, markRedeemed = false }
) {
  const normOp = normalizeOperation(operation);
  const candidates =
    normOp === 'pdf_to_office'
      ? ['pdf_to_office', 'pdf-to-office', 'merge']
      : [operation, normOp];

  const rowRes = artifactId
    ? await client.query(
        `SELECT id, operation, artifact_id, redeemed_at
         FROM download_entitlements
         WHERE user_id = $1
           AND LOWER(REPLACE(operation, '-', '_')) = ANY($2::text[])
           AND (artifact_id = $3 OR artifact_id IS NULL)
           AND (expires_at IS NULL OR expires_at > NOW())
         ORDER BY (redeemed_at IS NULL) DESC,
                  (artifact_id = $3) DESC,
                  created_at DESC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [userId, candidates.map(normalizeOperation), artifactId]
      )
    : await client.query(
        `SELECT id, operation, artifact_id, redeemed_at
         FROM download_entitlements
         WHERE user_id = $1
           AND LOWER(REPLACE(operation, '-', '_')) = ANY($2::text[])
           AND (expires_at IS NULL OR expires_at > NOW())
         ORDER BY (redeemed_at IS NULL) DESC,
                  created_at DESC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [userId, candidates.map(normalizeOperation)]
      );

  const row = rowRes.rows[0];
  if (!row) return null;

  if (markRedeemed && !row.redeemed_at) {
    await client.query(
      `UPDATE download_entitlements
       SET redeemed_at = NOW()
       WHERE id = $1`,
      [row.id]
    );
  }

  return row;
}

// Enforce R19.99 Itemised Billing (402) for Non-Envelope Tools + Pro-Only Operations
app.post('/api/usage/log', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  let body = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const operation =
    typeof body.operation === 'string' && body.operation.trim()
      ? body.operation.trim().slice(0, 64)
      : 'pdf_operation';
  const artifactId =
    typeof body.artifactId === 'string' && body.artifactId.trim()
      ? body.artifactId.trim()
      : null;
  const headerToken = c.req.header('X-Redemption-Token') || '';
  const bodyToken =
    typeof body.redemptionToken === 'string' && body.redemptionToken.trim()
      ? body.redemptionToken.trim()
      : '';
  const redemptionToken = (headerToken || bodyToken).trim() || null;

  const isEnvelopeOp = ENVELOPE_OPERATIONS.has(operation);
  const requiresPro = PRO_ONLY_OPERATIONS.has(operation);

  let client;
  try {
    client = await getDb(c.env);
    await client.query('BEGIN');

    const subRes = await client.query(
      `SELECT plan_type, status, current_period_end
       FROM subscriptions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [payload.userId]
    );
    const isPro = evaluateProSubscription(subRes.rows[0]);

    if (requiresPro && !isPro) {
      await client.query('ROLLBACK');
      return c.json(
        {
          error: 'InkPDF Pro subscription is required for this feature.',
          code: 'PRO_REQUIRED',
          operation,
        },
        403
      );
    }

    let billingMode = isEnvelopeOp
      ? 'subscription_quota'
      : isPro
      ? 'pro_unlimited'
      : 'itemised_entitlement';

    if (!isPro && !isEnvelopeOp && ITEMISED_OPERATIONS.has(operation)) {
      const normalizedOp = normalizeOperation(operation);
      const allowedOps =
        normalizedOp === 'pdf_to_office'
          ? new Set(['pdf_to_office', 'merge'])
          : new Set([normalizedOp]);

      let entitled = false;

      if (redemptionToken) {
        const consumedClaim = await verifyAndConsumeRedemptionToken(
          client,
          c.env,
          payload.userId,
          redemptionToken,
          allowedOps
        );
        if (consumedClaim) {
          entitled = true;
          billingMode = 'itemised_redeemed';
        }
      }

      if (!entitled) {
        const claimed = await findOrClaimDownloadEntitlement(client, {
          userId: payload.userId,
          operation: normalizedOp,
          artifactId,
          markRedeemed: true,
        });
        if (claimed) {
          entitled = true;
          billingMode = 'itemised_entitlement';
        }
      }

      if (!entitled) {
        await client.query('ROLLBACK');
        return c.json(
          {
            error: 'Itemised payment of R19.99 is required to download this PDF operation.',
            code: 'ITEMISED_PAYMENT_REQUIRED',
            operation,
            artifactId,
            amountCents: ITEMISED_PRICE_CENTS,
            currency: 'ZAR',
            checkoutMode: 'itemised_download',
            gateway: 'yoco',
          },
          402
        );
      }
    }

    await client.query(
      'INSERT INTO usage_logs (user_id, operation) VALUES ($1, $2)',
      [payload.userId, operation]
    );
    await client.query('COMMIT');

    return c.json({
      allowed: true,
      isPro,
      billingMode,
    });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Usage log error:', err);
    return c.json({ error: 'Failed to log usage.' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Create a preview_ready download_jobs row for browser/WASM release & completion tracking
app.post('/api/downloads/jobs', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  const body = await c.req.json().catch(() => null);
  const operation = normalizeOperation(body?.operation);
  const artifactId =
    typeof body?.artifactId === 'string' && body.artifactId.trim()
      ? body.artifactId.trim().slice(0, 128)
      : null;
  const pageCount = Number.isInteger(body?.pageCount) && body.pageCount >= 0 ? body.pageCount : null;
  const outputBytes =
    Number.isInteger(body?.outputBytes) && body.outputBytes >= 0 ? body.outputBytes : null;

  if (!operation) {
    return c.json({ error: 'operation is required.' }, 400);
  }

  let client;
  try {
    client = await getDb(c.env);
    const subRes = await client.query(
      `SELECT plan_type, status, current_period_end
       FROM subscriptions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [payload.userId]
    );
    const isPro = evaluateProSubscription(subRes.rows[0]);
    const billingMode = ENVELOPE_OPERATIONS.has(operation)
      ? 'subscription_quota'
      : isPro
      ? 'pro_unlimited'
      : 'itemised_entitlement';

    const res = await client.query(
      `INSERT INTO download_jobs (
         user_id,
         operation,
         status,
         billing_mode,
         artifact_id,
         page_count,
         output_bytes,
         preview_expires_at
       )
       VALUES ($1, $2, 'preview_ready', $3, $4, $5, $6, NOW() + INTERVAL '1 hour')
       RETURNING id, user_id, status, operation, billing_mode, artifact_id, page_count, output_bytes, preview_expires_at`,
      [payload.userId, operation, billingMode, artifactId, pageCount, outputBytes]
    );

    return c.json({ job: res.rows[0] }, 201);
  } catch (err) {
    console.error('Create download job error:', err);
    return c.json({ error: 'Failed to create download job.' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

const { releaseDownloadHandler, completeDownloadHandler } = createDownloadsHandlers({
  getDb,
  requireJwtPayload,
  evaluateProSubscription,
  normalizeOperation,
  verifyAndConsumeRedemptionToken,
  findOrClaimDownloadEntitlement,
  ENVELOPE_OPERATIONS,
  PRO_ONLY_OPERATIONS,
  ITEMISED_OPERATIONS,
  ITEMISED_PRICE_CENTS,
});

app.post('/api/downloads/release', releaseDownloadHandler);
app.post('/api/downloads/complete', completeDownloadHandler);

// GET /api/downloads/history?limit=25
app.get('/api/downloads/history', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  const rawLimit = Number(c.req.query('limit') || 25);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 25;

  let client;
  try {
    client = await getDb(c.env);

    const jobsRes = await client.query(
	  `SELECT id AS job_id,
			  operation,
			  billing_mode,
			  status,
			  artifact_id,
			  artifact_hash_sha256,
			  page_count,
			  output_bytes,
			  release_count,
			  preview_expires_at,
			  completed_at
	   FROM download_jobs
	   WHERE user_id = $1
	   ORDER BY completed_at DESC NULLS LAST, preview_expires_at DESC NULLS LAST, id DESC
	   LIMIT $2`,
	  [payload.userId, limit]
	);

    const invoicesRes = await client.query(
      `SELECT invoice_reference,
              transaction_id,
              amount_cents,
              currency,
              plan_name,
              status,
              issued_at
       FROM billing_invoices
       WHERE user_id = $1
       ORDER BY issued_at DESC
       LIMIT $2`,
      [payload.userId, limit]
    );

    const usageRes = await client.query(
      `SELECT id, operation, download_job_id
		FROM usage_logs
		WHERE user_id = $1
		ORDER BY id DESC
		LIMIT $2`,
      [payload.userId, limit]
    );

    const usageByJob = new Map();
    for (const row of usageRes.rows) {
      if (row.download_job_id && !usageByJob.has(row.download_job_id)) {
        usageByJob.set(row.download_job_id, row);
      }
    }

    const items = jobsRes.rows.map((job) => {
      const matchedUsage = usageByJob.get(job.job_id) || null;
      const jobTime = new Date(job.created_at).getTime();

      // Match closest paid invoice within a 30-minute checkout window when explicit jobId isn't stored on invoices
      const matchedInvoice =
        invoicesRes.rows.find((inv) => {
          const invTime = new Date(inv.issued_at).getTime();
          return Math.abs(invTime - jobTime) <= 30 * 60 * 1000;
        }) || null;

      const stage =
        job.status === 'completed'
          ? 'delivered'
          : job.status === 'released'
          ? 'grant_issued'
          : 'prepared';

      return {
        jobId: job.job_id,
        requested: {
          operation: job.operation,
          billingMode: job.billing_mode,
          artifactId: job.artifact_id,
          pageCount: job.page_count,
          createdAt: job.preview_expires_at || job.completed_at || null,
        },
        progress: {
          stage,
          status: job.status,
          releaseCount: Number(job.release_count || 0),
          previewExpiresAt: job.preview_expires_at,
          releasedAt: job.released_at,
          completedAt: job.completed_at,
          auditLogged: Boolean(matchedUsage),
          usageLogId: matchedUsage?.id ?? null,
        },
        delivered: {
          outputBytes: job.output_bytes,
          artifactHashSha256: job.artifact_hash_sha256,
          verified: job.status === 'completed' && Boolean(job.artifact_hash_sha256),
        },
        transaction: matchedInvoice
          ? {
              invoiceReference: matchedInvoice.invoice_reference,
              transactionId: matchedInvoice.transaction_id,
              amountCents: Number(matchedInvoice.amount_cents),
              currency: matchedInvoice.currency,
              planName: matchedInvoice.plan_name,
              status: matchedInvoice.status,
              issuedAt: matchedInvoice.issued_at,
            }
          : null,
      };
    });

    return c.json({
      items,
      unlinkedInvoices: invoicesRes.rows.filter(
        (inv) => !items.some((item) => item.transaction?.transactionId === inv.transaction_id)
      ),
    });
  } catch (err) {
    console.error('Download history error:', err);
    return c.json({ error: 'Failed to load download manager history.' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

app.get('/api/downloads/jobs/:jobId', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  const jobId = String(c.req.param('jobId') || '').trim();
  if (!jobId) return c.json({ error: 'Missing jobId' }, 400);

  let client;
  try {
    client = await getDb(c.env);
    const res = await client.query(
      `SELECT id AS job_id,
              operation,
              billing_mode,
              status,
              artifact_id,
              artifact_hash_sha256,
              page_count,
              output_bytes,
              release_count,
              preview_expires_at,
              released_at,
              completed_at,
              created_at
       FROM download_jobs
       WHERE id = $1 AND user_id = $2
       LIMIT 1`,
      [jobId, payload.userId]
    );
    if (res.rows.length === 0) return c.json({ error: 'Job not found' }, 404);
    return c.json({ job: res.rows[0] });
  } catch (err) {
    console.error('Get download job error:', err);
    return c.json({ error: 'Failed to load download job.' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Redeem Yoco itemised download entitlement (single-use jti via short-lived token)
app.post('/api/downloads/redeem', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  const body = await c.req.json().catch(() => ({}));
  const operation = normalizeOperation(body?.operation || 'merge');
  const artifactId =
    typeof body?.artifactId === 'string' && body.artifactId.trim()
      ? body.artifactId.trim()
      : null;
  // Optional jobId correlation; deliberately never coerced into download_jobs.entitlement_id (uuid vs bigint)
  const jobId =
    typeof body?.jobId === 'string' && body.jobId.trim()
      ? body.jobId.trim()
      : null;

  let client;
  try {
    client = await getDb(c.env);
    await client.query('BEGIN');

    let entitlement = await findOrClaimDownloadEntitlement(client, {
      userId: payload.userId,
      operation,
      artifactId,
      markRedeemed: true,
    });

    if (!entitlement) {
      const recent = await client.query(
        `SELECT id, operation, artifact_id
         FROM download_entitlements
         WHERE user_id = $1
           AND LOWER(REPLACE(operation, '-', '_')) = ANY($2::text[])
           AND redeemed_at IS NOT NULL
           AND redeemed_at >= NOW() - INTERVAL '10 minutes'
         ORDER BY redeemed_at DESC
         LIMIT 1`,
        [
          payload.userId,
          operation === 'pdf_to_office' ? ['pdf_to_office', 'merge'] : [operation],
        ]
      );
      entitlement = recent.rows[0] || null;
    }

    if (!entitlement) {
      await client.query('ROLLBACK');
      return c.json(
        {
          error: 'No valid entitlement found. Payment confirmation may still be pending.',
          code: 'ITEMISED_PAYMENT_REQUIRED',
        },
        402
      );
    }

    await client.query('COMMIT');

    const jti = crypto.randomUUID();
    const redemptionToken = await sign(
      {
        jti,
        purpose: 'itemised_redemption',
        userId: payload.userId,
        operation: normalizeOperation(entitlement.operation || operation),
        entitlementId: entitlement.id,
        jobId,
        exp: Math.floor(Date.now() / 1000) + 300,
      },
      c.env.JWT_SECRET,
      'HS256'
    );

    return c.json({
      ok: true,
      redeemed: true,
      entitlementId: entitlement.id,
      jobId,
      redemptionToken,
    });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Redeem download error:', err);
    return c.json({ error: 'Failed to redeem download entitlement.' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Yoco Checkout Session Creation (supports both itemised_download R19.99 and Pro R150.00)
app.post('/api/create-checkout-session', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  if (!c.env.YOCO_SECRET_KEY) {
    return c.json({ error: 'Payment gateway is not configured.' }, 501);
  }

  let body = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const mode = body?.mode === 'itemised_download' ? 'itemised_download' : 'subscription';
  const operation = String(body?.operation || 'merge').trim();
  const artifactId =
    typeof body?.artifactId === 'string' && body.artifactId.trim()
      ? body.artifactId.trim()
      : null;
  const jobId =
    typeof body?.jobId === 'string' && body.jobId.trim()
      ? body.jobId.trim()
      : null;

  const allowedOrigins = (
    c.env.ALLOWED_ORIGINS ||
    'https://inkpdf.madoda.workers.dev,https://inkpdf.co,https://www.inkpdf.co'
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const rawOrigin = c.req.header('Origin') || '';
  const origin = allowedOrigins.includes(rawOrigin) ? rawOrigin : 'https://inkpdf.co';

  const sanitizeRedirectUrl = (candidate, fallback) => {
    if (typeof candidate !== 'string' || !candidate.trim()) return fallback;
    try {
      const parsed = new URL(candidate.trim());
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return fallback;
      if (!allowedOrigins.includes(parsed.origin)) return fallback;
      return parsed.toString();
    } catch {
      return fallback;
    }
  };

  const successUrl = sanitizeRedirectUrl(
    body.successUrl,
    mode === 'itemised_download'
      ? `${origin}/?checkout=itemised_success&op=${encodeURIComponent(operation)}`
      : `${origin}/?checkout=success`
  );
  const cancelUrl = sanitizeRedirectUrl(
    body.cancelUrl,
    mode === 'itemised_download'
      ? `${origin}/?checkout=itemised_cancelled&op=${encodeURIComponent(operation)}`
      : `${origin}/?checkout=cancelled`
  );

  const amount = mode === 'itemised_download' ? ITEMISED_PRICE_CENTS : PRO_SUBSCRIPTION_CENTS;

  try {
    const yocoRes = await fetch('https://payments.yoco.com/api/checkouts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${c.env.YOCO_SECRET_KEY}`,
      },
      body: JSON.stringify({
        amount,
        currency: 'ZAR',
        successUrl,
        cancelUrl,
        metadata:
          mode === 'itemised_download'
            ? {
                kind: 'itemised_download',
                userId: String(payload.userId),
                email: payload.email || '',
                operation,
                artifactId,
                jobId,
              }
            : {
                userId: String(payload.userId),
                email: payload.email || '',
                planType: 'pro',
              },
      }),
    });

    if (!yocoRes.ok) {
      return c.json(
        { error: await parseUpstreamError(yocoRes, 'Failed to create Yoco checkout') },
        502
      );
    }

    const checkout = await yocoRes.json();
    return c.json({
      id: checkout.id,
      redirectUrl: checkout.redirectUrl,
    });
  } catch {
    return c.json({ error: 'Unable to reach Yoco checkout service.' }, 502);
  }
});

// Yoco Standard Webhooks Handler
app.post('/api/webhooks/yoco', async (c) => {
  const rawBody = await c.req.text();
  const valid = await verifyYocoSignature(rawBody, c.req.raw.headers, c.env.YOCO_WEBHOOK_SECRET);
  if (!valid) {
    console.warn('Yoco webhook invalid signature', {
      hasId: Boolean(c.req.header('webhook-id')),
      hasTs: Boolean(c.req.header('webhook-timestamp')),
      hasSig: Boolean(c.req.header('webhook-signature')),
    });
    return c.json({ error: 'Invalid webhook signature' }, 401);
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    console.warn('Yoco webhook invalid JSON');
    return c.json({ error: 'Invalid JSON payload' }, 400);
  }

  const eventId = String(event?.id || c.req.header('webhook-id') || '');
  const eventType = String(event?.type || '');
  if (!eventId) {
    return c.json({ error: 'Missing webhook event id' }, 400);
  }

  const payloadObj = event?.payload || event?.data || event?.checkout || {};
  const metadata =
    payloadObj?.metadata ||
    payloadObj?.checkout?.metadata ||
    event?.metadata ||
    {};
  const userId = metadata.userId || metadata.user_id || payloadObj?.userId || null;

  const isSuccessEvent = [
    'payment.succeeded',
    'checkout.succeeded',
    'checkout.completed',
    'payment.completed',
  ].includes(eventType);

  const isItemised = metadata?.kind === 'itemised_download';
  const transactionId = String(
    payloadObj?.id || payloadObj?.paymentId || payloadObj?.checkoutId || eventId
  );

  let client;
  try {
    client = await getDb(c.env);
    await client.query('BEGIN');

    const seen = await client.query(
      'SELECT event_id FROM webhook_events WHERE event_id = $1 LIMIT 1',
      [eventId]
    );
    if (seen.rows.length > 0) {
      await client.query('COMMIT');
      console.log('Yoco webhook duplicate:', { eventId, eventType, isItemised, userId });
      return c.json({ received: true, duplicate: true });
    }

    if (!isSuccessEvent || !userId) {
      console.warn('Yoco webhook ignored:', {
        eventId,
        eventType,
        isSuccessEvent,
        hasUserId: Boolean(userId),
        metadataKeys: Object.keys(metadata || {}),
      });
      await client.query('COMMIT');
      return c.json({ received: true, ignored: true });
    }

    const defaultAmount = isItemised ? ITEMISED_PRICE_CENTS : PRO_SUBSCRIPTION_CENTS;
    const invoiceReference = String(
      metadata?.invoiceReference ||
        metadata?.invoice_reference ||
        `INV-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${eventId.slice(-6).toUpperCase()}`
    );
    const rawAmount = Number(payloadObj?.amount ?? defaultAmount);
    const amountCents = Number.isFinite(rawAmount) ? Math.round(rawAmount) : defaultAmount;
    const currency = String(payloadObj?.currency || metadata?.currency || 'ZAR').toUpperCase();
    const planName = isItemised
      ? `Itemised Download (${metadata?.operation || 'merge'})`
      : 'InkPDF Pro (Monthly)';
    const amountZar = `R${(amountCents / 100).toFixed(2)}`;

    if (isItemised) {
      const operation = String(metadata?.operation || 'merge').trim();
      const artifactId = metadata?.artifactId ? String(metadata.artifactId).trim() : null;

      await client.query(
        `INSERT INTO download_entitlements (
           user_id, operation, artifact_id, transaction_id, amount_cents, currency, expires_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '24 hours')`,
        [userId, operation, artifactId, transactionId, amountCents, currency]
      );
    } else {
      const updatedSub = await client.query(
        `UPDATE subscriptions
         SET plan_type = 'pro',
             status = 'active',
             current_period_end = GREATEST(
               COALESCE(current_period_end, NOW()),
               NOW()
             ) + INTERVAL '30 days'
         WHERE id = (
           SELECT id FROM subscriptions
           WHERE user_id = $1
           ORDER BY created_at DESC
           LIMIT 1
         )
         RETURNING id`,
        [userId]
      );

      if (updatedSub.rowCount === 0) {
        await client.query(
          `INSERT INTO subscriptions (user_id, plan_type, status, current_period_end, created_at)
           VALUES ($1, 'pro', 'active', NOW() + INTERVAL '30 days', NOW())`,
          [userId]
        );
      }
    }

    const userRes = await client.query(
      'SELECT email FROM users WHERE id = $1 LIMIT 1',
      [userId]
    );
    const recipientEmail = String(metadata?.email || userRes.rows[0]?.email || '').trim();

    await client.query(
      `INSERT INTO billing_invoices (
         user_id, invoice_reference, transaction_id, amount_cents, currency, plan_name, status, issued_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'paid', NOW())
       ON CONFLICT (transaction_id)
       DO UPDATE SET
         user_id = EXCLUDED.user_id,
         invoice_reference = COALESCE(billing_invoices.invoice_reference, EXCLUDED.invoice_reference),
         amount_cents = EXCLUDED.amount_cents,
         currency = EXCLUDED.currency,
         plan_name = EXCLUDED.plan_name,
         status = 'paid',
         issued_at = COALESCE(billing_invoices.issued_at, NOW())`,
      [userId, invoiceReference, transactionId, amountCents, currency, planName]
    );

    await client.query(
      'INSERT INTO webhook_events (event_id, event_type, processed_at) VALUES ($1, $2, NOW())',
      [eventId, eventType]
    );

    await client.query('COMMIT');
    console.log('Yoco webhook committed:', {
      eventId,
      eventType,
      isItemised,
      userId,
      transactionId,
      invoiceReference,
    });

    if (recipientEmail) {
      await sendPaymentReceiptEmail({
        toEmail: recipientEmail,
        transactionId,
        reference: invoiceReference,
        amountZar,
        planName,
        senderCompany: c.env.SENDER_COMPANY || c.env.BRAND_COMPANY || 'InkPDF',
        logoUrl: c.env.BRAND_LOGO_URL || 'https://inkpdf.co/logo.png',
        env: c.env,
      }).catch((err) => {
        console.error('Failed to dispatch Yoco payment receipt email:', err);
      });
    }

    return c.json({ received: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Yoco webhook DB error:', {
      eventId,
      eventType,
      isItemised,
      userId,
      code: err?.code,
      message: err?.message,
    });
    return c.json({ error: 'Webhook processing failed' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

export default {
  fetch: app.fetch,
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          const result = await runWorkerEnvelopeMaintenance(env);
          console.log('Scheduled envelope maintenance complete:', {
            cron: event.cron,
            ...result,
          });
        } catch (err) {
          console.error('Scheduled envelope maintenance failed:', err);
        }
      })()
    );
  },
};
