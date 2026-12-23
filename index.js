const express = require('express');

const SITE_URL = (process.env.SITE_URL || 'https://numera-app-m6aq.onrender.com').replace(/\/$/, '');
const REFERRAL_REWARD = 200;          // ₦ credited to the referrer per signup
const REFERRAL_MIN_WITHDRAW = 1000;   // minimum referral withdrawal
const REFERRAL_MIN_DEPOSIT = 1000;    // total wallet deposits needed before withdrawing referral earnings
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');

require('dotenv').config();

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(cors({
  origin: true,
  credentials: true,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-key'],
}));
app.options('*', cors());

// Serve index.html and any static assets from repo root
app.use(express.static(__dirname, { index: false }));
// Home page. Injects link-preview tags (WhatsApp, Telegram, etc. read these
// when a link is pasted). Real visitors get the same page.
app.get('/', (req, res) => {
  let html;
  try {
    html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  } catch (err) {
    return res.status(500).send('Page not found');
  }
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const title = 'NUMERA: Earn ₦200 for every friend you invite';
  const desc = 'Invite 5 people and earn up to ₦1,000. Invite 10 and earn ₦2,000. Join me on NUMERA, foreign numbers instantly.';
  const image = `${SITE_URL}/og-image.png`;
  const url = `${SITE_URL}${req.originalUrl}`;
  const tags = [
    `<meta name="description" content="${esc(desc)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="NUMERA">`,
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(desc)}">`,
    `<meta property="og:image" content="${esc(image)}">`,
    `<meta property="og:image:width" content="1200">`,
    `<meta property="og:image:height" content="630">`,
    `<meta property="og:url" content="${esc(url)}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${esc(title)}">`,
    `<meta name="twitter:description" content="${esc(desc)}">`,
    `<meta name="twitter:image" content="${esc(image)}">`,
  ].join('\n');
  html = html.replace(/<title>/i, tags + '\n<title>');
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// ---------- CONFIG ----------
const CTEXPAY_API_BASE = process.env.CTEXPAY_API_BASE || 'https://api.ctex.online/api/v1';
const CTEXPAY_API_KEY  = process.env.CTEXPAY_API_KEY || '';
const PORT             = process.env.PORT || 10000;

if (!CTEXPAY_API_KEY) {
  console.error('❌ CTEXPAY_API_KEY is missing — deposits will fail.');
}
if (!process.env.DATABASE_URL) {
  console.error('❌ DATABASE_URL is missing — PostgreSQL will fail to connect.');
}

// ---------- POSTGRESQL ----------
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('localhost')
    ? { rejectUnauthorized: false }
    : false,
});

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      email TEXT PRIMARY KEY,
      user_id TEXT UNIQUE NOT NULL,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      username TEXT NOT NULL,
      phone TEXT NOT NULL,
      password TEXT NOT NULL,
      wallet BIGINT NOT NULL DEFAULT 0,
      transactions JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS payments (
      payment_reference TEXT PRIMARY KEY,
      merchant_reference TEXT,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      first_name TEXT,
      last_name TEXT,
      phone TEXT,
      amount_naira BIGINT NOT NULL,
      amount_kobo BIGINT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      credited BOOLEAN NOT NULL DEFAULT FALSE,
      fallback BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ
    );
  `);

  // Columns added for the deposit flow (safe on existing tables)
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS idempotency_key TEXT;`);
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS checkout_url TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ctex_customer_id TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_ip TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_timezone TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ip_timezone TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_flags JSONB NOT NULL DEFAULT '[]'::jsonb;`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS payments_idempotency_key_idx ON payments (idempotency_key);`);
}

function rowToUser(row) {
  return {
    userId: row.user_id,
    id: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    username: row.username,
    email: row.email,
    phone: row.phone,
    password: row.password,
    ctexCustomerId: row.ctex_customer_id || null,
    wallet: Number(row.wallet),
    transactions: Array.isArray(row.transactions) ? row.transactions : [],
    createdAt: row.created_at ? new Date(row.created_at).getTime() : Date.now(),
  };
}

// ---------- HELPERS ----------
// ---------- DEVICE / NETWORK CHECKS ----------
function getClientIp(req) {
  // trust proxy is on, so req.ip is the visitor's address behind Render's proxy
  return String(req.ip || '').replace(/^::ffff:/, '') || null;
}

function isPrivateIp(ip) {
  return !ip || ip === '::1' ||
    /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fc|fd|fe80)/i.test(ip);
}

// Returns the timezone of an IP address (e.g. "Africa/Lagos"), or null.
async function lookupIpTimezone(ip) {
  if (isPrivateIp(ip)) return null;
  try {
    const r = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
      signal: AbortSignal.timeout(3000),
    });
    const j = await r.json();
    return j?.timezone?.id || null;
  } catch (err) {
    console.warn('[device] IP timezone lookup failed:', err.message);
    return null;
  }
}

function generateUserId(len = 10) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim().toLowerCase());
}

function normalizeNigerianPhone(phone) {
  if (!phone) return '';
  let digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('234') && digits.length === 13) {
    digits = '0' + digits.slice(3);
  } else if (digits.length === 10 && /^[789]/.test(digits)) {
    digits = '0' + digits;
  }
  return digits;
}

function isValidNigerianPhone(phone) {
  const p = normalizeNigerianPhone(phone);
  return /^0[789][01]\d{8}$/.test(p);
}

function makeIdempotencyKey() {
  return `numera-dep-${crypto.randomBytes(12).toString('hex')}`;
}

