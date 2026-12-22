import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import multer from 'multer';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import sharp from 'sharp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pool from './db.js';
import {
  sendPaymentReceiptEmail,
  sendPopiaErasureCertificate,
  sendSigningInviteEmail,
} from './emailService.js';
import { runEnvelopeLifecycleMaintenance } from './envelopeLifecycleRunner.js';
import { createSyncRouter } from './Routes/sync.js';
import { createEnvelopesRouter } from './Routes/envelopes.js';


dotenv.config();

const execFileAsync = promisify(execFile);

// --- PRODUCTION ENV VALIDATION ---
const requiredEnv = ['DATABASE_URL', 'JWT_SECRET'];
for (const key of requiredEnv) {
  if (!process.env[key] || !process.env[key].trim()) {
    console.error(`FATAL: Missing required environment variable ${key}`);
    process.exit(1);
  }
}

if (process.env.NODE_ENV === 'production' && process.env.JWT_SECRET.length < 32) {
  console.error('FATAL: JWT_SECRET must be at least 32 characters in production');
  process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 8787;

app.set('trust proxy', 1);

const YOCO_CHECKOUTS_URL = 'https://payments.yoco.com/api/checkouts';
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const PRO_ONLY_OPERATIONS = new Set([
  'redact_watermark',
  'burn_in_redact',
  'blind_cv_redact',
  'watermark_pdf',
  'pdf_to_office',
  'in_doc_edit',
]);

// --- ENVELOPE CERTIFICATE STORAGE HOOKS ---
const ENVELOPE_STORAGE_DIR =
  process.env.ENVELOPE_STORAGE_DIR || path.join(os.tmpdir(), 'inkpdf-envelopes');

function resolveSafeStoragePath(storageKey) {
  if (!storageKey || typeof storageKey !== 'string') return null;
  const resolvedRoot = path.resolve(ENVELOPE_STORAGE_DIR);
  const resolvedTarget = path.resolve(resolvedRoot, storageKey);
  if (!resolvedTarget.startsWith(resolvedRoot + path.sep)) return null;
  return resolvedTarget;
}

async function loadSourcePdf(envelope) {
  // 1. Optional remote/presigned source URL (e.g., R2/S3 signed GET)
  if (process.env.ENVELOPE_SOURCE_FETCH_URL && envelope?.storage_key) {
    const url = `${process.env.ENVELOPE_SOURCE_FETCH_URL.replace(/\/+$/, '')}/${encodeURIComponent(
      envelope.storage_key
    )}`;
    const res = await fetch(url);
    if (res.ok) {
      return Buffer.from(await res.arrayBuffer());
    }
  }

  // 2. Local/mounted storage fallback
  const localPath = resolveSafeStoragePath(envelope?.storage_key);
  if (!localPath) return null;
  try {
    return await fs.readFile(localPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

async function saveCertifiedPdf({ envelope, pdfBytes, certificateDocSha256 }) {
  const certKey = envelope?.storage_key
    ? `${envelope.storage_key.replace(/\.pdf$/i, '')}.certified.pdf`
    : `${envelope.id}.certified.pdf`;

  const localPath = resolveSafeStoragePath(certKey);
  if (localPath) {
    await fs.mkdir(path.dirname(localPath), { recursive: true });
    await fs.writeFile(localPath, pdfBytes);
  }

  await pool.query(
    `UPDATE envelopes
        SET updated_at = NOW()
      WHERE id = $1`,
    [envelope.id]
  );

  // Optional webhook/bucket push if configured
  if (process.env.ENVELOPE_CERT_UPLOAD_URL) {
    try {
      await fetch(process.env.ENVELOPE_CERT_UPLOAD_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/pdf',
          'X-Envelope-Id': String(envelope.id),
          'X-Cert-Sha256': String(certificateDocSha256),
          'X-Storage-Key': certKey,
        },
        body: pdfBytes,
      });
    } catch (err) {
      console.error('Certified PDF remote upload failed:', err);
    }
  }

  return certKey;
}

// --- CORS CONFIGURATION FOR inkpdf.co ---
const defaultOrigins =
  process.env.NODE_ENV === 'production'
    ? ['https://inkpdf.co', 'https://www.inkpdf.co']
    : ['https://inkpdf.co', 'https://www.inkpdf.co', 'http://localhost:5173', 'http://localhost:3000'];

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
  : defaultOrigins;

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  })
);

