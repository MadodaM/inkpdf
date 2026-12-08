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

export default app;