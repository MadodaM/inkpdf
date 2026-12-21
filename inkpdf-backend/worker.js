import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { sign, verify } from 'hono/jwt';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import bcrypt from 'bcryptjs';
import { Client } from 'pg';

const app = new Hono();
const APPLE_JWKS = createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));

const MAX_PROXY_PDF_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_CONVERT_FILE_BYTES = 25 * 1024 * 1024; // 25 MB
const PROXY_FETCH_TIMEOUT_MS = 12000;
const CONVERT_TIMEOUT_MS = 30000;
const ALLOWED_OFFICE_FORMATS = new Set(['docx', 'xlsx', 'pptx']);
const PRO_ONLY_OPERATIONS = new Set([
  'redact_watermark',
  'burn_in_redact',
  'blind_cv_redact',
  'watermark_pdf',
  'pdf_to_office',
  'in_doc_edit',
]);

// Constant-time string comparison for signature verification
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

// Verify Yoco Standard Webhooks HMAC-SHA256 signature using Web Crypto
async function verifyYocoSignature(rawBody, headers, secret) {
  const webhookId = headers.get('webhook-id');
  const webhookTimestamp = headers.get('webhook-timestamp');
  const webhookSignature = headers.get('webhook-signature');

  if (!rawBody || !webhookId || !webhookTimestamp || !webhookSignature || !secret) {
    return false;
  }

  // Reject stale timestamps (> 5 minutes) to mitigate replay attacks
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

function evaluateProSubscription(row) {
  if (!row || row.status !== 'active') return false;
  const isProPlan = Boolean(row.plan_type?.toLowerCase().includes('pro'));
  if (!isProPlan) return false;

  if (!row.current_period_end) return true;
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

// CORS Middleware (includes Chrome Extension origins)
app.use('*', async (c, next) => {
  const allowed = (
    c.env.ALLOWED_ORIGINS ||
    'https://inkpdf.madoda.workers.dev,https://inkpdf.co,https://www.inkpdf.co'
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const origin = c.req.header('Origin') || '';
  const allowOrigin = isAllowedOrigin(origin, allowed) ? origin : allowed[0] || '*';

  const corsMiddleware = cors({
    origin: allowOrigin,
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
    credentials: !allowOrigin.startsWith('chrome-extension://'),
  });
  return corsMiddleware(c, next);
});

// Database Helper
async function getDb(env) {
  const client = new Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  return client;
}

// OAuth User Lookup / Creation Helper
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

// Remote PDF Proxy Route (avoids browser/extension CORS blocks & enforces 25 MB limit)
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

  if (!c.env.CONVERTER_SERVICE_URL) {
    return c.json(
      { error: 'Web-to-PDF conversion engine is not configured (missing CONVERTER_SERVICE_URL).' },
      501
    );
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CONVERT_TIMEOUT_MS);

  try {
    const formData = new FormData();
    formData.append('url', parsedTarget.toString());

    const headers = {};
    if (c.env.CONVERTER_API_KEY) {
      headers.Authorization = `Bearer ${c.env.CONVERTER_API_KEY}`;
    }

    const upstream = await fetch(`${c.env.CONVERTER_SERVICE_URL}/forms/chromium/convert/url`, {
      method: 'POST',
      headers,
      body: formData,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!upstream.ok) {
      return c.json({ error: `Web page renderer returned ${upstream.status}` }, 502);
    }

    const pdfBytes = new Uint8Array(await upstream.arrayBuffer());
    if (pdfBytes.byteLength > MAX_CONVERT_FILE_BYTES) {
      return c.json({ error: 'Generated PDF exceeds 25 MB limit' }, 413);
    }
    if (!startsWithPdfHeader(pdfBytes)) {
      return c.json({ error: 'Renderer did not return a valid PDF' }, 502);
    }

    return new Response(pdfBytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(pdfBytes.byteLength),
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    clearTimeout(timeoutId);
    const isTimeout = err?.name === 'AbortError';
    return c.json(
      { error: isTimeout ? 'Web page PDF conversion timed out' : 'Failed to convert web page to PDF' },
      isTimeout ? 504 : 502
    );
  }
});

// Tier 2 Format Conversion: PDF -> Word / Excel / PowerPoint (Pro-gated stateless bridge)
app.post('/api/convert/pdf-to-office', async (c) => {
  const { errorResponse } = await enforceProRoute(
    c,
    'pdf_to_office',
    'InkPDF Pro subscription is required for PDF to Word, Excel, or PowerPoint conversion.'
  );
  if (errorResponse) return errorResponse;

  if (!c.env.CONVERTER_SERVICE_URL) {
    return c.json(
      { error: 'Office conversion engine is not configured (missing CONVERTER_SERVICE_URL).' },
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
  const targetFormat = String(formData.get('targetFormat') || 'docx').toLowerCase().trim();

  if (!file || typeof file.arrayBuffer !== 'function') {
    return c.json({ error: 'Missing PDF file in form data' }, 400);
  }

  if (!ALLOWED_OFFICE_FORMATS.has(targetFormat)) {
    return c.json({ error: 'Unsupported target format. Use docx, xlsx, or pptx.' }, 400);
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

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CONVERT_TIMEOUT_MS);

  try {
    const forwardForm = new FormData();
    forwardForm.append(
      'files',
      new Blob([rawBytes], { type: 'application/pdf' }),
      file.name || 'document.pdf'
    );
    forwardForm.append('targetFormat', targetFormat);

    const headers = {};
    if (c.env.CONVERTER_API_KEY) {
      headers.Authorization = `Bearer ${c.env.CONVERTER_API_KEY}`;
    }

    const upstream = await fetch(`${c.env.CONVERTER_SERVICE_URL}/forms/libreoffice/convert`, {
      method: 'POST',
      headers,
      body: forwardForm,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!upstream.ok) {
      return c.json({ error: `Office conversion service returned ${upstream.status}` }, 502);
    }

    const convertedBytes = new Uint8Array(await upstream.arrayBuffer());
    return new Response(convertedBytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(convertedBytes.byteLength),
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    clearTimeout(timeoutId);
    const isTimeout = err?.name === 'AbortError';
    return c.json(
      { error: isTimeout ? 'Office conversion timed out' : 'Failed to convert PDF to Office format' },
      isTimeout ? 504 : 502
    );
  }
});

// Tier 3 In-Document Text & Image Editing: Pro-gated bridge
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

    const upstream = await fetch(`${c.env.CONVERTER_SERVICE_URL}/edit/apply`, {
      method: 'POST',
      headers,
      body: forwardForm,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!upstream.ok) {
      return c.json({ error: `Edit service returned ${upstream.status}` }, 502);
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

// Tier 3 Redaction: Pro-gated server-side flatten/redact bridge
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

    const upstream = await fetch(`${c.env.CONVERTER_SERVICE_URL}/redact/flatten`, {
      method: 'POST',
      headers,
      body: forwardForm,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!upstream.ok) {
      return c.json({ error: `Redaction service returned ${upstream.status}` }, 502);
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
  } catch (err) {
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
  } catch (err) {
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
      'SELECT plan_type AS plan_name, status, current_period_end FROM subscriptions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
      [payload.userId]
    );

    if (res.rows.length === 0) {
      return c.json({ plan_name: 'InkPDF Free Plan', status: 'active', current_period_end: null });
    }

    const row = res.rows[0];
    const isProPlan = Boolean(row.plan_name?.toLowerCase().includes('pro'));
    const periodEndMs = row.current_period_end ? new Date(row.current_period_end).getTime() : null;
    const isExpired =
      isProPlan &&
      row.status === 'active' &&
      periodEndMs !== null &&
      !Number.isNaN(periodEndMs) &&
      periodEndMs <= Date.now();

    return c.json({
      ...row,
      status: isExpired ? 'expired' : row.status,
    });
  } catch {
    return c.json({ plan_name: 'InkPDF Free Plan', status: 'active', current_period_end: null });
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// 24-Hour Usage Quota Status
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

    const usageRes = await client.query(
      `SELECT COUNT(*) FROM usage_logs WHERE user_id = $1 AND logged_at >= NOW() - INTERVAL '24 hours'`,
      [payload.userId]
    );

    const usedToday = parseInt(usageRes.rows[0].count, 10);
    const dailyLimit = 3;

    return c.json({
      isPro,
      canUseRedaction: isPro,
      usedToday,
      dailyLimit,
      remaining: isPro ? 'Unlimited' : Math.max(0, dailyLimit - usedToday),
    });
  } catch {
    return c.json({ error: 'Failed to fetch usage status.' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Record & Enforce 24-Hour Usage Quota + Pro-Only Operations
app.post('/api/usage/log', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  let body = {};
  try {
    body = await c.req.json();
  } catch (_) {
    body = {};
  }
  const operation =
    typeof body.operation === 'string' && body.operation.trim()
      ? body.operation.trim().slice(0, 64)
      : 'pdf_operation';
  const requiresPro = PRO_ONLY_OPERATIONS.has(operation);

  let client;
  try {
    client = await getDb(c.env);
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [payload.userId]);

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
          error:
            'Burn-in redaction, blind-CV scrubbing, in-document editing, and watermarks require InkPDF Pro (R150/month ZAR).',
          code: 'PRO_REQUIRED',
          operation,
          isPro: false,
          plan: 'InkPDF Pro (ZAR)',
          amountZar: 150,
          checkoutEndpoint: '/api/create-checkout-session',
        },
        403
      );
    }

    const dailyLimit = 3;
    const usageRes = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM usage_logs
       WHERE user_id = $1
         AND logged_at >= NOW() - INTERVAL '24 hours'`,
      [payload.userId]
    );
    const usedToday = usageRes.rows[0].count;

    if (!isPro && usedToday >= dailyLimit) {
      await client.query('ROLLBACK');
      return c.json(
        {
          error:
            'Daily free quota of 3 operations in 24 hours reached. Upgrade to InkPDF Pro for unlimited operations.',
          code: 'QUOTA_EXCEEDED',
          isPro: false,
          usedToday,
          dailyLimit,
          remaining: 0,
        },
        429
      );
    }

    await client.query(
      `INSERT INTO usage_logs (user_id, operation, logged_at)
       VALUES ($1, $2, NOW())`,
      [payload.userId, operation]
    );

    await client.query('COMMIT');

    const nextUsed = usedToday + 1;
    return c.json({
      allowed: true,
      operation,
      isPro,
      usedToday: nextUsed,
      dailyLimit,
      remaining: isPro ? 'Unlimited' : Math.max(0, dailyLimit - nextUsed),
    });
  } catch (err) {
    console.log('USAGE_LOG_500:', err?.message || String(err), 'CODE:', err?.code || 'none');
    if (client) await client.query('ROLLBACK').catch(() => {});
    return c.json({ error: 'Failed to record usage quota.' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Yoco Checkout Session Endpoint (R150.00 ZAR / month)
app.post('/api/create-checkout-session', async (c) => {
  const { payload, errorResponse } = await requireJwtPayload(c, c.env);
  if (errorResponse) return errorResponse;

  if (!c.env.YOCO_SECRET_KEY) {
    return c.json({ error: 'Payment gateway is not configured' }, 501);
  }

  let client;
  try {
    client = await getDb(c.env);
    const userRes = await client.query('SELECT email FROM users WHERE id = $1', [payload.userId]);
    const email = userRes.rows[0]?.email;
    if (!email) {
      return c.json({ error: 'Account email not found for checkout' }, 400);
    }

    const appOrigin = c.env.APP_URL || 'https://inkpdf.co';
    const reference = `INKPDF-PRO-${payload.userId}-${Date.now()}`;

    const response = await fetch('https://payments.yoco.com/api/checkouts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${c.env.YOCO_SECRET_KEY}`,
      },
      body: JSON.stringify({
        amount: 15000, // R150.00 in ZAR cents
        currency: 'ZAR',
        successUrl: `${appOrigin}/?payment=success`,
        cancelUrl: `${appOrigin}/?payment=cancelled`,
        failureUrl: `${appOrigin}/?payment=cancelled`,
        metadata: {
          userId: String(payload.userId),
          email,
          plan: 'InkPDF Pro (ZAR)',
          provider: 'yoco',
          reference,
        },
      }),
    });

    const data = await response.json().catch(() => ({}));
    const checkoutUrl = data.redirectUrl;

    if (!response.ok || !checkoutUrl) {
      return c.json(
        { error: data.displayMessage || data.message || 'Failed to initialize payment session' },
        500
      );
    }

    return c.json({
      url: checkoutUrl,
      checkoutId: data.id || null,
      reference,
      provider: 'yoco',
    });
  } catch (err) {
    console.log('YOCO_CHECKOUT_500:', err?.message || String(err));
    return c.json({ error: 'Failed to create payment session.' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

// Yoco Webhook Endpoint (Standard Webhooks HMAC-SHA256 verified)
app.post('/api/webhook', async (c) => {
  const rawBody = await c.req.text();
  const isValid = await verifyYocoSignature(
    rawBody,
    c.req.raw.headers,
    c.env.YOCO_WEBHOOK_SECRET
  );
  if (!isValid) {
    return c.json({ error: 'Invalid webhook signature' }, 401);
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch (_) {
    return c.json({ error: 'Invalid JSON payload' }, 400);
  }

  const eventType = String(event.type || '').toLowerCase();
  const txData = event.payload || {};
  const metadata = txData.metadata || {};

  let client;
  try {
    client = await getDb(c.env);

    if (eventType === 'payment.succeeded') {
      const userId = metadata.userId;
      const currency = String(txData.currency || '').toUpperCase();
      const amount = Number(txData.amount || 0);
      const txId = String(txData.id || metadata.checkoutId || metadata.reference || '');

      if (userId && txId && currency === 'ZAR' && amount >= 15000) {
        await client.query(
          `INSERT INTO subscriptions (user_id, walletdoc_transaction_id, plan_type, status, current_period_end)
           VALUES ($1, $2, $3, $4, NOW() + INTERVAL '30 days')
           ON CONFLICT (walletdoc_transaction_id) DO UPDATE
           SET status = EXCLUDED.status, current_period_end = NOW() + INTERVAL '30 days'`,
          [userId, txId, 'InkPDF Pro (ZAR)', 'active']
        );
      }
    } else if (eventType === 'payment.failed' || eventType === 'refund.succeeded') {
      const customerEmail = String(metadata.email || '').toLowerCase().trim();
      if (customerEmail) {
        await client.query(
          `UPDATE subscriptions s
           SET status = 'inactive'
           FROM users u
           WHERE s.user_id = u.id
             AND LOWER(u.email) = $1`,
          [customerEmail]
        );
      }
    }

    return c.json({ received: true });
  } catch (err) {
    console.log('YOCO_WEBHOOK_500:', err?.message || String(err));
    return c.json({ error: 'Webhook handling failed.' }, 500);
  } finally {
    if (client) await client.end().catch(() => {});
  }
});

export default app;