import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { jwt, sign, verify } from 'hono/jwt';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import bcrypt from 'bcryptjs';
import { Client } from 'pg';

const app = new Hono();
const APPLE_JWKS = createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));

// Constant-time string comparison for HMAC verification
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

// Verify Paystack webhook HMAC-SHA512 signature using Web Crypto
async function verifyPaystackSignature(rawBody, signatureHeader, secretKey) {
  if (!rawBody || !signatureHeader || !secretKey) return false;

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secretKey),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign']
  );

  const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(rawBody));
  const computedHex = Array.from(new Uint8Array(sigBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return timingSafeEqual(computedHex.toLowerCase(), signatureHeader.trim().toLowerCase());
}

// CORS Middleware
app.use('*', async (c, next) => {
  const allowed = (
    c.env.ALLOWED_ORIGINS ||
    'https://inkpdf.madoda.workers.dev,https://inkpdf.co,https://www.inkpdf.co'
  )
    .split(',')
    .map((s) => s.trim());
  const origin = c.req.header('Origin');

  const corsMiddleware = cors({
    origin: allowed.includes(origin) ? origin : allowed[0],
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
    credentials: true,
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

// Health Check
app.get('/api/health', async (c) => {
  try {
    const client = await getDb(c.env);
    const res = await client.query('SELECT NOW()');
    await client.end();
    return c.json({
      status: 'success',
      domain: 'inkpdf.co',
      message: 'InkPDF API running natively on Cloudflare Worker',
      timestamp: res.rows[0].now,
    });
  } catch (err) {
    return c.json({ status: 'error', message: err.message }, 500);
  }
});

// User Registration
app.post('/api/auth/register', async (c) => {
  const { email, password } = await c.req.json();
  if (!email || !password) return c.json({ error: 'Email and password required' }, 400);

  const client = await getDb(c.env);
  try {
    const passwordHash = await bcrypt.hash(password, 10);
    const res = await client.query(
      'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
      [email, passwordHash]
    );
    const user = res.rows[0];
    const token = await sign({ userId: user.id, email: user.email }, c.env.JWT_SECRET);
    await client.end();
    return c.json({ message: 'User registered successfully', user, token }, 201);
  } catch (err) {
    await client.end();
    if (err.code === '23505') return c.json({ error: 'Email already registered' }, 409);
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// User Login
app.post('/api/auth/login', async (c) => {
  const { email, password } = await c.req.json();
  if (!email || !password) return c.json({ error: 'Email and password required' }, 400);

  const client = await getDb(c.env);
  try {
    const res = await client.query('SELECT * FROM users WHERE email = $1', [email]);
    if (res.rows.length === 0) {
      await client.end();
      return c.json({ error: 'Invalid email or password' }, 401);
    }

    const user = res.rows[0];
    if (!user.password_hash) {
      await client.end();
      return c.json({ error: 'This account uses Google or Apple sign-in.' }, 401);
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      await client.end();
      return c.json({ error: 'Invalid email or password' }, 401);
    }

    const token = await sign({ userId: user.id, email: user.email }, c.env.JWT_SECRET);
    await client.end();
    return c.json({ message: 'Login successful', token, user: { id: user.id, email: user.email } });
  } catch (err) {
    await client.end();
    return c.json({ error: 'Internal server error' }, 500);
  }
});

// Google Sign-In / Sign-Up
app.post('/api/auth/google', async (c) => {
  const { credential } = await c.req.json();
  if (!credential) return c.json({ error: 'Missing Google credential' }, 400);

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

    const client = await getDb(c.env);
    try {
      const user = await findOrCreateOAuthUser(client, {
        email: googlePayload.email,
        provider: 'google',
        providerSub: googlePayload.sub,
      });
      const token = await sign({ userId: user.id, email: user.email }, c.env.JWT_SECRET);
      await client.end();
      return c.json({ message: 'Google sign-in successful', token, user });
    } catch (dbErr) {
      await client.end();
      return c.json({ error: dbErr.message || 'Failed to create user account' }, 400);
    }
  } catch (err) {
    return c.json({ error: 'Google authentication failed' }, 500);
  }
});

// Apple Sign-In / Sign-Up
app.post('/api/auth/apple', async (c) => {
  const { idToken, user: appleProfile } = await c.req.json();
  if (!idToken) return c.json({ error: 'Missing Apple ID token' }, 400);

  try {
    const { payload } = await jwtVerify(idToken, APPLE_JWKS, {
      issuer: 'https://appleid.apple.com',
      audience: c.env.APPLE_CLIENT_ID,
    });

    const email = payload.email || appleProfile?.email;
    const client = await getDb(c.env);
    try {
      const dbUser = await findOrCreateOAuthUser(client, {
        email,
        provider: 'apple',
        providerSub: payload.sub,
      });
      const token = await sign({ userId: dbUser.id, email: dbUser.email }, c.env.JWT_SECRET);
      await client.end();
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
    } catch (dbErr) {
      await client.end();
      return c.json({ error: dbErr.message || 'Failed to create user account' }, 400);
    }
  } catch (err) {
    return c.json({ error: 'Apple authentication failed' }, 401);
  }
});

// Subscription Status
app.get('/api/subscription', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader) return c.json({ error: 'Missing authorization header' }, 401);

  try {
    const token = authHeader.replace('Bearer ', '');
    const payload = await verify(token, c.env.JWT_SECRET, 'HS256');

    const client = await getDb(c.env);
    const res = await client.query(
      'SELECT plan_type AS plan_name, status, current_period_end FROM subscriptions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
      [payload.userId]
    );
    await client.end();

    if (res.rows.length === 0) {
      return c.json({ plan_name: 'InkPDF Free Plan', status: 'active', current_period_end: null });
    }

    return c.json(res.rows[0]);
  } catch (err) {
    return c.json({ plan_name: 'InkPDF Free Plan', status: 'active', current_period_end: null });
  }
});

// 24-Hour Usage Quota Status
app.get('/api/usage/status', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader) return c.json({ error: 'Missing authorization header' }, 401);

  try {
    const token = authHeader.replace('Bearer ', '');
    const payload = await verify(token, c.env.JWT_SECRET, 'HS256');

    const client = await getDb(c.env);
    const subRes = await client.query(
      'SELECT plan_type, status FROM subscriptions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
      [payload.userId]
    );

    const isPro =
      subRes.rows[0]?.status === 'active' &&
      subRes.rows[0]?.plan_type?.toLowerCase().includes('pro');

    const usageRes = await client.query(
      `SELECT COUNT(*) FROM usage_logs WHERE user_id = $1 AND logged_at >= NOW() - INTERVAL '24 hours'`,
      [payload.userId]
    );
    await client.end();

    const usedToday = parseInt(usageRes.rows[0].count, 10);
    const dailyLimit = 3;

    return c.json({
      isPro: !!isPro,
      usedToday,
      dailyLimit,
      remaining: isPro ? 'Unlimited' : Math.max(0, dailyLimit - usedToday),
    });
  } catch (err) {
    return c.json({ error: 'Failed to fetch usage status.' }, 500);
  }
});

// Record & Enforce 24-Hour Usage Quota
app.post('/api/usage/log', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Please sign in to track and run PDF operations.', code: 'AUTH_REQUIRED' }, 401);
  }

  let payload;
  try {
    const token = authHeader.replace('Bearer ', '').trim();
    payload = await verify(token, c.env.JWT_SECRET, 'HS256');
  } catch (err) {
    return c.json({ error: 'Invalid or expired session. Please sign in again.', code: 'INVALID_TOKEN' }, 401);
  }

  let body = {};
  try {
    body = await c.req.json();
  } catch (_) {
    body = {};
  }
  const operation = typeof body.operation === 'string' && body.operation.trim()
    ? body.operation.trim().slice(0, 64)
    : 'pdf_operation';

  const client = await getDb(c.env);
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [payload.userId]);

    const subRes = await client.query(
      `SELECT plan_type, status
       FROM subscriptions
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [payload.userId]
    );

    const isPro =
      subRes.rows[0]?.status === 'active' &&
      subRes.rows[0]?.plan_type?.toLowerCase().includes('pro');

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
      await client.end();
      return c.json(
        {
          error: 'Daily free quota of 3 operations in 24 hours reached. Upgrade to InkPDF Pro for unlimited operations.',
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
    await client.end();

    const nextUsed = usedToday + 1;
    return c.json({
      allowed: true,
      operation,
      isPro: !!isPro,
      usedToday: nextUsed,
      dailyLimit,
      remaining: isPro ? 'Unlimited' : Math.max(0, dailyLimit - nextUsed),
    });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    await client.end();
    return c.json({ error: 'Failed to record usage quota.' }, 500);
  }
});

// Paystack Checkout Session Endpoint (R150.00 ZAR / month)
app.post('/api/create-checkout-session', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Missing authorization header' }, 401);
  }

  try {
    if (!c.env.PAYSTACK_SECRET_KEY) {
      throw new Error('PAYSTACK_SECRET_KEY is not configured on Worker');
    }

    const token = authHeader.replace('Bearer ', '').trim();
    const payload = await verify(token, c.env.JWT_SECRET, 'HS256');

    const client = await getDb(c.env);
    const userRes = await client.query('SELECT email FROM users WHERE id = $1', [payload.userId]);
    await client.end();

    const email = userRes.rows[0]?.email;
    if (!email) {
      return c.json({ error: 'Account email not found for checkout' }, 400);
    }

    const appOrigin = c.env.APP_URL || 'https://inkpdf.co';
    const reference = `INKPDF-PRO-${payload.userId}-${Date.now()}`;

    const checkoutPayload = {
      email,
      amount: 15000, // R150.00 in ZAR cents
      currency: 'ZAR',
      reference,
      callback_url: `${appOrigin}/?payment=success`,
      metadata: {
        userId: String(payload.userId),
        plan: 'InkPDF Pro (ZAR)',
        cancel_action: `${appOrigin}/?payment=cancelled`,
      },
    };

    if (c.env.PAYSTACK_PLAN_CODE) {
      checkoutPayload.plan = c.env.PAYSTACK_PLAN_CODE;
    }

    const response = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${c.env.PAYSTACK_SECRET_KEY}`,
      },
      body: JSON.stringify(checkoutPayload),
    });

    const data = await response.json();
    if (!response.ok || !data.status || !data.data?.authorization_url) {
      return c.json(
        {
          error: data.message || 'Failed to initialize Paystack payment',
          debugError: data.message || `Paystack HTTP ${response.status}`,
        },
        500
      );
    }

    return c.json({
      url: data.data.authorization_url,
      reference: data.data.reference,
    });
  } catch (err) {
    console.error('Checkout session error:', err);
    return c.json(
      {
        error: 'Failed to create payment session.',
        debugError: err?.message || String(err),
      },
      500
    );
  }
});

