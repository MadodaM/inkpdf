import { Hono } from 'hono';

const MAX_FLIPBOOK_PDF_BYTES = 25 * 1024 * 1024; // 25 MB
const ITEMIZED_PRICE_AMOUNT = 19.99;
const ITEMIZED_CURRENCY = 'ZAR';

const ALLOWED_EVENT_TYPES = new Set([
  'open',
  'page_view',
  'page_dwell',
  'link_click',
  'media_play',
]);

function isSafeHttpUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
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

function normalizeSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function normalizeHexColor(raw) {
  const s = String(raw || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : '#4f46e5';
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

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hashViewerIp(c) {
  const ip =
    c.req.header('CF-Connecting-IP') ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown';
  const day = new Date().toISOString().slice(0, 10);
  const salt = c.env.IP_HASH_SALT || c.env.JWT_SECRET || 'inkpdf-flipbook';
  return sha256Hex(`${day}:${salt}:${ip}`);
}

async function tryOptionalJwtPayload(c, requireJwtPayload) {
  const auth = c.req.header('Authorization') || '';
  if (!auth.trim()) return null;
  try {
    const { payload, errorResponse } = await requireJwtPayload(c, c.env);
    if (errorResponse) return null;
    return payload || null;
  } catch {
    return null;
  }
}

export async function markFlipbookPublished(
  client,
  { flipbookId, paymentRef = null, invoiceId = null }
) {
  if (invoiceId) {
    await client.query(
      `UPDATE flipbook_invoices
       SET status = 'paid',
           provider_ref = COALESCE($2, provider_ref),
           paid_at = COALESCE(paid_at, NOW())
       WHERE id = $1`,
      [invoiceId, paymentRef]
    );
  }

  const res = await client.query(
    `UPDATE flipbooks
     SET status = 'published',
         payment_ref = COALESCE($2, payment_ref),
         paid_at = COALESCE(paid_at, NOW()),
         published_at = COALESCE(published_at, NOW())
     WHERE id = $1
     RETURNING id, slug, title, status, paid_at, published_at`,
    [flipbookId, paymentRef || invoiceId || 'redeemed']
  );

  return res.rows[0] || null;
}

export function sanitizeHotspots(input) {
  if (!Array.isArray(input)) return [];
  return input
    .slice(0, 200)
    .map((spot) => {
      const url = isSafeHttpUrl(spot?.url) ? String(spot.url).trim() : '';
      if (!url) return null;
      const mediaType = ['link', 'video', 'audio'].includes(spot?.mediaType)
        ? spot.mediaType
        : 'link';
      return {
        id: String(spot?.id || crypto.randomUUID()).slice(0, 64),
        page: Math.max(1, Math.min(2000, Number(spot?.page) || 1)),
        label: String(spot?.label || 'Open').slice(0, 120),
        url,
        mediaType,
        x: Math.max(0, Math.min(100, Number(spot?.x) || 0)),
        y: Math.max(0, Math.min(100, Number(spot?.y) || 0)),
        w: Math.max(1, Math.min(100, Number(spot?.w) || 20)),
        h: Math.max(1, Math.min(100, Number(spot?.h) || 8)),
      };
    })
    .filter(Boolean);
}

function getBucket(env) {
  return env.FLIPBOOKS_BUCKET || env.ENVELOPES_BUCKET || null;
}

export function createFlipbookRoutes({ getDb, requireJwtPayload, isActiveProUser }) {
  const routes = new Hono();

  // POST /api/flipbooks — create preview flipbook (pay after preview)
  routes.post('/api/flipbooks', async (c) => {
    const { payload, errorResponse } = await requireJwtPayload(c, c.env);
    if (errorResponse) return errorResponse;

    const bucket = getBucket(c.env);
    if (!bucket) {
      return c.json({ error: 'Flipbook storage bucket is not configured.' }, 501);
    }

    let title = '';
    let slug = '';
    let accent = '#4f46e5';
    let layoutMode = 'spread';
    let popiaOptInUpload = false;
    let hotspotsInput = [];
    let pdfBytes = null;

    const ct = (c.req.header('Content-Type') || '').toLowerCase();
    try {
      if (ct.includes('multipart/form-data')) {
        const form = await c.req.formData();
        const file =
          form.get('file') || form.get('pdf') || form.get('document');
        if (!file || typeof file.arrayBuffer !== 'function') {
          return c.json({ error: 'Missing PDF file in form data.' }, 400);
        }
        if (typeof file.size === 'number' && file.size > MAX_FLIPBOOK_PDF_BYTES) {
          return c.json({ error: 'PDF exceeds 25 MB limit.' }, 413);
        }
        pdfBytes = new Uint8Array(await file.arrayBuffer());

        const rawMeta =
          form.get('metadata') ||
          form.get('payload') ||
          form.get('manifest') ||
          form.get('data');
        const meta =
          typeof rawMeta === 'string' && rawMeta.trim()
            ? JSON.parse(rawMeta)
            : {};

        title = String(
          form.get('title') ??
            form.get('publicationTitle') ??
            meta.title ??
            meta.publicationTitle ??
            ''
        ).trim();
        slug = normalizeSlug(form.get('slug') ?? meta.slug ?? title);
        accent = normalizeHexColor(
          form.get('accent') ??
            form.get('brandColor') ??
            meta.accent ??
            meta.brandColor
        );
        const rawLayout = form.get('layoutMode') ?? meta.layoutMode;
        layoutMode = rawLayout === 'single' ? 'single' : 'spread';
        const rawOptIn = form.get('popiaOptInUpload') ?? meta.popiaOptInUpload;
        popiaOptInUpload =
          rawOptIn === true || rawOptIn === 'true' || rawOptIn === '1';

        const rawSpots = form.get('hotspots') ?? meta.hotspots ?? [];
        hotspotsInput =
          typeof rawSpots === 'string' ? JSON.parse(rawSpots) : rawSpots;
      } else {
        const body = await c.req.json();
        title = String(body?.title ?? body?.publicationTitle ?? '').trim();
        slug = normalizeSlug(body?.slug ?? title);
        accent = normalizeHexColor(body?.accent ?? body?.brandColor);
        layoutMode = body?.layoutMode === 'single' ? 'single' : 'spread';
        popiaOptInUpload = Boolean(body?.popiaOptInUpload);
        hotspotsInput = body?.hotspots || [];
        pdfBytes = decodeBase64Pdf(body?.pdfBase64);
      }
    } catch {
      return c.json({ error: 'Invalid flipbook publish payload.' }, 400);
    }

    if (!title) return c.json({ error: 'Publication title is required.' }, 400);
    if (!slug) return c.json({ error: 'Valid slug is required.' }, 400);
    if (!pdfBytes || pdfBytes.byteLength === 0) {
      return c.json({ error: 'PDF file is required.' }, 400);
    }
    if (pdfBytes.byteLength > MAX_FLIPBOOK_PDF_BYTES) {
      return c.json({ error: 'PDF exceeds 25 MB limit.' }, 413);
    }
    if (!startsWithPdfHeader(pdfBytes)) {
      return c.json({ error: 'Uploaded file is not a valid PDF.' }, 415);
    }

    const hotspots = sanitizeHotspots(hotspotsInput);
    const id = crypto.randomUUID();
    const r2Key = `flipbooks/${payload.userId}/${id}/source.pdf`;

    let client;
    try {
      const isPro =
        typeof isActiveProUser === 'function'
          ? await isActiveProUser(c.env, payload.userId)
          : false;
      client = await getDb(c.env);

      await bucket.put(r2Key, pdfBytes, {
        httpMetadata: {
          contentType: 'application/pdf',
          cacheControl: 'private, max-age=60',
        },
        customMetadata: {
          flipbookId: id,
          ownerUserId: String(payload.userId),
          layoutMode,
          popiaOptInUpload: String(popiaOptInUpload),
        },
      });

      const initialStatus = isPro ? 'published' : 'preview';
      const billingMode = isPro ? 'pro_included' : 'itemized';
      const priceAmount = isPro ? 0 : ITEMIZED_PRICE_AMOUNT;

      const res = await client.query(
        `INSERT INTO flipbooks (
           id, owner_user_id, slug, title, accent, r2_key, r2_pdf_key,
           hotspots_json, status, billing_mode, price_amount, currency, published_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $6, $7::jsonb, $8, $9, $10, $11, $12)
         RETURNING id, slug, title, accent, status, billing_mode, price_amount, currency, published_at`,
        [
          id,
          payload.userId,
          slug,
          title,
          accent,
          r2Key,
          JSON.stringify(hotspots),
          initialStatus,
          billingMode,
          priceAmount,
          ITEMIZED_CURRENCY,
          isPro ? new Date().toISOString() : null,
        ]
      );

      const appBase = (c.env.APP_BASE_URL || 'https://inkpdf.co').replace(/\/+$/, '');
      const row = res.rows[0];
      const requiresPayment = row.status !== 'published';

      return c.json(
        {
          id: row.id,
          slug: row.slug,
          title: row.title,
          accent: row.accent,
          brandColor: row.accent,
          layoutMode,
          popiaOptInUpload,
          status: row.status,
          billingMode: row.billing_mode,
          requiresPayment,
          amount: Number(row.price_amount),
          currency: row.currency,
          previewUrl: `${appBase}/flipbook/${encodeURIComponent(row.slug)}?preview=1`,
          url: requiresPayment ? null : `${appBase}/flipbook/${encodeURIComponent(row.slug)}`,
          checkoutEndpoint: requiresPayment ? `/api/flipbooks/${row.id}/checkout` : null,
          publishedAt: row.published_at,
        },
        201
      );
    } catch (err) {
      if (err?.code === '23505') {
        return c.json({ error: 'Slug is already in use. Choose another slug.' }, 409);
      }
      console.error('Create flipbook error:', err);
      return c.json({ error: 'Failed to create flipbook preview.' }, 500);
    } finally {
      if (client) await client.end().catch(() => {});
    }
  });

  // POST /api/flipbooks/:id/checkout — create 19.99 ZAR itemized invoice after preview
  routes.post('/api/flipbooks/:id/checkout', async (c) => {
    const { payload, errorResponse } = await requireJwtPayload(c, c.env);
    if (errorResponse) return errorResponse;

    const flipbookId = String(c.req.param('id') || '').trim();
    if (!flipbookId) return c.json({ error: 'Missing flipbook id.' }, 400);

    let client;
    try {
      client = await getDb(c.env);
      const fbRes = await client.query(
        `SELECT id, owner_user_id, slug, title, status, price_amount, currency, paid_at
         FROM flipbooks
         WHERE id = $1
         LIMIT 1`,
        [flipbookId]
      );
      if (fbRes.rows.length === 0) {
        return c.json({ error: 'Flipbook not found.' }, 404);
      }

      const fb = fbRes.rows[0];
      if (String(fb.owner_user_id) !== String(payload.userId)) {
        return c.json({ error: 'Forbidden.' }, 403);
      }

      const appBase = (c.env.APP_BASE_URL || 'https://inkpdf.co').replace(/\/+$/, '');
      if (fb.status === 'published' && fb.paid_at) {
        return c.json({
          alreadyPaid: true,
          status: 'published',
          url: `${appBase}/flipbook/${encodeURIComponent(fb.slug)}`,
        });
      }

      const invoiceId = `inv_${crypto.randomUUID().replace(/-/g, '')}`;
      const amount = Number(fb.price_amount || ITEMIZED_PRICE_AMOUNT);
      const currency = fb.currency || ITEMIZED_CURRENCY;

      await client.query(
        `INSERT INTO flipbook_invoices (id, flipbook_id, owner_user_id, amount, currency, status, provider)
         VALUES ($1, $2, $3, $4, $5, 'pending', 'inkpdf_gateway')`,
        [invoiceId, fb.id, payload.userId, amount, currency]
      );

      return c.json({
        invoiceId,
        flipbookId: fb.id,
        slug: fb.slug,
        amount,
        currency,
        status: 'pending',
        returnUrl: `${appBase}/flipbook/${encodeURIComponent(fb.slug)}?paid=1`,
        cancelUrl: `${appBase}/flipbook/${encodeURIComponent(fb.slug)}?preview=1`,
      });
    } catch (err) {
      console.error('Flipbook checkout error:', err);
      return c.json({ error: 'Failed to create flipbook checkout.' }, 500);
    } finally {
      if (client) await client.end().catch(() => {});
    }
  });

  // Shared handler: mark flipbook published upon entitlement redemption
  async function handleRedeemEntitlement(c, explicitFlipbookId = '') {
    const { payload, errorResponse } = await requireJwtPayload(c, c.env);
    if (errorResponse) return errorResponse;

    let body = {};
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }

    const flipbookId = String(
      explicitFlipbookId || body?.flipbookId || body?.jobId || body?.artifactId || ''
    ).trim();
    const invoiceId = String(body?.invoiceId || '').trim() || null;
    const invoiceReference =
      String(body?.invoiceReference || body?.reference || '').trim() || null;

    if (!flipbookId) {
      return c.json({ error: 'Missing flipbookId or jobId.' }, 400);
    }

    let client;
    try {
      client = await getDb(c.env);
      const fbRes = await client.query(
        `SELECT id, owner_user_id, slug, status, paid_at
         FROM flipbooks
         WHERE id = $1
         LIMIT 1`,
        [flipbookId]
      );
      if (fbRes.rows.length === 0) {
        return c.json({ error: 'Flipbook not found.' }, 404);
      }

      const fb = fbRes.rows[0];
      if (String(fb.owner_user_id) !== String(payload.userId)) {
        return c.json({ error: 'Forbidden.' }, 403);
      }

      await client.query('BEGIN');
      const updated = await markFlipbookPublished(client, {
        flipbookId: fb.id,
        paymentRef: invoiceReference || invoiceId || `redeem_${payload.userId}`,
        invoiceId,
      });
      await client.query('COMMIT');

      const appBase = (c.env.APP_BASE_URL || 'https://inkpdf.co').replace(/\/+$/, '');
      const redemptionToken = `fb_red_${crypto.randomUUID().replace(/-/g, '')}`;

      return c.json(
        {
          ok: true,
          jobId: updated.id,
          flipbookId: updated.id,
          slug: updated.slug,
          status: updated.status,
          invoiceReference: invoiceReference || invoiceId || null,
          redemptionToken,
          url: `${appBase}/flipbook/${encodeURIComponent(updated.slug)}`,
          publishedAt: updated.published_at,
        },
        200
      );
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      console.error('Flipbook redeem error:', err);
      return c.json({ error: 'Failed to redeem flipbook entitlement.' }, 500);
    } finally {
      if (client) await client.end().catch(() => {});
    }
  }

  routes.post('/api/flipbooks/redeem', (c) => handleRedeemEntitlement(c));
  routes.post('/api/flipbooks/:id/redeem', (c) =>
    handleRedeemEntitlement(c, c.req.param('id'))
  );

  // POST /api/flipbooks/webhook — idempotent payment confirmation to publish
  routes.post('/api/flipbooks/webhook', async (c) => {
    const expectedSecret = c.env.FLIPBOOK_WEBHOOK_SECRET || c.env.PAYMENT_WEBHOOK_SECRET;
    if (expectedSecret) {
      const provided = c.req.header('X-Webhook-Secret') || '';
      if (provided !== expectedSecret) {
        return c.json({ error: 'Invalid webhook signature.' }, 401);
      }
    }

    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON payload.' }, 400);
    }

    const invoiceId = String(body?.invoiceId || '').trim();
    const providerRef = String(body?.providerRef || body?.reference || '').trim() || null;
    const paid = body?.status === 'paid' || body?.paid === true;

    if (!invoiceId) return c.json({ error: 'Missing invoiceId.' }, 400);
    if (!paid) return c.json({ ok: true, ignored: true }, 200);

    let client;
    try {
      client = await getDb(c.env);
      await client.query('BEGIN');

      const invRes = await client.query(
        `SELECT id, flipbook_id, status
         FROM flipbook_invoices
         WHERE id = $1
         LIMIT 1`,
        [invoiceId]
      );
      if (invRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return c.json({ error: 'Invoice not found.' }, 404);
      }

      const inv = invRes.rows[0];
      const updated = await markFlipbookPublished(client, {
        flipbookId: inv.flipbook_id,
        paymentRef: providerRef || inv.id,
        invoiceId: inv.id,
      });

      await client.query('COMMIT');
      return c.json(
        {
          ok: true,
          invoiceId: inv.id,
          flipbookId: inv.flipbook_id,
          status: updated?.status || 'published',
        },
        200
      );
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      console.error('Flipbook webhook error:', err);
      return c.json({ error: 'Failed to process webhook.' }, 500);
    } finally {
      if (client) await client.end().catch(() => {});
    }
  });

  // GET /api/flipbooks/:slug — public manifest (owner can preview unpaid)
  routes.get('/api/flipbooks/:slug', async (c) => {
    const slug = normalizeSlug(c.req.param('slug'));
    if (!slug) return c.json({ error: 'Invalid slug.' }, 400);

    const payload = await tryOptionalJwtPayload(c, requireJwtPayload);

    let client;
    try {
      client = await getDb(c.env);
      const res = await client.query(
        `SELECT id, owner_user_id, slug, title, accent, hotspots_json, status, price_amount, currency, published_at
         FROM flipbooks
         WHERE slug = $1
         LIMIT 1`,
        [slug]
      );
      if (res.rows.length === 0) {
        return c.json({ error: 'Flipbook not found.' }, 404);
      }

      const row = res.rows[0];
      const isOwner = payload && String(row.owner_user_id) === String(payload.userId);
      if (row.status !== 'published' && !isOwner) {
        return c.json(
          {
            error: 'Flipbook requires itemized payment before public viewing.',
            code: 'PAYMENT_REQUIRED',
            status: row.status,
            amount: Number(row.price_amount || ITEMIZED_PRICE_AMOUNT),
            currency: row.currency || ITEMIZED_CURRENCY,
          },
          402
        );
      }

      const apiBase = (c.env.API_BASE_URL || 'https://api.inkpdf.co').replace(/\/+$/, '');
      const appBase = (c.env.APP_BASE_URL || 'https://inkpdf.co').replace(/\/+$/, '');
      if (row.status === 'published') {
        c.header('Cache-Control', 'public, max-age=60, s-maxage=300');
      } else {
        c.header('Cache-Control', 'private, no-store');
      }

      return c.json(
        {
          id: row.id,
          slug: row.slug,
          title: row.title,
          accent: row.accent,
          brandColor: row.accent,
          status: row.status,
          isPreview: row.status !== 'published',
          amount: Number(row.price_amount || ITEMIZED_PRICE_AMOUNT),
          currency: row.currency || ITEMIZED_CURRENCY,
          hotspots: sanitizeHotspots(row.hotspots_json),
          pdfUrl: `${apiBase}/api/flipbooks/${encodeURIComponent(row.slug)}/pdf`,
          url: row.status === 'published' ? `${appBase}/flipbook/${encodeURIComponent(row.slug)}` : null,
          publishedAt: row.published_at,
        },
        200
      );
    } catch (err) {
      console.error('Get flipbook manifest error:', err);
      return c.json({ error: 'Failed to load flipbook.' }, 500);
    } finally {
      if (client) await client.end().catch(() => {});
    }
  });

  // GET /api/flipbooks/:slug/pdf — stream published PDF from R2 (owner can preview unpaid)
  routes.get('/api/flipbooks/:slug/pdf', async (c) => {
    const slug = normalizeSlug(c.req.param('slug'));
    if (!slug) return c.json({ error: 'Invalid slug.' }, 400);

    const bucket = getBucket(c.env);
    if (!bucket) {
      return c.json({ error: 'Flipbook storage bucket is not configured.' }, 501);
    }

    const payload = await tryOptionalJwtPayload(c, requireJwtPayload);

    let client;
    try {
      client = await getDb(c.env);
      const res = await client.query(
        `SELECT owner_user_id, status, r2_key, r2_pdf_key
         FROM flipbooks
         WHERE slug = $1
         LIMIT 1`,
        [slug]
      );
      if (res.rows.length === 0) return c.json({ error: 'Flipbook not found.' }, 404);

      const row = res.rows[0];
      const isOwner = payload && String(row.owner_user_id) === String(payload.userId);
      if (row.status !== 'published' && !isOwner) {
        return c.json({ error: 'Payment required to access PDF.' }, 402);
      }

      const key = row.r2_pdf_key || row.r2_key;
      const obj = await bucket.get(key);
      if (!obj) return c.json({ error: 'PDF object not found.' }, 404);

      return new Response(obj.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Cache-Control':
            row.status === 'published'
              ? 'public, max-age=300, s-maxage=3600'
              : 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (err) {
      console.error('Get flipbook PDF error:', err);
      return c.json({ error: 'Failed to load flipbook PDF.' }, 500);
    } finally {
      if (client) await client.end().catch(() => {});
    }
  });

  // POST /api/flipbooks/:id/events — rate-limited reader telemetry (published only)
  routes.post('/api/flipbooks/:id/events', async (c) => {
    const flipbookId = String(c.req.param('id') || '').trim();
    if (!flipbookId) return c.json({ error: 'Missing flipbook id.' }, 400);

    let body;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON payload.' }, 400);
    }

    const type = String(body?.type || '').trim();
    if (!ALLOWED_EVENT_TYPES.has(type)) {
      return c.json({ error: 'Unsupported event type.' }, 400);
    }

    const dwellMs = Math.max(0, Math.min(300_000, Number(body?.dwellMs) || 0));
    const hotspotId =
      typeof body?.hotspotId === 'string' && body.hotspotId.trim()
        ? body.hotspotId.trim().slice(0, 64)
        : null;
    const targetUrl =
      typeof body?.url === 'string' && isSafeHttpUrl(body.url)
        ? body.url.trim().slice(0, 500)
        : null;

    const ipHash = await hashViewerIp(c);
    const today = new Date().toISOString().slice(0, 10);

    let client;
    try {
      client = await getDb(c.env);

      const exists = await client.query(
        `SELECT id, status FROM flipbooks WHERE id = $1 LIMIT 1`,
        [flipbookId]
      );
      if (exists.rows.length === 0) {
        return c.json({ error: 'Flipbook not found.' }, 404);
      }
      if (exists.rows[0].status !== 'published') {
        return new Response(null, { status: 204 });
      }

      await client.query('BEGIN');

      const openInc = type === 'open' ? 1 : 0;
      const viewInc = type === 'page_view' ? 1 : 0;
      const clickInc = type === 'link_click' || type === 'media_play' ? 1 : 0;

      await client.query(
        `INSERT INTO flipbook_daily_stats (flipbook_id, stat_date, opens, page_views, clicks, dwell_ms)
         VALUES ($1, $2::date, $3, $4, $5, $6)
         ON CONFLICT (flipbook_id, stat_date)
         DO UPDATE SET
           opens = flipbook_daily_stats.opens + EXCLUDED.opens,
           page_views = flipbook_daily_stats.page_views + EXCLUDED.page_views,
           clicks = flipbook_daily_stats.clicks + EXCLUDED.clicks,
           dwell_ms = flipbook_daily_stats.dwell_ms + EXCLUDED.dwell_ms`,
        [flipbookId, today, openInc, viewInc, clickInc, dwellMs]
      );

      if ((type === 'link_click' || type === 'media_play') && hotspotId) {
        await client.query(
          `INSERT INTO flipbook_hotspot_clicks (flipbook_id, hotspot_id, url, clicks)
           VALUES ($1, $2, $3, 1)
           ON CONFLICT (flipbook_id, hotspot_id)
           DO UPDATE SET
             clicks = flipbook_hotspot_clicks.clicks + 1,
             url = COALESCE(EXCLUDED.url, flipbook_hotspot_clicks.url)`,
          [flipbookId, hotspotId, targetUrl]
        );
      }

      await client.query('COMMIT');
      return c.json({ ok: true, viewerHash: ipHash.slice(0, 12) }, 202);
    } catch (err) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      console.error('Flipbook event error:', err);
      return c.json({ error: 'Failed to record event.' }, 500);
    } finally {
      if (client) await client.end().catch(() => {});
    }
  });

  // GET /api/flipbooks/:id/analytics — owner-only summary
  routes.get('/api/flipbooks/:id/analytics', async (c) => {
    const { payload, errorResponse } = await requireJwtPayload(c, c.env);
    if (errorResponse) return errorResponse;

    const flipbookId = String(c.req.param('id') || '').trim();
    if (!flipbookId) return c.json({ error: 'Missing flipbook id.' }, 400);

    let client;
    try {
      client = await getDb(c.env);
      const ownerRes = await client.query(
        `SELECT id, slug, title, owner_user_id, status
         FROM flipbooks
         WHERE id = $1
         LIMIT 1`,
        [flipbookId]
      );
      if (ownerRes.rows.length === 0) {
        return c.json({ error: 'Flipbook not found.' }, 404);
      }
      if (String(ownerRes.rows[0].owner_user_id) !== String(payload.userId)) {
        return c.json({ error: 'Forbidden.' }, 403);
      }

      const dailyRes = await client.query(
        `SELECT stat_date, opens, page_views, clicks, dwell_ms
         FROM flipbook_daily_stats
         WHERE flipbook_id = $1
         ORDER BY stat_date DESC
         LIMIT 30`,
        [flipbookId]
      );

      const clicksRes = await client.query(
        `SELECT hotspot_id, url, clicks
         FROM flipbook_hotspot_clicks
         WHERE flipbook_id = $1
         ORDER BY clicks DESC
         LIMIT 25`,
        [flipbookId]
      );

      const totals = dailyRes.rows.reduce(
        (acc, r) => ({
          opens: acc.opens + Number(r.opens || 0),
          pageViews: acc.pageViews + Number(r.page_views || 0),
          clicks: acc.clicks + Number(r.clicks || 0),
          dwellMs: acc.dwellMs + Number(r.dwell_ms || 0),
        }),
        { opens: 0, pageViews: 0, clicks: 0, dwellMs: 0 }
      );

      return c.json({
        flipbook: {
          id: ownerRes.rows[0].id,
          slug: ownerRes.rows[0].slug,
          title: ownerRes.rows[0].title,
          status: ownerRes.rows[0].status,
        },
        totals,
        daily: dailyRes.rows,
        topLinks: clicksRes.rows,
      });
    } catch (err) {
      console.error('Flipbook analytics error:', err);
      return c.json({ error: 'Failed to load analytics.' }, 500);
    } finally {
      if (client) await client.end().catch(() => {});
    }
  });

  return routes;
}