function makeReference() {
  return `DEP-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function ctexErrorMessage(err, fallback) {
  return err.response?.data?.message || err.message || fallback;
}

// ---------- CTEX PAY CLIENT ----------
const ctex = axios.create({
  baseURL: CTEXPAY_API_BASE,
  timeout: 20000,
  headers: {
    Authorization: `Bearer ${CTEXPAY_API_KEY}`,
    'Content-Type': 'application/json',
  },
});

// Creates a CTEX payment. Retries once with the SAME idempotency key on
// network errors, 502 and 503, as the docs describe, so a retry can never
// create a second payment for the same attempt.
async function createCtexPayment(payload, idempotencyKey) {
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { data } = await ctex.post('/payments', payload, {
        headers: { 'Idempotency-Key': idempotencyKey },
      });
      return data?.data || null;
    } catch (err) {
      lastErr = err;
      const status = err.response?.status;
      const retryable = !err.response || status === 502 || status === 503;
      if (!retryable || attempt === 2) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastErr;
}

// Returns the CTEX customer ID for a user, creating the CTEX customer the
// first time it's needed. The ID is saved so later deposits reuse it.
async function ensureCtexCustomer(userRecord) {
  if (userRecord.ctexCustomerId) return userRecord.ctexCustomerId;

  const local = normalizeNigerianPhone(userRecord.phone); // 08012345678
  const payload = {
    firstName: userRecord.firstName,
    lastName: userRecord.lastName,
    email: userRecord.email,
    phone: local.startsWith('0') ? '+234' + local.slice(1) : local, // +2348012345678
    metadata: { externalCustomerId: userRecord.userId },
  };

  const { data } = await ctex.post('/customers', payload);
  console.log('[customer] CTEX create response:', JSON.stringify(data));

  const customerId = data?.data?.customer?.id;
  if (!customerId) throw new Error('CTEX did not return a customer ID');

  await pool.query(
    'UPDATE users SET ctex_customer_id = $1 WHERE user_id = $2 AND ctex_customer_id IS NULL',
    [customerId, userRecord.userId]
  );
  return customerId;
}

// Credits a payment exactly once. The conditional UPDATE means only one
// caller can flip credited from FALSE to TRUE, so double taps and a webhook
// plus a manual verify cannot credit twice.
async function creditPaymentOnce(paymentReference) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const pay = await client.query(
      `UPDATE payments
         SET status = 'SUCCESS', credited = TRUE, updated_at = NOW()
       WHERE payment_reference = $1 AND credited = FALSE
       RETURNING user_id, amount_naira`,
      [paymentReference]
    );

    if (pay.rows.length === 0) {
      await client.query('COMMIT');
      return false; // already credited
    }

    const { user_id: userId, amount_naira: amountNaira } = pay.rows[0];
    const amount = Number(amountNaira);
    const newTx = JSON.stringify([{
      label: 'Wallet top-up',
      amount,
      type: 'pos',
      flag: '💳',
      createdAt: Date.now(),
    }]);

    await client.query(
      `UPDATE users
         SET wallet = wallet + $1,
             transactions = $2::jsonb || transactions
       WHERE user_id = $3`,
      [amount, newTx, userId]
    );

    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Reads the payment's current status from CTEX (read-only). Only SUCCESS
// credits the wallet. Any other status is stored as-is.
async function fetchCtexStatus(paymentReference) {
  const { data } = await ctex.get(`/payments/${encodeURIComponent(paymentReference)}`);
  return data?.data?.status || null;
}

// Asks CTEX for the current status of a payment and credits it if SUCCESS.
// Used by both the frontend verify call and the webhook.
async function syncPaymentWithCtex(paymentReference) {
  const q = await pool.query('SELECT * FROM payments WHERE payment_reference = $1', [paymentReference]);
  if (q.rows.length === 0) return null;

  const local = q.rows[0];
  if (local.credited) return { status: 'SUCCESS' };

  const status = (await fetchCtexStatus(paymentReference)) || local.status;

  if (status === 'SUCCESS') {
    await creditPaymentOnce(paymentReference);
  } else {
    await pool.query(
      'UPDATE payments SET status = $1, updated_at = NOW() WHERE payment_reference = $2 AND credited = FALSE',
      [status, paymentReference]
    );
  }
  return { status };
}

// ---------- HEALTH ----------
app.get('/api/health', async (_req, res) => {
  let dbOk = false;
  try {
    await pool.query('SELECT 1');
    dbOk = true;
  } catch (e) {
    dbOk = false;
  }
  res.json({
    ok: true,
    service: 'numera-backend',
    port: PORT,
    database: dbOk ? 'connected' : 'error',
    ctexKeyLoaded: Boolean(CTEXPAY_API_KEY),
  });
});

// ============================================================
// AUTH
// ============================================================

app.post('/api/auth/signup', async (req, res) => {
  try {
    const { firstName, lastName, email, phone, password, timezone, referralCode } = req.body || {};

    const cleanFirst = String(firstName || '').trim();
    const cleanLast  = String(lastName || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhone = normalizeNigerianPhone(phone);
    const cleanPass  = String(password || '');

    if (cleanFirst.length < 2) return res.status(400).json({ error: 'Enter a valid first name.' });
    if (cleanLast.length < 2)  return res.status(400).json({ error: 'Enter a valid last name.' });
    if (!isValidEmail(cleanEmail)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (!isValidNigerianPhone(cleanPhone)) return res.status(400).json({ error: 'Enter a valid Nigerian phone number (e.g. 08012345678).' });
    if (cleanPass.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });

    const existing = await pool.query('SELECT email FROM users WHERE email = $1', [cleanEmail]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const phoneTaken = await pool.query('SELECT 1 FROM users WHERE phone = $1 LIMIT 1', [cleanPhone]);
    if (phoneTaken.rows.length > 0) {
      return res.status(409).json({ error: 'An account with this phone number already exists.' });
    }

    let userId;
    for (let tries = 0; tries < 10; tries++) {
      userId = generateUserId(10);
      const dup = await pool.query('SELECT user_id FROM users WHERE user_id = $1', [userId]);
      if (dup.rows.length === 0) break;
    }

    // Device and network checks. Recorded for review. A shared IP is flagged,
    // not blocked, because many mobile users share one IP. Set
    // MAX_ACCOUNTS_PER_IP on Render to block once an IP reaches that many accounts.
    const clientIp = getClientIp(req);
    const clientTz = typeof timezone === 'string' && timezone.length > 0 && timezone.length <= 64 ? timezone : null;
    const ipTz = await lookupIpTimezone(clientIp);
    const flags = [];

    const sameIp = clientIp
      ? await pool.query('SELECT COUNT(*)::int AS n FROM users WHERE signup_ip = $1', [clientIp])
      : { rows: [{ n: 0 }] };
    const ipCount = sameIp.rows[0].n;
    const maxPerIp = Number(process.env.MAX_ACCOUNTS_PER_IP || 0);

    if (maxPerIp > 0 && ipCount >= maxPerIp) {
      console.warn(`[signup] blocked: ${ipCount} accounts already from IP ${clientIp}`);
      return res.status(429).json({ error: 'Too many accounts have been created from this network. Contact support.' });
    }
    if (ipCount > 0) flags.push('shared_ip');
    if (clientTz && ipTz && clientTz !== ipTz) flags.push('timezone_mismatch');
    if (flags.length) console.warn('[signup] flags for', cleanEmail, flags, { clientIp, clientTz, ipTz });

    // Referral: a valid code from another account credits that account.
    const enteredCode = String(referralCode || '').trim().toUpperCase();
    let referrer = null;
    if (/^[A-Z0-9]{6,12}$/.test(enteredCode)) {
      const r = await pool.query('SELECT user_id FROM users WHERE referral_code = $1', [enteredCode]);
      if (r.rows.length > 0) referrer = r.rows[0];
    }
    let myReferralCode;
    for (let tries = 0; tries < 20; tries++) {
      myReferralCode = newReferralCode();
      const dup = await pool.query('SELECT 1 FROM users WHERE referral_code = $1', [myReferralCode]);
      if (dup.rows.length === 0) break;
    }

    const username = `${cleanFirst} ${cleanLast}`.trim();
    const now = Date.now();
    const transactions = [
      { label: 'Welcome bonus', amount: 100, type: 'pos', flag: '🎁', createdAt: now },
    ];

    const inserted = await pool.query(
      `INSERT INTO users (email, user_id, first_name, last_name, username, phone, password, wallet, transactions,
                          signup_ip, signup_timezone, ip_timezone, signup_flags, referral_code, referred_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13::jsonb,$14,$15)
       RETURNING *`,
      [cleanEmail, userId, cleanFirst, cleanLast, username, cleanPhone, cleanPass, 100, JSON.stringify(transactions),
       clientIp, clientTz, ipTz, JSON.stringify(flags), myReferralCode, referrer ? referrer.user_id : null]
    );

    if (referrer) {
      try {
        await pool.query(
          'UPDATE users SET referral_balance = referral_balance + $1 WHERE user_id = $2',
          [REFERRAL_REWARD, referrer.user_id]
        );
      } catch (err) {
        console.error('[referral] credit failed for referrer', referrer.user_id, err);
      }
    }

    const user = rowToUser(inserted.rows[0]);

    try {
      user.ctexCustomerId = await ensureCtexCustomer(user);
    } catch (err) {
      console.error('[signup] CTEX customer not created (will retry at deposit):', ctexErrorMessage(err, 'unknown'));
    }

    return res.status(201).json({ success: true, user });
  } catch (err) {
    console.error('[signup] error:', err);
    return res.status(500).json({ error: 'Signup failed' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { identifier, password } = req.body || {};
    const id = String(identifier || '').trim().toLowerCase();
    const pass = String(password || '');

    if (!id || !pass) return res.status(400).json({ error: 'Email/username and password are required.' });

    const result = await pool.query(
      `SELECT * FROM users
       WHERE email = $1 OR LOWER(username) = $1
       LIMIT 1`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid credentials. Check your email/username and password.' });
    }

    const row = result.rows[0];
    if (row.password !== pass) {
      return res.status(401).json({ error: 'Invalid credentials. Check your email/username and password.' });
    }

    return res.json({ success: true, user: rowToUser(row) });
  } catch (err) {
    console.error('[login] error:', err);
    return res.status(500).json({ error: 'Login failed' });
  }
});

// Read-only: returns the server's copy of the user. The browser can no
// longer write the wallet or transactions. Only the server changes money.
app.post('/api/auth/sync', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !password) return res.status(400).json({ error: 'email and password are required' });

    const found = await pool.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);
    if (found.rows.length === 0) return res.status(404).json({ error: 'User not found' });
    if (found.rows[0].password !== password) return res.status(403).json({ error: 'Invalid credentials' });

    return res.json({ success: true, user: rowToUser(found.rows[0]) });
  } catch (err) {
    console.error('[sync] error:', err);
    return res.status(500).json({ error: 'Sync failed' });
  }
});

// Purchases are deducted on the server in one atomic update. The balance
// must cover the price, or nothing changes.
// NOTE: the price comes from the client for now. Move the price list to the
// server before going live, or users can pick a lower price.
app.post('/api/wallet/purchase', async (req, res) => {
  try {
    const { email, password, amount, label, flag } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const price = Math.round(Number(amount));

    if (!cleanEmail || !password) return res.status(400).json({ error: 'email and password are required' });
    if (!Number.isFinite(price) || price <= 0 || price > 1000000) {
      return res.status(400).json({ error: 'Invalid purchase amount' });
    }

    const tx = JSON.stringify([{
      label: String(label || 'Number purchase').slice(0, 120),
      amount: -price,
      type: 'neg',
      flag: String(flag || '').slice(0, 8),
      createdAt: Date.now(),
    }]);

    const updated = await pool.query(
      `UPDATE users
          SET wallet = wallet - $1,
              transactions = $2::jsonb || transactions
        WHERE email = $3 AND password = $4 AND wallet >= $1
        RETURNING *`,
      [price, tx, cleanEmail, password]
    );

    if (updated.rows.length === 0) {
      const found = await pool.query('SELECT password FROM users WHERE email = $1', [cleanEmail]);
      if (found.rows.length === 0 || found.rows[0].password !== password) {
        return res.status(403).json({ error: 'Invalid credentials' });
      }
      return res.status(402).json({ error: 'Insufficient wallet balance' });
    }

    return res.json({ success: true, user: rowToUser(updated.rows[0]) });
  } catch (err) {
    console.error('[purchase] error:', err);
    return res.status(500).json({ error: 'Purchase failed' });
  }
});

// ============================================================
// DEPOSITS (bank transfer via CTEX)
// ============================================================

// Creates a CTEX payment and returns the bank account the customer must
// transfer to. If CTEX does not return an account number, the request fails.
// Nothing is shown to the customer in that case.
app.post('/api/deposits/initiate', async (req, res) => {
  try {
    if (!CTEXPAY_API_KEY) {
      return res.status(500).json({ error: 'Payment provider key not configured on server' });
    }

    const { userId, amount } = req.body || {};
    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'userId is required' });
    }

    const userQ = await pool.query('SELECT * FROM users WHERE user_id = $1', [userId]);
    if (userQ.rows.length === 0) {
      return res.status(404).json({ error: 'User not found for this userId' });
    }
    const userRecord = rowToUser(userQ.rows[0]);

    let customerId;
    try {
      customerId = await ensureCtexCustomer(userRecord);
    } catch (err) {
      console.error('[initiate] customer setup failed:', ctexErrorMessage(err, 'unknown'));
      return res.status(502).json({ error: 'Could not set up your payment profile. Please try again.' });
    }

    const naira = Number(amount);
    if (!Number.isFinite(naira) || naira < 1000) {
      return res.status(400).json({ error: 'Minimum deposit is ₦1,000' });
    }

    const kobo = Math.round(naira * 100);
    if (kobo < 50 || kobo > 1000000000) {
      return res.status(400).json({ error: 'Amount out of allowed range' });
    }

    const reference = makeReference();
    const idempotencyKey = makeIdempotencyKey();
    const tempRef = `INIT-${idempotencyKey}`;

    const firstName = userRecord.firstName || 'Customer';
    const lastName  = userRecord.lastName  || 'User';
    const phone     = userRecord.phone     || '';

    // Record the attempt before calling CTEX so it can be reconciled if the call fails.
    await pool.query(
      `INSERT INTO payments
        (payment_reference, merchant_reference, user_id, email, first_name, last_name, phone,
         amount_naira, amount_kobo, status, credited, fallback, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'INITIATING',FALSE,FALSE,$10)`,
      [tempRef, reference, userId, userRecord.email, firstName, lastName, phone, naira, kobo, idempotencyKey]
    );

    const payload = {
      customerId,
      amount: kobo,
      currency: 'NGN',
      reference,
      description: `NUMERA wallet deposit (₦${naira.toLocaleString()})`,
      paymentMethod: 'ACCOUNT_TRANSFER',
      metadata: {
        type: 'deposit',
        userId,
        firstName,
        lastName,
        email: userRecord.email,
        phone,
      },
    };

    let p;
    try {
      p = await createCtexPayment(payload, idempotencyKey);
    } catch (err) {
      const status = err.response?.status || 502;
      console.error(`[initiate] CTEX PAY failed (${status}): ${ctexErrorMessage(err, 'unknown')} key=${idempotencyKey}`);
      await pool.query(
        `UPDATE payments SET status = 'INIT_FAILED', updated_at = NOW() WHERE payment_reference = $1`,
        [tempRef]
      );
      return res.status(502).json({ error: 'Could not start your payment. Please try again in a moment.' });
    }

    const instr = p?.paymentInstructions || {};
    if (!p || !p.paymentReference || !instr.accountNumber) {
      console.error(`[initiate] CTEX returned no account details. key=${idempotencyKey}`);
      await pool.query(
        `UPDATE payments SET status = 'INIT_FAILED', updated_at = NOW() WHERE payment_reference = $1`,
        [tempRef]
      );
      return res.status(502).json({ error: 'Bank details are unavailable right now. Please try again.' });
    }

    await pool.query(
      `UPDATE payments
         SET payment_reference = $1,
             merchant_reference = $2,
             checkout_url = $3,
             status = $4,
             updated_at = NOW()
       WHERE payment_reference = $5`,
      [p.paymentReference, p.merchantReference || reference, p.checkoutUrl || null, p.status || 'PENDING', tempRef]
    );

    return res.json({
      success: true,
      paymentReference: p.paymentReference,
      amount: naira,
      status: p.status || 'PENDING',
      instructions: {
        bankName: instr.bankName || null,
        accountName: instr.accountName || null,
        accountNumber: instr.accountNumber,
        expiresAt: instr.expiresAt || p.expiresAt || null,
      },
      checkoutUrl: p.checkoutUrl || null,
    });
  } catch (err) {
    console.error('[initiate] unexpected error:', err);
    return res.status(500).json({ error: 'Payment initialization failed' });
  }
});

// Called by the frontend when the customer taps "I've sent the money".
app.post('/api/deposits/verify', async (req, res) => {
  try {
    const { paymentReference, userId } = req.body || {};
    if (!paymentReference) return res.status(400).json({ error: 'paymentReference is required' });
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const payQ = await pool.query('SELECT * FROM payments WHERE payment_reference = $1', [paymentReference]);
    if (payQ.rows.length === 0) return res.status(404).json({ error: 'Payment not found' });
    if (String(payQ.rows[0].user_id) !== String(userId)) {
      return res.status(403).json({ error: 'This payment does not belong to that user' });
    }

    try {
      await syncPaymentWithCtex(paymentReference);
    } catch (err) {
      // Not a failure for the customer: the transfer may just not be confirmed yet.
      console.error('[verify] CTEX error:', err.response?.status || '', ctexErrorMessage(err, 'verify failed'));
    }

    const payment = (await pool.query('SELECT * FROM payments WHERE payment_reference = $1', [paymentReference])).rows[0];
    const userQ = await pool.query('SELECT wallet, transactions FROM users WHERE user_id = $1', [userId]);
    const u = userQ.rows[0];

    return res.json({
      success: true,
      status: payment.status,
      amount: Number(payment.amount_naira),
      credited: payment.credited,
      wallet: u ? Number(u.wallet) : null,
      transactions: u && Array.isArray(u.transactions) ? u.transactions : null,
    });
  } catch (err) {
    console.error('[verify] error:', err);
    return res.status(500).json({ error: 'Verification failed' });
  }
});

// Webhook: CTEX calls this when a payment changes state. The body is only
// used to find the payment reference. The real status comes from CTEX's
// verify endpoint, authenticated with our key, so a forged webhook can't
// credit anything.
app.post('/api/webhooks/ctex', async (req, res) => {
  const body = req.body || {};
  const paymentReference = body?.data?.paymentReference || body?.paymentReference;
  console.log('[webhook] received:', body?.event || body?.type || 'unknown event', paymentReference || '(no reference)');

  if (!paymentReference) {
    return res.json({ received: true, ignored: true });
  }

  try {
    const result = await syncPaymentWithCtex(String(paymentReference));
    return res.json({ received: true, found: result !== null, status: result?.status || null });
  } catch (err) {
    // A 500 makes CTEX retry the webhook later.
    console.error('[webhook] processing failed:', ctexErrorMessage(err, 'unknown'));
    return res.status(500).json({ received: false });
  }
});

app.get('/api/deposits/:paymentReference', async (req, res) => {
  try {
    const q = await pool.query('SELECT * FROM payments WHERE payment_reference = $1', [req.params.paymentReference]);
    if (q.rows.length === 0) return res.status(404).json({ error: 'Payment not found' });
    const p = q.rows[0];
    return res.json({
      paymentReference: p.payment_reference,
      status: p.status,
      amount: Number(p.amount_naira),
      credited: p.credited,
      createdAt: p.created_at ? new Date(p.created_at).getTime() : null,
    });
  } catch (err) {
    console.error('[deposit-get] error:', err);
    return res.status(500).json({ error: 'Lookup failed' });
  }
});

// Checks pending deposits from the last 24 hours and credits any CTEX reports
// as SUCCESS. Runs every minute. Skips overlapping runs.
let polling = false;
async function pollPendingPayments() {
  if (polling) return;
  polling = true;
  try {
    const q = await pool.query(
      `SELECT payment_reference FROM payments
        WHERE credited = FALSE
          AND status = 'PENDING'
          AND payment_reference NOT LIKE 'INIT-%'
          AND created_at > NOW() - INTERVAL '24 hours'
        ORDER BY created_at ASC
        LIMIT 20`
    );
    for (const row of q.rows) {
      try {
        await syncPaymentWithCtex(row.payment_reference);
      } catch (err) {
        console.warn('[poll] could not check', row.payment_reference, ctexErrorMessage(err, ''));
      }
    }
  } catch (err) {
    console.error('[poll] error:', err.message);
  } finally {
    polling = false;
  }
}


// ============================================================
// REFUNDS & WITHDRAWALS (customer side + admin verification)
// ============================================================

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function sendError(res, err, fallback) {
  if (err && err.status) return res.status(err.status).json({ error: err.message });
  console.error('[' + fallback + '] error:', err);
  return res.status(500).json({ error: fallback });
}

// Runs fn inside one database transaction.
async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// A purchase can be refunded only if it is a number purchase (not a
// withdrawal), finished, and not already refunded.
function isRefundablePurchase(t) {
  return t && t.type === 'neg' && t.kind !== 'withdrawal' && !t.pending && !t.refunded;
}

async function initExtraTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS refund_requests (
      id SERIAL PRIMARY KEY,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      label TEXT NOT NULL,
      amount BIGINT NOT NULL,
      purchase_created_at BIGINT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_at TIMESTAMPTZ
    );
  `);
  // Only one open (not rejected) request per purchase.
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS refund_one_open_per_purchase
      ON refund_requests (user_id, purchase_created_at)
      WHERE status <> 'rejected';
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS withdrawals (
      id SERIAL PRIMARY KEY,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      amount BIGINT NOT NULL,
      bank_name TEXT NOT NULL,
      account_number TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_at TIMESTAMPTZ
    );
  `);
}

// ---------- CUSTOMER: request a refund ----------
// The amount is read from the server's stored purchase, never from the client.
app.post('/api/refunds/request', async (req, res) => {
  try {
    const { email, password, createdAt } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const purchaseTime = Number(createdAt);
    if (!cleanEmail || !password) return res.status(400).json({ error: 'email and password are required' });
    if (!Number.isFinite(purchaseTime)) return res.status(400).json({ error: 'createdAt is required' });

    const found = await pool.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);
    if (found.rows.length === 0 || found.rows[0].password !== String(password)) {
      return res.status(403).json({ error: 'Invalid credentials' });
    }
    const row = found.rows[0];
    const txs = Array.isArray(row.transactions) ? row.transactions : [];
    const purchase = txs.find((t) => Number(t.createdAt) === purchaseTime && isRefundablePurchase(t));
    if (!purchase) return res.status(404).json({ error: 'This purchase cannot be refunded.' });

    try {
      const inserted = await pool.query(
        `INSERT INTO refund_requests (user_id, email, label, amount, purchase_created_at)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [row.user_id, row.email, String(purchase.label || 'Number purchase').slice(0, 120),
         Math.abs(Number(purchase.amount)), purchaseTime]
      );
      return res.status(201).json({ success: true, requestId: inserted.rows[0].id });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ error: 'A refund request for this purchase is already waiting for review.' });
      }
      throw err;
    }
  } catch (err) {
    return sendError(res, err, 'Refund request failed');
  }
});