// Paystack Webhook Endpoint (HMAC-SHA512 verified)
app.post('/api/webhook', async (c) => {
  const rawBody = await c.req.text();
  const signature = c.req.header('x-paystack-signature');

  const isValid = await verifyPaystackSignature(
    rawBody,
    signature,
    c.env.PAYSTACK_SECRET_KEY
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

  const client = await getDb(c.env);

  try {
    if (event.event === 'charge.success') {
      const txData = event.data || {};
      const reference = txData.reference;
      const txId = txData.id ? String(txData.id) : reference;
      const parts = reference ? String(reference).split('-') : [];
      const userId = txData.metadata?.userId || parts[2];

      if (userId && txData.currency === 'ZAR') {
        await client.query(
          `INSERT INTO subscriptions (user_id, walletdoc_transaction_id, plan_type, status, current_period_end)
           VALUES ($1, $2, $3, $4, NOW() + INTERVAL '30 days')
           ON CONFLICT (walletdoc_transaction_id) DO UPDATE
           SET status = EXCLUDED.status, current_period_end = NOW() + INTERVAL '30 days'`,
          [userId, txId, 'InkPDF Pro (ZAR)', 'active']
        );
      }
    } else if (event.event === 'subscription.disable' || event.event === 'invoice.payment_failed') {
      const subData = event.data || {};
      const customerEmail = subData.customer?.email?.toLowerCase().trim();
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

    await client.end();
    return c.json({ received: true });
  } catch (err) {
    await client.end();
    return c.json({ error: 'Webhook handling failed.' }, 500);
  }
});

export default app;