// Preserve raw request body for Yoco Standard Webhooks signature verification
app.use(
  express.json({
    limit: '1mb',
    verify(req, _res, buf) {
      req.rawBody = buf.toString('utf8');
    },
  })
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PDF_BYTES },
});

function runMulter(middleware) {
  return (req, res, next) => {
    middleware(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'File exceeds the 25 MB limit.' });
      }
      return res.status(400).json({ error: err.message || 'Invalid multipart upload.' });
    });
  };
}

function startsWithPdfHeader(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 5 &&
    buf[0] === 0x25 &&
    buf[1] === 0x50 &&
    buf[2] === 0x44 &&
    buf[3] === 0x46 &&
    buf[4] === 0x2d
  );
}

function parseHexRgb(hex, fallback = [0.06, 0.09, 0.16]) {
  const clean = String(hex || '').replace('#', '').trim();
  if (clean.length !== 6) return rgb(fallback[0], fallback[1], fallback[2]);
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  if (![r, g, b].every(Number.isFinite)) return rgb(fallback[0], fallback[1], fallback[2]);
  return rgb(r, g, b);
}

function normalizeBoxForRotation(box, rotationDeg = 0) {
  const rot = (((Number(rotationDeg) % 360) + 360) % 360);
  const x = Math.max(0, Math.min(1, Number(box.x) || 0));
  const y = Math.max(0, Math.min(1, Number(box.y) || 0));
  const w = Math.max(0.01, Math.min(1, Number(box.w) || 0.1));
  const h = Math.max(0.01, Math.min(1, Number(box.h) || 0.04));

  if (rot === 90) {
    return { x: y, y: Math.max(0, 1 - x - w), w: h, h: w };
  }
  if (rot === 180) {
    return { x: Math.max(0, 1 - x - w), y: Math.max(0, 1 - y - h), w, h };
  }
  if (rot === 270) {
    return { x: Math.max(0, 1 - y - h), y: x, w: h, h: w };
  }
  return { x, y, w, h };
}