// ---------- CUSTOMER: request a withdrawal ----------
// The amount is taken from the wallet right away, so it can't be spent twice.
// If the admin rejects it, the amount goes back to the wallet.
app.post('/api/wallet/withdraw', async (req, res) => {
  try {
    const { email, password, amount, bankName, accountNumber } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const amt = Math.round(Number(amount));
    const bank = String(bankName || '').trim().slice(0, 80);
    const acc = String(accountNumber || '').trim();

    if (!cleanEmail || !password) return res.status(400).json({ error: 'email and password are required' });
    if (!Number.isFinite(amt) || amt < 2500) return res.status(400).json({ error: 'Minimum withdrawal is ₦2,500' });
    if (bank.length < 2) return res.status(400).json({ error: 'Please enter your bank name' });
    if (!/^\d{10}$/.test(acc)) return res.status(400).json({ error: 'Enter a valid 10-digit account number' });

    const result = await withTx(async (client) => {
      const tx = JSON.stringify([{
        label: `Withdrawal to ${bank}`,
        amount: -amt,
        type: 'neg',
        kind: 'withdrawal',
        flag: '🏦',
        createdAt: Date.now(),
      }]);
      const updated = await client.query(
        `UPDATE users
            SET wallet = wallet - $1,
                transactions = $2::jsonb || transactions
          WHERE email = $3 AND password = $4 AND wallet >= $1
          RETURNING *`,
        [amt, tx, cleanEmail, String(password)]
      );
      if (updated.rows.length === 0) {
        const found = await client.query('SELECT password FROM users WHERE email = $1', [cleanEmail]);
        if (found.rows.length === 0 || found.rows[0].password !== String(password)) {
          throw httpError(403, 'Invalid credentials');
        }
        throw httpError(402, 'Insufficient wallet balance');
      }
      const user = updated.rows[0];
      const w = await client.query(
        `INSERT INTO withdrawals (user_id, email, amount, bank_name, account_number)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [user.user_id, user.email, amt, bank, acc]
      );
      return { user: rowToUser(user), withdrawalId: w.rows[0].id };
    });

    return res.status(201).json({ success: true, user: result.user, withdrawalId: result.withdrawalId });
  } catch (err) {
    return sendError(res, err, 'Withdrawal request failed');
  }
});

// ============================================================
// ADMIN (protected by the ADMIN_KEY environment variable)
// ============================================================

function requireAdmin(req, res, next) {
  const expected = process.env.ADMIN_KEY || '';
  if (!expected) return res.status(503).json({ error: 'ADMIN_KEY is not set on the server' });
  const given = Buffer.from(String(req.get('x-admin-key') || ''));
  const want = Buffer.from(expected);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return res.status(401).json({ error: 'Wrong admin key' });
  }
  next();
}

// Accounts with balances. Passwords are never sent.
app.get('/api/admin/users', requireAdmin, async (_req, res) => {
  try {
    const q = await pool.query(
      `SELECT user_id, email, first_name, last_name, phone, wallet, created_at, referral_balance,
              (SELECT COUNT(*) FROM users r WHERE r.referred_by = users.user_id)::int AS referred_count
         FROM users ORDER BY created_at DESC`
    );
    return res.json({
      total: q.rows.length,
      users: q.rows.map((r) => ({
        userId: r.user_id,
        email: r.email,
        firstName: r.first_name,
        lastName: r.last_name,
        phone: r.phone,
        wallet: Number(r.wallet),
        referralBalance: Number(r.referral_balance),
        referredCount: r.referred_count,
        createdAt: r.created_at ? new Date(r.created_at).getTime() : null,
      })),
    });
  } catch (err) {
    return sendError(res, err, 'Could not load accounts');
  }
});

// Adds any amount to an account. "user" can be a user ID or an email.
app.post('/api/admin/credit', requireAdmin, async (req, res) => {
  try {
    const { user, amount, note } = req.body || {};
    const who = String(user || '').trim();
    const amt = Math.round(Number(amount));
    if (!who) return res.status(400).json({ error: 'user is required' });
    if (!Number.isFinite(amt) || amt <= 0 || amt > 1000000000) {
      return res.status(400).json({ error: 'Enter an amount greater than 0' });
    }
    const cleanNote = String(note || '').trim().slice(0, 120);
    const tx = JSON.stringify([{
      label: cleanNote ? `Admin credit: ${cleanNote}` : 'Admin credit',
      amount: amt,
      type: 'pos',
      flag: '💰',
      createdAt: Date.now(),
    }]);
    const updated = await pool.query(
      `UPDATE users
          SET wallet = wallet + $1,
              transactions = $2::jsonb || transactions
        WHERE user_id = $3 OR email = LOWER($3)
        RETURNING user_id, wallet`,
      [amt, tx, who]
    );
    if (updated.rows.length === 0) return res.status(404).json({ error: 'No account found for that user ID or email' });
    return res.json({ success: true, userId: updated.rows[0].user_id, wallet: Number(updated.rows[0].wallet) });
  } catch (err) {
    return sendError(res, err, 'Credit failed');
  }
});

// ---------- Withdrawals ----------
app.get('/api/admin/withdrawals', requireAdmin, async (_req, res) => {
  try {
    const q = await pool.query('SELECT * FROM withdrawals ORDER BY requested_at DESC LIMIT 500');
    return res.json({
      withdrawals: q.rows.map((w) => ({
        id: w.id,
        userId: w.user_id,
        email: w.email,
        amount: Number(w.amount),
        bankName: w.bank_name,
        accountNumber: w.account_number,
        source: w.source,
        accountName: w.account_name,
        status: w.status,
        requestedAt: w.requested_at ? new Date(w.requested_at).getTime() : null,
        decidedAt: w.decided_at ? new Date(w.decided_at).getTime() : null,
      })),
    });
  } catch (err) {
    return sendError(res, err, 'Could not load withdrawals');
  }
});

// Marks a withdrawal as paid. You send the money from your bank yourself.
app.post(['/api/admin/withdrawals/:id/approve', '/api/admin/withdrawals/:id/paid'], requireAdmin, async (req, res) => {
  try {
    const q = await pool.query(
      `UPDATE withdrawals SET status = 'approved', decided_at = NOW()
        WHERE id = $1 AND status = 'pending' RETURNING id`,
      [Number(req.params.id)]
    );
    if (q.rows.length === 0) return res.status(409).json({ error: 'This withdrawal is not pending' });
    return res.json({ success: true });
  } catch (err) {
    return sendError(res, err, 'Could not update withdrawal');
  }
});

// Rejects a withdrawal and returns the money to the wallet.
app.post('/api/admin/withdrawals/:id/reject', requireAdmin, async (req, res) => {
  try {
    await withTx(async (client) => {
      const w = await client.query(
        `UPDATE withdrawals SET status = 'rejected', decided_at = NOW()
          WHERE id = $1 AND status = 'pending' RETURNING user_id, amount, source`,
        [Number(req.params.id)]
      );
      if (w.rows.length === 0) throw httpError(409, 'This withdrawal is not pending');
      const { user_id: userId, amount, source } = w.rows[0];
      if (source === 'referral') {
        await client.query(
          'UPDATE users SET referral_balance = referral_balance + $1 WHERE user_id = $2',
          [Number(amount), userId]
        );
        return;
      }
      const tx = JSON.stringify([{
        label: 'Withdrawal rejected, refunded to wallet',
        amount: Number(amount),
        type: 'pos',
        flag: '↩️',
        createdAt: Date.now(),
      }]);
      await client.query(
        `UPDATE users SET wallet = wallet + $1, transactions = $2::jsonb || transactions WHERE user_id = $3`,
        [Number(amount), tx, userId]
      );
    });
    return res.json({ success: true });
  } catch (err) {
    return sendError(res, err, 'Could not reject withdrawal');
  }
});

// ---------- Refunds ----------
app.get('/api/admin/refunds', requireAdmin, async (_req, res) => {
  try {
    const q = await pool.query('SELECT * FROM refund_requests ORDER BY requested_at DESC LIMIT 500');
    return res.json({
      requests: q.rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        email: r.email,
        label: r.label,
        amount: Number(r.amount),
        purchasedAt: Number(r.purchase_created_at),
        status: r.status,
        requestedAt: r.requested_at ? new Date(r.requested_at).getTime() : null,
        decidedAt: r.decided_at ? new Date(r.decided_at).getTime() : null,
      })),
    });
  } catch (err) {
    return sendError(res, err, 'Could not load refund requests');
  }
});

// Approves a refund: credits the wallet and marks the purchase as refunded.
app.post('/api/admin/refunds/:id/approve', requireAdmin, async (req, res) => {
  try {
    await withTx(async (client) => {
      const r = await client.query(
        `UPDATE refund_requests SET status = 'approved', decided_at = NOW()
          WHERE id = $1 AND status = 'pending'
          RETURNING user_id, amount, purchase_created_at`,
        [Number(req.params.id)]
      );
      if (r.rows.length === 0) throw httpError(409, 'This refund is not pending');
      const { user_id: userId, amount, purchase_created_at: purchasedAt } = r.rows[0];

      const u = await client.query('SELECT transactions FROM users WHERE user_id = $1 FOR UPDATE', [userId]);
      if (u.rows.length === 0) throw httpError(404, 'Account not found');
      const txs = Array.isArray(u.rows[0].transactions) ? u.rows[0].transactions : [];

      let marked = false;
      const updatedTxs = txs.map((t) => {
        if (!marked && Number(t.createdAt) === Number(purchasedAt) && isRefundablePurchase(t)) {
          marked = true;
          return { ...t, refunded: true };
        }
        return t;
      });
      if (!marked) throw httpError(409, 'This purchase is already refunded or cannot be refunded');

      const refundEntry = {
        label: 'Refund',
        amount: Number(amount),
        type: 'pos',
        flag: '↩️',
        createdAt: Date.now(),
      };
      await client.query(
        `UPDATE users SET wallet = wallet + $1, transactions = $2::jsonb WHERE user_id = $3`,
        [Number(amount), JSON.stringify([refundEntry, ...updatedTxs]), userId]
      );
    });
    return res.json({ success: true });
  } catch (err) {
    return sendError(res, err, 'Could not approve refund');
  }
});

app.post('/api/admin/refunds/:id/reject', requireAdmin, async (req, res) => {
  try {
    const q = await pool.query(
      `UPDATE refund_requests SET status = 'rejected', decided_at = NOW()
        WHERE id = $1 AND status = 'pending' RETURNING id`,
      [Number(req.params.id)]
    );
    if (q.rows.length === 0) return res.status(409).json({ error: 'This refund is not pending' });
    return res.json({ success: true });
  } catch (err) {
    return sendError(res, err, 'Could not reject refund');
  }
});

// ============================================================
// REFERRALS & BROADCASTS: schema
// ============================================================

const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I
function newReferralCode(len = 8) {
  let out = '';
  for (let i = 0; i < len; i++) out += REF_ALPHABET[crypto.randomInt(REF_ALPHABET.length)];
  return out;
}

async function initReferralAndBroadcast() {
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_balance BIGINT NOT NULL DEFAULT 0;`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_idx ON users (referral_code);`);

  // Give every existing account a referral code.
  const missing = await pool.query('SELECT email FROM users WHERE referral_code IS NULL');
  for (const row of missing.rows) {
    for (let tries = 0; tries < 20; tries++) {
      try {
        await pool.query(
          'UPDATE users SET referral_code = $1 WHERE email = $2 AND referral_code IS NULL',
          [newReferralCode(), row.email]
        );
        break;
      } catch (err) {
        if (err.code !== '23505') throw err; // collision: try another code
      }
    }
  }

  await pool.query(`ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'wallet';`);
  await pool.query(`ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS account_name TEXT;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS broadcasts (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_user_id TEXT,
      display_limit INT NOT NULL DEFAULT 1,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS broadcast_views (
      broadcast_id INT NOT NULL REFERENCES broadcasts(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      views INT NOT NULL DEFAULT 0,
      PRIMARY KEY (broadcast_id, user_id)
    );
  `);
}

// Shared check for customer routes: email + password must match.
async function findAuthedUser(email, password) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail || !password) throw httpError(400, 'email and password are required');
  const q = await pool.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);
  if (q.rows.length === 0 || q.rows[0].password !== String(password)) throw httpError(403, 'Invalid credentials');
  return q.rows[0];
}

async function totalDepositedFor(userId) {
  const q = await pool.query(
    'SELECT COALESCE(SUM(amount_naira), 0)::bigint AS total FROM payments WHERE user_id = $1 AND credited = TRUE',
    [userId]
  );
  return Number(q.rows[0].total);
}

function maskAccount(num) {
  const n = String(num || '');
  return n.length > 4 ? '••••••' + n.slice(-4) : n;
}

// ---------- CUSTOMER: referral dashboard ----------
app.post('/api/referrals/summary', async (req, res) => {
  try {
    const row = await findAuthedUser(req.body?.email, req.body?.password);
    const [refs, deposited, wds] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS n FROM users WHERE referred_by = $1', [row.user_id]),
      totalDepositedFor(row.user_id),
      pool.query(
        `SELECT id, amount, account_name, bank_name, account_number, status, requested_at
           FROM withdrawals WHERE user_id = $1 AND source = 'referral'
          ORDER BY requested_at DESC LIMIT 20`,
        [row.user_id]
      ),
    ]);
    return res.json({
      referralCode: row.referral_code,
      referralLink: `${SITE_URL}/?ref=${row.referral_code}`,
      referredCount: refs.rows[0].n,
      referralBalance: Number(row.referral_balance),
      rewardPerReferral: REFERRAL_REWARD,
      totalDeposited: deposited,
      minDeposit: REFERRAL_MIN_DEPOSIT,
      minWithdraw: REFERRAL_MIN_WITHDRAW,
      withdrawals: wds.rows.map((w) => ({
        id: w.id,
        amount: Number(w.amount),
        bankName: w.bank_name,
        accountName: w.account_name,
        accountNumber: maskAccount(w.account_number),
        status: w.status,
        requestedAt: w.requested_at ? new Date(w.requested_at).getTime() : null,
      })),
    });
  } catch (err) {
    return sendError(res, err, 'Could not load referral details');
  }
});

// ---------- CUSTOMER: withdraw referral earnings (manual payout by admin) ----------
app.post('/api/referrals/withdraw', async (req, res) => {
  try {
    const { email, password, amount, accountName, accountNumber, bankName } = req.body || {};
    const amt = Math.round(Number(amount));
    const name = String(accountName || '').trim().slice(0, 80);
    const bank = String(bankName || '').trim().slice(0, 80);
    const acc = String(accountNumber || '').trim();

    const row = await findAuthedUser(email, password);
    if (!Number.isFinite(amt) || amt < REFERRAL_MIN_WITHDRAW) {
      return res.status(400).json({ error: `Minimum referral withdrawal is ₦${REFERRAL_MIN_WITHDRAW.toLocaleString('en-NG')}` });
    }
    if (name.length < 3) return res.status(400).json({ error: 'Enter the account name' });
    if (bank.length < 2) return res.status(400).json({ error: 'Enter your bank name' });
    if (!/^\d{10}$/.test(acc)) return res.status(400).json({ error: 'Enter a valid 10-digit account number' });

    const deposited = await totalDepositedFor(row.user_id);
    if (deposited < REFERRAL_MIN_DEPOSIT) {
      return res.status(403).json({
        error: `Deposit at least ₦${REFERRAL_MIN_DEPOSIT.toLocaleString('en-NG')} to your wallet before withdrawing referral earnings.`,
      });
    }

    const result = await withTx(async (client) => {
      const debited = await client.query(
        `UPDATE users SET referral_balance = referral_balance - $1
          WHERE user_id = $2 AND referral_balance >= $1
          RETURNING referral_balance`,
        [amt, row.user_id]
      );
      if (debited.rows.length === 0) throw httpError(402, 'Insufficient referral balance');
      const w = await client.query(
        `INSERT INTO withdrawals (user_id, email, amount, bank_name, account_number, account_name, source)
         VALUES ($1, $2, $3, $4, $5, $6, 'referral') RETURNING id`,
        [row.user_id, row.email, amt, bank, acc, name]
      );
      return { withdrawalId: w.rows[0].id, referralBalance: Number(debited.rows[0].referral_balance) };
    });
    return res.status(201).json({ success: true, ...result });
  } catch (err) {
    return sendError(res, err, 'Referral withdrawal failed');
  }
});

// ---------- CUSTOMER: broadcasts for this account ----------
// Called when the site loads or the user logs in. Each call counts as one visit.
app.post('/api/broadcasts/next', async (req, res) => {
  try {
    const row = await findAuthedUser(req.body?.email, req.body?.password);
    const due = await pool.query(
      `SELECT b.id, b.title, b.message, b.display_limit
         FROM broadcasts b
         LEFT JOIN broadcast_views v ON v.broadcast_id = b.id AND v.user_id = $1
        WHERE b.active = TRUE
          AND (b.target_type = 'all' OR (b.target_type = 'user' AND b.target_user_id = $1))
          AND COALESCE(v.views, 0) < b.display_limit
        ORDER BY b.created_at ASC
        LIMIT 5`,
      [row.user_id]
    );
    for (const b of due.rows) {
      await pool.query(
        `INSERT INTO broadcast_views (broadcast_id, user_id, views) VALUES ($1, $2, 1)
         ON CONFLICT (broadcast_id, user_id) DO UPDATE SET views = broadcast_views.views + 1`,
        [b.id, row.user_id]
      );
    }
    return res.json({ broadcasts: due.rows.map((b) => ({ id: b.id, title: b.title, message: b.message })) });
  } catch (err) {
    return sendError(res, err, 'Could not load announcements');
  }
});

// ---------- ADMIN: broadcasts ----------
app.get('/api/admin/broadcasts', requireAdmin, async (_req, res) => {
  try {
    const q = await pool.query(
      `SELECT b.*, COALESCE(SUM(v.views), 0)::int AS total_views, COUNT(v.user_id)::int AS viewers
         FROM broadcasts b LEFT JOIN broadcast_views v ON v.broadcast_id = b.id
        GROUP BY b.id ORDER BY b.created_at DESC LIMIT 200`
    );
    return res.json({
      broadcasts: q.rows.map((b) => ({
        id: b.id,
        title: b.title,
        message: b.message,
        target: b.target_type,
        targetUserId: b.target_user_id,
        displayLimit: b.display_limit,
        active: b.active,
        totalViews: b.total_views,
        viewers: b.viewers,
        createdAt: new Date(b.created_at).getTime(),
      })),
    });
  } catch (err) {
    return sendError(res, err, 'Could not load broadcasts');
  }
});

app.post('/api/admin/broadcasts', requireAdmin, async (req, res) => {
  try {
    const { title, message, target, user, displayLimit } = req.body || {};
    const cleanTitle = String(title || '').trim();
    const cleanMsg = String(message || '').trim();
    const limit = Math.round(Number(displayLimit || 1));
    if (cleanTitle.length < 1 || cleanTitle.length > 80) return res.status(400).json({ error: 'Title must be 1 to 80 characters' });
    if (cleanMsg.length < 1 || cleanMsg.length > 500) return res.status(400).json({ error: 'Message must be 1 to 500 characters' });
    if (!Number.isFinite(limit) || limit < 1 || limit > 100) return res.status(400).json({ error: 'Display count must be between 1 and 100' });

    let targetType = 'all';
    let targetUserId = null;
    if (target === 'user') {
      const who = String(user || '').trim();
      if (!who) return res.status(400).json({ error: 'Enter the user ID or email' });
      const found = await pool.query('SELECT user_id FROM users WHERE user_id = $1 OR email = LOWER($1)', [who]);
      if (found.rows.length === 0) return res.status(404).json({ error: 'No account found for that user ID or email' });
      targetType = 'user';
      targetUserId = found.rows[0].user_id;
    } else if (target !== 'all') {
      return res.status(400).json({ error: 'Target must be "all" or "user"' });
    }

    const inserted = await pool.query(
      `INSERT INTO broadcasts (title, message, target_type, target_user_id, display_limit)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [cleanTitle, cleanMsg, targetType, targetUserId, limit]
    );
    return res.status(201).json({ success: true, id: inserted.rows[0].id });
  } catch (err) {
    return sendError(res, err, 'Could not create broadcast');
  }
});

app.post('/api/admin/broadcasts/:id/toggle', requireAdmin, async (req, res) => {
  try {
    const q = await pool.query(
      'UPDATE broadcasts SET active = NOT active WHERE id = $1 RETURNING active',
      [Number(req.params.id)]
    );
    if (q.rows.length === 0) return res.status(404).json({ error: 'Broadcast not found' });
    return res.json({ success: true, active: q.rows[0].active });
  } catch (err) {
    return sendError(res, err, 'Could not update broadcast');
  }
});

// ---------- START ----------
initDB()
  .then(() => initExtraTables())
  .then(() => initReferralAndBroadcast())
  .then(() => {
    setInterval(pollPendingPayments, 60 * 1000);
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`✅ NUMERA backend online on 0.0.0.0:${PORT}`);
      console.log(`   CTEX PAY API: ${CTEXPAY_API_BASE}`);
      console.log(`   Key loaded:   ${CTEXPAY_API_KEY ? 'YES' : 'NO'}`);
      console.log(`   Database:     PostgreSQL connected`);
    });
  })
  .catch((err) => {
    console.error('❌ Failed to initialise PostgreSQL:', err);
    process.exit(1);
  });
