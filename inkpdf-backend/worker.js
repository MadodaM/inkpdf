import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { jwt, sign, verify } from 'hono/jwt';
import bcrypt from 'bcryptjs';
import { Client } from 'pg';

const app = new Hono();

// CORS Middleware
app.use('*', async (c, next) => {
  const allowed = (c.env.ALLOWED_ORIGINS || 'https://inkpdf.madoda.workers.dev,https://inkpdf.co,https://www.inkpdf.co')
    .split(',')
    .map(s => s.trim());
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

// Walletdoc Checkout Session Endpoint
app.post('/api/create-checkout-session', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader) return c.json({ error: 'Missing authorization header' }, 401);

  try {
    const token = authHeader.replace('Bearer ', '');
    const payload = await verify(token, c.env.JWT_SECRET, 'HS256');

    const client = await getDb(c.env);
    const userRes = await client.query('SELECT email FROM users WHERE id = $1', [payload.userId]);
    await client.end();

    const email = userRes.rows[0]?.email;
    const walletdocApiUrl =
      c.env.WALLETDOC_API_URL || 'https://www.walletdoc.com/v1/payments';
    const appOrigin = 'https://inkpdf.co';

    const response = await fetch(walletdocApiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${c.env.WALLETDOC_API_KEY}`,
      },
      body: JSON.stringify({
        merchantId: c.env.WALLETDOC_MERCHANT_ID,
        amount: 15000, // R150.00 in cents
        currency: 'ZAR',
        reference: `INKPDF-PRO-${payload.userId}-${Date.now()}`,
        description: 'InkPDF Pro Monthly Subscription',
        successUrl: `${appOrigin}/?payment=success`,
        cancelUrl: `${appOrigin}/?payment=cancelled`,
        customer: { email },
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      return c.json({ error: data.message || 'Failed to initialize Walletdoc payment' }, 500);
    }

    return c.json({ url: data.paymentUrl || data.url });
  } catch (err) {
    return c.json({ error: 'Failed to create payment session.' }, 500);
  }
});

// Walletdoc Webhook Endpoint
app.post('/api/webhook', async (c) => {
  const event = await c.req.json();
  const client = await getDb(c.env);

  try {
    if (event.status === 'successful' || event.type === 'payment.successful') {
      const { reference, id: transactionId } = event;
      const parts = reference ? reference.split('-') : [];
      const userId = parts[2];

      if (userId) {
        await client.query(
          `INSERT INTO subscriptions (user_id, walletdoc_transaction_id, plan_type, status, current_period_end)
           VALUES ($1, $2, $3, $4, NOW() + INTERVAL '30 days')
           ON CONFLICT (walletdoc_transaction_id) DO UPDATE
           SET status = EXCLUDED.status, current_period_end = NOW() + INTERVAL '30 days'`,
          [userId, transactionId || reference, 'InkPDF Pro (ZAR)', 'active']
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