function toPdfRect(box, pageWidth, pageHeight) {
  const norm = normalizeBoxForRotation(box, box.viewerRotation || 0);
  const x = norm.x * pageWidth;
  const w = norm.w * pageWidth;
  const h = norm.h * pageHeight;
  const topY = norm.y * pageHeight;
  const y = pageHeight - topY - h;
  return { x, y, w, h };
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyYocoSignature(rawBody, headers, secret) {
  const webhookId = headers['webhook-id'];
  const webhookTimestamp = headers['webhook-timestamp'];
  const webhookSignature = headers['webhook-signature'];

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
    const secretKey = Buffer.from(base64Secret, 'base64');
    const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
    const computedBase64 = crypto
      .createHmac('sha256', secretKey)
      .update(signedContent, 'utf8')
      .digest('base64');

    const candidates = String(webhookSignature).split(/\s+/);
    for (const candidate of candidates) {
      const idx = candidate.indexOf(',');
      if (idx === -1) continue;
      const version = candidate.slice(0, idx);
      const sig = candidate.slice(idx + 1);
      if (version === 'v1' && sig && timingSafeEqualStr(computedBase64, sig)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function evaluateProSubscription(row) {
  if (!row || row.status !== 'active') return false;
  if (!String(row.plan_type || '').toLowerCase().includes('pro')) return false;
  if (!row.current_period_end) return true;
  const endMs = new Date(row.current_period_end).getTime();
  return !Number.isNaN(endMs) && endMs > Date.now();
}

async function runWorkerEnvelopeMaintenance(env, { maxReminders = 3, reminderIntervalHours = 48 } = {}) {
  let client;
  const summary = { expiredCount: 0, remindersSent: 0, errors: [] };

  try {
    client = await getDb(env);

    // 1. Expire envelopes past expires_at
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
          `INSERT INTO envelope_audit_events (envelope_id, event_type, actor_email, metadata_json)
           VALUES ($1, 'envelope_expired', 'system@inkpdf.co', $2::jsonb)`,
          [envRow.id, JSON.stringify({ runner: 'cloudflare_worker' })]
        )
        .catch(() => {});
    }

    // 2. Find eligible recipients (48h cadence, max 3 reminders, sequential turn aware)
    const dueRecipients = await client.query(
      `SELECT r.id AS recipient_id,
              r.envelope_id,
              r.email,
              r.name,
              r.signing_token,
              r.reminder_count,
              e.subject,
              e.sent_at
         FROM envelope_recipients r
         JOIN envelopes e ON e.id = r.envelope_id
        WHERE e.status IN ('sent', 'in_progress')
          AND (e.expires_at IS NULL OR e.expires_at > NOW())
          AND r.status IN ('pending', 'sent', 'viewed')
          AND COALESCE(r.reminder_count, 0) < $1
          AND COALESCE(r.last_reminded_at, e.sent_at, e.created_at) <= NOW() - ($2 || ' hours')::interval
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

    for (const row of dueRecipients.rows) {
      try {
        const signUrl = `${appBaseUrl}/sign/${encodeURIComponent(row.signing_token)}`;
        const nextReminderNumber = (row.reminder_count || 0) + 1;

        if (env.RESEND_API_KEY) {
          const fromAddr = env.EMAIL_FROM || 'noreply@inkpdf.co';
          const emailRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${env.RESEND_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              from: fromAddr,
              to: [row.email],
              subject: `Reminder (${nextReminderNumber}/${maxReminders}): ${row.subject || 'Document awaiting your signature'}`,
              html: `<p>Hi ${row.name || row.email},</p><p>This is a reminder to review and sign your document: <a href="${signUrl}">${signUrl}</a></p>`,
            }),
          });
          if (!emailRes.ok) {
            throw new Error(`Resend failed (${emailRes.status})`);
          }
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
            `INSERT INTO envelope_audit_events (envelope_id, event_type, actor_email, metadata_json)
             VALUES ($1, 'reminder_sent', $2, $3::jsonb)`,
            [row.envelope_id, row.email, JSON.stringify({ reminderNumber: nextReminderNumber })]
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

async function isActiveProUser(userId) {
  const subResult = await pool.query(
    'SELECT plan_type, status, current_period_end FROM subscriptions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
    [userId]
  );
  return evaluateProSubscription(subResult.rows[0]);
}

function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) return res.status(401).json({ error: 'Access token required' });

  jwt.verify(token, process.env.JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Invalid or expired token' });
    req.user = user;
    next();
  });
}

function normalizeSyncUser(req, _res, next) {
  if (req.user && req.user.id === undefined && req.user.userId !== undefined) {
    req.user = { ...req.user, id: req.user.userId };
  }
  next();
}

function requireSyncAuth(req, res, next) {
  authenticateToken(req, res, (err) => {
    if (err) return next(err);
    normalizeSyncUser(req, res, next);
  });
}

function requirePro(featureCode) {
  return async (req, res, next) => {
    try {
      const userId = req.user?.userId ?? req.user?.id;
      const active = await isActiveProUser(userId);
      if (!active) {
        return res.status(403).json({
          error: 'InkPDF Pro subscription is required for this operation.',
          code: 'PRO_REQUIRED',
          feature: featureCode,
          plan: 'InkPDF Pro (ZAR)',
          amountZar: 150,
          checkoutEndpoint: '/api/create-checkout-session',
        });
      }
      req.isPro = true;
      next();
    } catch (err) {
      console.error('Pro Check Error:', err);
      res.status(500).json({ error: 'Unable to verify subscription status.' });
    }
  };
}

async function checkUsageLimit(req, res, next) {
  try {
    const userId = req.user.userId;
    const isPro = await isActiveProUser(userId);

    if (isPro) {
      req.isPro = true;
      return next();
    }

    const usageResult = await pool.query(
      `SELECT COUNT(*) FROM usage_logs
       WHERE user_id = $1 AND logged_at >= NOW() - INTERVAL '24 hours'`,
      [userId]
    );

    const dailyUsageCount = parseInt(usageResult.rows[0].count, 10);
    const DAILY_LIMIT = 3;

    if (dailyUsageCount >= DAILY_LIMIT) {
      return res.status(429).json({
        error: 'Daily free-tier limit reached (3 operations per 24 hours). Upgrade to InkPDF Pro for unlimited access.',
        code: 'QUOTA_EXCEEDED',
        dailyUsageCount,
        dailyLimit: DAILY_LIMIT,
        isQuotaExceeded: true,
      });
    }

    req.isPro = false;
    req.remainingQuota = DAILY_LIMIT - dailyUsageCount;
    next();
  } catch (err) {
    console.error('Usage Limit Check Error:', err);
    res.status(500).json({ error: 'Failed to verify usage quota.' });
  }
}

async function runMigrations() {
  const queryText = `
    CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255),
        auth_provider VARCHAR(32),
        provider_sub VARCHAR(255),
        walletdoc_customer_id VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS subscriptions (
        id SERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        walletdoc_transaction_id VARCHAR(255) UNIQUE,
        plan_type VARCHAR(50) DEFAULT 'InkPDF Free Plan',
        status VARCHAR(50) DEFAULT 'active',
        current_period_end TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS usage_logs (
        id SERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        action_type VARCHAR(50) NOT NULL,
        quantity INT DEFAULT 1,
        logged_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS webhook_events (
        event_id VARCHAR(255) PRIMARY KEY,
        event_type VARCHAR(100) NOT NULL,
        processed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `;

  try {
    await pool.query(queryText);
    console.log('Database tables migrated successfully (Yoco + Quota mode).');
  } catch (err) {
    console.error('Database migration failed:', err);
  }
}

app.get('/api/health', async (req, res) => {
  try {
    const dbResult = await pool.query('SELECT NOW()');
    res.json({
      status: 'success',
      domain: 'inkpdf.co',
      message: 'InkPDF API is running with Yoco ZAR gateway and Quota Tracking',
      timestamp: dbResult.rows[0].now,
    });
  } catch (err) {
    console.error('Database connection error:', err);
    res.status(500).json({ status: 'error', message: 'Database connection failed' });
  }
});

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

// --- cron job - runEnvelopeLifecycleMaintenance

app.post('/api/envelopes/maintenance/run', async (req, res) => {
  const expected = process.env.CRON_SECRET;
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';

  if (!expected || !timingSafeEqualStr(token, expected)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const result = await runEnvelopeLifecycleMaintenance({
      pool,
      sendSigningInviteEmail,
    });
    return res.json({ ok: true, ...result });
  } catch (err) {
    console.error('Envelope maintenance runner error:', err);
    return res.status(500).json({ error: 'Maintenance run failed.' });
  }
});


// --- TIER 4 CROSS-DEVICE SYNC & CLOUD OAUTH ---
app.use(
  '/api/sync',
  createSyncRouter({
    pool,
    requireAuth: requireSyncAuth,
    requireProSync: requirePro('tier4_sync'),
  })
);

// --- TIER 6 MULTI-SIGNER ROUTING & TEMPLATES ---
app.use(
  '/api/envelopes',
  createEnvelopesRouter({
    pool,
    requireAuth: requireSyncAuth,
    requirePro,
    sendSigningInviteEmail,
    loadSourcePdf,
    saveCertifiedPdf,
  })
);

// --- AUTHENTICATION ROUTES ---

app.post('/api/auth/register', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 10);
    const result = await pool.query(
      `INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email, created_at`,
      [email, passwordHash]
    );

    const user = result.rows[0];
    const token = jwt.sign({ userId: user.id, email: user.email }, process.env.JWT_SECRET, { expiresIn: '7d' });

    res.status(201).json({ message: 'User registered successfully', user, token });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Email already registered' });
    }
    console.error('Registration error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  try {
    const result = await pool.query(`SELECT * FROM users WHERE email = $1`, [email]);
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const user = result.rows[0];
    if (!user.password_hash) {
      return res.status(401).json({ error: 'This account uses OAuth sign-in.' });
    }
    const isValidPassword = await bcrypt.compare(password, user.password_hash);
    if (!isValidPassword) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const token = jwt.sign({ userId: user.id, email: user.email }, process.env.JWT_SECRET, { expiresIn: '7d' });

    res.json({ message: 'Login successful', token, user: { id: user.id, email: user.email } });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// --- USAGE TRACKING & QUOTA ROUTES ---

app.post('/api/usage/log', authenticateToken, checkUsageLimit, async (req, res) => {
  const actionType = req.body?.actionType || req.body?.operation;
  const userId = req.user.userId;

  if (!actionType) {
    return res.status(400).json({ error: 'Action type is required.' });
  }

  if (PRO_ONLY_OPERATIONS.has(actionType) && !req.isPro) {
    return res.status(403).json({
      error: 'Burn-in redaction, blind-CV scrubbing, in-document editing, and watermarks require InkPDF Pro (R150/month ZAR).',
      code: 'PRO_REQUIRED',
      plan: 'InkPDF Pro (ZAR)',
      amountZar: 150,
      checkoutEndpoint: '/api/create-checkout-session',
    });
  }

  try {
    await pool.query(
      `INSERT INTO usage_logs (user_id, action_type, quantity) VALUES ($1, $2, 1)`,
      [userId, actionType]
    );

    res.json({
      success: true,
      message: 'Usage action logged successfully.',
      isPro: req.isPro,
      remainingQuota: req.isPro ? 'Unlimited' : req.remainingQuota - 1,
    });
  } catch (err) {
    console.error('Usage Log Error:', err);
    res.status(500).json({ error: 'Failed to log usage action.' });
  }
});

app.get('/api/usage/status', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const isPro = await isActiveProUser(userId);

    const usageResult = await pool.query(
      `SELECT COUNT(*) FROM usage_logs WHERE user_id = $1 AND logged_at >= NOW() - INTERVAL '24 hours'`,
      [userId]
    );

    const count = parseInt(usageResult.rows[0].count, 10);
    const DAILY_LIMIT = 3;

    res.json({
      isPro,
      usedToday: count,
      dailyLimit: DAILY_LIMIT,
      remaining: isPro ? 'Unlimited' : Math.max(0, DAILY_LIMIT - count),
    });
  } catch (err) {
    console.error('Fetch Usage Status Error:', err);
    res.status(500).json({ error: 'Failed to fetch usage status.' });
  }
});

// --- TIER 3 IN-DOCUMENT TEXT & IMAGE EDITING (PRO-GATED) ---

const editUpload = upload.fields([
  { name: 'file', maxCount: 1 },
  { name: 'images', maxCount: 25 },
]);

app.post(
  '/api/edit/apply',
  authenticateToken,
  requirePro('in_doc_edit'),
  runMulter(editUpload),
  async (req, res) => {
    const pdfFile = req.files?.file?.[0];
    if (!pdfFile || !startsWithPdfHeader(pdfFile.buffer)) {
      return res.status(400).json({ error: 'Valid PDF file is required.' });
    }

    let textEditsByPage = {};
    let imageReplacementsByPage = {};
    try {
      const parsedText = JSON.parse(req.body?.textEdits || '{}');
      if (parsedText && typeof parsedText === 'object') textEditsByPage = parsedText;
    } catch {
      return res.status(400).json({ error: 'Invalid textEdits JSON payload.' });
    }

    try {
      const parsedImages = JSON.parse(req.body?.imageReplacements || '{}');
      if (parsedImages && typeof parsedImages === 'object') imageReplacementsByPage = parsedImages;
    } catch {
      return res.status(400).json({ error: 'Invalid imageReplacements JSON payload.' });
    }

    const uploadedImagesByName = new Map();
    for (const img of req.files?.images || []) {
      uploadedImagesByName.set(img.originalname, img);
    }

    try {
      const pdfDoc = await PDFDocument.load(pdfFile.buffer, { ignoreEncryption: false });
      const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
      const pages = pdfDoc.getPages();

      for (let i = 0; i < pages.length; i++) {
        const pageNum = i + 1;
        const page = pages[i];
        const { width, height } = page.getSize();

        const pageImageEdits =
          imageReplacementsByPage[pageNum] || imageReplacementsByPage[String(pageNum)] || [];

        for (const item of pageImageEdits) {
          const uploaded = uploadedImagesByName.get(item?.fileName);
          if (!uploaded?.buffer?.length) continue;

          const rect = toPdfRect(item, width, height);
          page.drawRectangle({
            x: rect.x,
            y: rect.y,
            width: rect.w,
            height: rect.h,
            color: parseHexRgb(item.bgFill || '#ffffff', [1, 1, 1]),
          });

          const isPng =
            uploaded.mimetype === 'image/png' ||
            (uploaded.buffer[0] === 0x89 && uploaded.buffer[1] === 0x50);
          const embedded = isPng
            ? await pdfDoc.embedPng(uploaded.buffer)
            : await pdfDoc.embedJpg(uploaded.buffer);

          page.drawImage(embedded, {
            x: rect.x,
            y: rect.y,
            width: rect.w,
            height: rect.h,
          });
        }

        const pageTextEdits =
          textEditsByPage[pageNum] || textEditsByPage[String(pageNum)] || [];

        for (const edit of pageTextEdits) {
          const rect = toPdfRect(edit, width, height);
          page.drawRectangle({
            x: rect.x,
            y: rect.y,
            width: rect.w,
            height: rect.h,
            color: parseHexRgb(edit.bgFill || '#ffffff', [1, 1, 1]),
          });

          const text = String(edit.text || '');
          if (text.trim().length > 0) {
            const fontSize = Math.max(
              6,
              Math.min(72, Number(edit.fontSize) || Math.max(10, rect.h * 0.72))
            );
            const color = parseHexRgb(edit.color || '#0f172a', [0.06, 0.09, 0.16]);
            const lines = text.split('\n');
            const lineHeight = fontSize * 1.2;

            lines.forEach((line, idx) => {
              const baselineY = rect.y + rect.h - fontSize - idx * lineHeight;
              if (baselineY < rect.y - fontSize) return;
              page.drawText(line, {
                x: rect.x + 2,
                y: Math.max(rect.y + 1, baselineY),
                size: fontSize,
                font,
                color,
                maxWidth: Math.max(10, rect.w - 4),
              });
            });
          }
        }
      }

      const outBytes = await pdfDoc.save();
      res
        .status(200)
        .set({
          'Content-Type': 'application/pdf',
          'Cache-Control': 'no-store, private',
          'X-Content-Type-Options': 'nosniff',
        })
        .send(Buffer.from(outBytes));
    } catch (err) {
      console.error('In-doc edit error:', err);
      res.status(500).json({ error: 'Failed to apply in-document edits.' });
    }
  }
);

// --- TIER 3 REDACTION FLATTENING (PRO-GATED) ---

app.post(
  '/api/redact/flatten',
  authenticateToken,
  requirePro('burn_in_redact'),
  runMulter(upload.single('file')),
  async (req, res) => {
    if (!req.file || !startsWithPdfHeader(req.file.buffer)) {
      return res.status(400).json({ error: 'Valid PDF file is required.' });
    }

    let redactionsByPage = {};
    try {
      const parsed = JSON.parse(req.body?.redactions || '{}');
      if (parsed && typeof parsed === 'object') redactionsByPage = parsed;
    } catch {
      redactionsByPage = {};
    }

    const stripMetadata = String(req.body?.stripMetadata ?? 'true') === 'true';
    const dpi = Math.min(300, Math.max(72, Number(req.body?.dpi) || 180));

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inkpdf-redact-'));
    const inputPdf = path.join(tmpDir, 'input.pdf');
    const outPrefix = path.join(tmpDir, 'page');

    try {
      await fs.writeFile(inputPdf, req.file.buffer);
      await execFileAsync('pdftoppm', ['-png', '-r', String(dpi), inputPdf, outPrefix]);

      const files = (await fs.readdir(tmpDir))
        .filter((f) => f.startsWith('page-') && f.endsWith('.png'))
        .sort();

      const outPdf = await PDFDocument.create();
      if (stripMetadata) {
        outPdf.setTitle('');
        outPdf.setAuthor('');
        outPdf.setSubject('');
        outPdf.setKeywords([]);
        outPdf.setProducer('InkPDF Server Flattener');
        outPdf.setCreator('InkPDF');
      }

      for (let i = 0; i < files.length; i++) {
        const pageNum = i + 1;
        const imgPath = path.join(tmpDir, files[i]);
        const meta = await sharp(imgPath).metadata();
        const width = meta.width || 1200;
        const height = meta.height || 1600;

        const boxes = redactionsByPage[pageNum] || redactionsByPage[String(pageNum)] || [];
        const composites = boxes.map((box) => {
          const left = Math.max(0, Math.round((box.x || 0) * width));
          const top = Math.max(0, Math.round((box.y || 0) * height));
          const boxW = Math.min(width - left, Math.max(1, Math.round((box.w || 0) * width)));
          const boxH = Math.min(height - top, Math.max(1, Math.round((box.h || 0) * height)));
          const fill = box.fill === '#ffffff' ? '#ffffff' : '#000000';
          return {
            input: Buffer.from(
              `<svg width="${boxW}" height="${boxH}"><rect width="100%" height="100%" fill="${fill}"/></svg>`
            ),
            left,
            top,
          };
        });

        const pipeline = sharp(imgPath);
        if (composites.length > 0) pipeline.composite(composites);

        const flattenedJpg = await pipeline.jpeg({ quality: 88 }).toBuffer();
        const embedded = await outPdf.embedJpg(flattenedJpg);
        const pageWidthPt = (width * 72) / dpi;
        const pageHeightPt = (height * 72) / dpi;
        const page = outPdf.addPage([pageWidthPt, pageHeightPt]);
        page.drawImage(embedded, { x: 0, y: 0, width: pageWidthPt, height: pageHeightPt });
      }

      const pdfBytes = await outPdf.save();
      res
        .status(200)
        .set({
          'Content-Type': 'application/pdf',
          'Cache-Control': 'no-store, private',
          'X-Content-Type-Options': 'nosniff',
        })
        .send(Buffer.from(pdfBytes));
    } catch (err) {
      console.error('Redaction flatten error:', err);
      res.status(500).json({ error: 'Failed to flatten redacted PDF.' });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
);

// --- SUBSCRIPTION & YOCO BILLING ROUTES ---

app.get('/api/subscription', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const subResult = await pool.query(
      'SELECT plan_type AS plan_name, status, current_period_end FROM subscriptions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
      [userId]
    );

    if (subResult.rows.length === 0) {
      return res.json({ plan_name: 'InkPDF Free Plan', status: 'active', current_period_end: null });
    }

    const row = subResult.rows[0];
    const isPro = evaluateProSubscription(row);
    res.json({
      ...row,
      status: !isPro && row.status === 'active' ? 'expired' : row.status,
    });
  } catch (err) {
    console.error('Fetch Subscription Error:', err);
    res.status(500).json({ error: 'Failed to fetch subscription details.' });
  }
});

app.post('/api/create-checkout-session', authenticateToken, async (req, res) => {
  try {
    if (!process.env.YOCO_SECRET_KEY) {
      return res.status(501).json({ error: 'Yoco payment gateway is not configured.' });
    }

    const userId = req.user.userId;
    const userRes = await pool.query('SELECT email FROM users WHERE id = $1', [userId]);
    const email = userRes.rows[0]?.email;

    const appOrigin =
      process.env.NODE_ENV === 'production'
        ? 'https://inkpdf.co'
        : (req.headers.origin && allowedOrigins.includes(req.headers.origin)
            ? req.headers.origin
            : 'https://inkpdf.co');

    const reference = `INKPDF-PRO-${userId}-${Date.now()}`;

    const response = await fetch(YOCO_CHECKOUTS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.YOCO_SECRET_KEY}`,
      },
      body: JSON.stringify({
        amount: 15000, // R150.00 in ZAR cents
        currency: 'ZAR',
        successUrl: `${appOrigin}/?payment=success`,
        cancelUrl: `${appOrigin}/?payment=cancelled`,
        failureUrl: `${appOrigin}/?payment=cancelled`,
        metadata: {
          userId: String(userId),
          email: email || '',
          plan: 'InkPDF Pro (ZAR)',
          provider: 'yoco',
          reference,
        },
      }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.redirectUrl) {
      throw new Error(data.displayMessage || data.message || 'Failed to initialize Yoco payment');
    }

    res.json({
      url: data.redirectUrl,
      checkoutId: data.id || null,
      reference,
      provider: 'yoco',
    });
  } catch (err) {
    console.error('Yoco Checkout Error:', err);
    res.status(500).json({ error: 'Failed to create payment session.' });
  }
});

app.post('/api/webhook', async (req, res) => {
  const rawBody = req.rawBody || JSON.stringify(req.body || {});
  const validSig = verifyYocoSignature(rawBody, req.headers, process.env.YOCO_WEBHOOK_SECRET);
  if (!validSig) {
    return res.status(401).json({ error: 'Invalid webhook signature' });
  }

  const event = req.body || {};
  const eventId = String(event.id || req.headers['webhook-id'] || '');
  const eventType = String(event.type || '').toLowerCase();
  const payload = event.payload || {};
  const metadata = payload.metadata || {};
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    if (eventId) {
      const seen = await client.query(
        'SELECT event_id FROM webhook_events WHERE event_id = $1 LIMIT 1',
        [eventId]
      );
      if (seen.rows.length > 0) {
        await client.query('COMMIT');
        return res.json({ received: true, duplicate: true });
      }
      await client.query(
        'INSERT INTO webhook_events (event_id, event_type, processed_at) VALUES ($1, $2, NOW())',
        [eventId, eventType]
      );
    }

    if (eventType === 'payment.succeeded') {
      const userId = metadata.userId;
      const currency = String(payload.currency || '').toUpperCase();
      const amount = Number(payload.amount || 0);
      const transactionId = String(payload.id || metadata.checkoutId || metadata.reference || '');

      if (userId && transactionId && currency === 'ZAR' && amount >= 15000) {
        await client.query(
          `INSERT INTO subscriptions (user_id, walletdoc_transaction_id, plan_type, status, current_period_end)
           VALUES ($1, $2, $3, $4, NOW() + INTERVAL '30 days')
           ON CONFLICT (walletdoc_transaction_id) DO UPDATE
           SET status = EXCLUDED.status, current_period_end = NOW() + INTERVAL '30 days'`,
          [userId, transactionId, 'InkPDF Pro (ZAR)', 'active']
        );

        await client.query('COMMIT');

        const userRow = await pool.query('SELECT email FROM users WHERE id = $1', [userId]);
        const customerEmail = userRow.rows[0]?.email || metadata.email;
        if (customerEmail) {
          try {
            await sendPaymentReceiptEmail({
              toEmail: customerEmail,
              transactionId,
              reference: metadata.reference || transactionId,
            });
          } catch (emailErr) {
            console.error('Payment receipt email error:', emailErr);
          }
        }
        return res.json({ received: true });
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

    await client.query('COMMIT');
    res.json({ received: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Yoco Webhook Processing Error:', err);
    res.status(500).json({ error: 'Webhook handling failed.' });
  } finally {
    client.release();
  }
});

// POPIA Account Deletion Endpoint
app.delete('/api/account', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const userId = req.user.userId;

    await client.query('DELETE FROM envelopes WHERE owner_id = $1', [userId]);
    await client.query('DELETE FROM signing_templates WHERE owner_id = $1', [userId]);
    await client.query('DELETE FROM cloud_oauth_tokens WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM synced_documents WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM subscriptions WHERE user_id = $1', [userId]);
    const result = await client.query('DELETE FROM users WHERE id = $1 RETURNING id, email', [userId]);

    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'User account not found.' });
    }

    await client.query('COMMIT');

    const deletedUser = result.rows[0];
    try {
      await sendPopiaErasureCertificate({
        toEmail: deletedUser.email,
        userId: deletedUser.id,
      });
    } catch (emailErr) {
      console.error('POPIA certificate email error:', emailErr);
    }

    res.json({ message: 'Account and associated personal data permanently deleted in compliance with POPIA.' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('POPIA Account Deletion Error:', err);
    res.status(500).json({ error: 'Server error while deleting account data.' });
  } finally {
    client.release();
  }
});

// --- GLOBAL ERROR HANDLER ---
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  if (err?.message?.startsWith('CORS blocked')) {
    return res.status(403).json({ error: 'Origin not allowed' });
  }
  const status = err.status || err.statusCode || 500;
  res.status(status).json({
    error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
  });
});

let server;

async function startServer() {
  await runMigrations();

  server = app.listen(PORT, () => {
    console.log(`InkPDF API listening on port ${PORT}`);
  });

  const shutdown = (signal) => {
    console.log(`Received ${signal}, closing HTTP server...`);
    server?.close(() => {
      pool.end().catch(() => {});
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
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