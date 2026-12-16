lconst express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');

require('dotenv').config();

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(cors({
  origin: true,
  credentials: true,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.options('*', cors());

// Serve index.html and any static assets from repo root
app.use(express.static(__dirname));
app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ---------- CONFIG ----------
const CTEXPAY_API_BASE = process.env.CTEXPAY_API_BASE || 'https://api.ctex.online/api/v1';
const CTEXPAY_API_KEY  = process.env.CTEXPAY_API_KEY || '';
const FRONTEND_URL     = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
const PORT             = process.env.PORT || 10000;
const PAYMENT_FALLBACK_EMAIL = process.env.PAYMENT_FALLBACK_EMAIL || 'payments.numera@gmail.com';

const FALLBACK_ACCOUNT = {
  bankName: 'Moniepoint',
  accountName: 'fortune',
  accountNumber: '5097550936',
};

if (!CTEXPAY_API_KEY) {
  console.error('❌ CTEXPAY_API_KEY is missing — deposits will fail.');
}
if (!process.env.DATABASE_URL) {
  console.error('❌ DATABASE_URL is missing — PostgreSQL will fail to connect.');
}

// ---------- POSTGRESQL ----------
// Render provides DATABASE_URL; enable SSL for remote Render Postgres.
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
    wallet: Number(row.wallet),
    transactions: Array.isArray(row.transactions) ? row.transactions : [],
    createdAt: row.created_at ? new Date(row.created_at).getTime() : Date.now(),
  };
}

// ---------- HELPERS ----------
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

// ---------- CTEX PAY CLIENT ----------
const ctex = axios.create({
  baseURL: CTEXPAY_API_BASE,
  timeout: 25000,
  headers: {
    Authorization: `Bearer ${CTEXPAY_API_KEY}`,
    'Content-Type': 'application/json',
  },
});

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
    const { firstName, lastName, email, phone, password } = req.body || {};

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

    let userId;
    for (let tries = 0; tries < 10; tries++) {
      userId = generateUserId(10);
      const dup = await pool.query('SELECT user_id FROM users WHERE user_id = $1', [userId]);
      if (dup.rows.length === 0) break;
    }

    const username = `${cleanFirst} ${cleanLast}`.trim();
    const now = Date.now();
    const transactions = [
      { label: 'Welcome bonus', amount: 100, type: 'pos', flag: '🎁', createdAt: now },
    ];

    const inserted = await pool.query(
      `INSERT INTO users (email, user_id, first_name, last_name, username, phone, password, wallet, transactions)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
       RETURNING *`,
      [cleanEmail, userId, cleanFirst, cleanLast, username, cleanPhone, cleanPass, 100, JSON.stringify(transactions)]
    );

    const user = rowToUser(inserted.rows[0]);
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

app.post('/api/auth/sync', async (req, res) => {
  try {
    const { email, password, wallet, transactions } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return res.status(400).json({ error: 'email is required' });

    const found = await pool.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);
    if (found.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const row = found.rows[0];
    if (password && row.password !== password) return res.status(403).json({ error: 'Invalid credentials' });

    const nextWallet = (typeof wallet === 'number' && Number.isFinite(wallet)) ? wallet : Number(row.wallet);
    const nextTx = Array.isArray(transactions) ? transactions : row.transactions;

    const updated = await pool.query(
      `UPDATE users SET wallet = $1, transactions = $2::jsonb WHERE email = $3 RETURNING *`,
      [nextWallet, JSON.stringify(nextTx), cleanEmail]
    );

    return res.json({ success: true, user: rowToUser(updated.rows[0]) });
  } catch (err) {
    console.error('[sync] error:', err);
    return res.status(500).json({ error: 'Sync failed' });
  }
});

// ============================================================
// DEPOSITS
// ============================================================

app.post('/api/deposits/initiate', async (req, res) => {
  try {
    if (!CTEXPAY_API_KEY) {
      return res.status(500).json({ error: 'Payment provider key not configured on server' });
    }

    const { userId, email, amount } = req.body || {};
    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'userId is required' });
    }

    const userQ = await pool.query('SELECT * FROM users WHERE user_id = $1', [userId]);
    if (userQ.rows.length === 0) {
      return res.status(404).json({ error: 'User not found for this userId' });
    }
    const userRecord = rowToUser(userQ.rows[0]);

    const cleanEmail = isValidEmail(email) ? email.trim().toLowerCase() : userRecord.email;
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

    const firstName = userRecord.firstName || 'Customer';
    const lastName  = userRecord.lastName  || 'User';
    const phone     = userRecord.phone     || '';
    const payerEmail = PAYMENT_FALLBACK_EMAIL || cleanEmail;

    const payload = {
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
        email: payerEmail,
        phone,
      },
    };

    let p = null;
    try {
      const { data } = await ctex.post('/payments', payload, {
        headers: { 'Idempotency-Key': idempotencyKey },
      });
      p = data?.data || null;
    } catch (ctexErr) {
      const status = ctexErr.response?.status || 500;
      const message = ctexErr.response?.data?.message || ctexErr.message || 'Payment initialization failed';
      console.warn(`[initiate] CTEX PAY failed (${status}: ${message}) — using fallback account`);
      p = null;
    }

    const hasValidInstructions =
      p &&
      p.paymentReference &&
      p.paymentInstructions &&
      p.paymentInstructions.accountNumber;

    if (!hasValidInstructions) {
      const fallbackRef = `FALLBACK_${reference}`;
      await pool.query(
        `INSERT INTO payments
          (payment_reference, merchant_reference, user_id, email, first_name, last_name, phone,
           amount_naira, amount_kobo, status, credited, fallback)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'PENDING',FALSE,TRUE)`,
        [fallbackRef, reference, userId, cleanEmail, firstName, lastName, phone, naira, kobo]
      );

      return res.json({
        success: true,
        paymentReference: fallbackRef,
        amount: naira,
        status: 'PENDING',
        instructions: {
          bankName: FALLBACK_ACCOUNT.bankName,
          accountName: FALLBACK_ACCOUNT.accountName,
          accountNumber: FALLBACK_ACCOUNT.accountNumber,
          expiresAt: null,
        },
        checkoutUrl: null,
      });
    }

    await pool.query(
      `INSERT INTO payments
        (payment_reference, merchant_reference, user_id, email, first_name, last_name, phone,
         amount_naira, amount_kobo, status, credited, fallback)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,FALSE,FALSE)`,
      [
        p.paymentReference,
        p.merchantReference || reference,
        userId,
        cleanEmail,
        firstName,
        lastName,
        phone,
        naira,
        kobo,
        p.status || 'PENDING',
      ]
    );

    return res.json({
      success: true,
      paymentReference: p.paymentReference,
      amount: naira,
      status: p.status || 'PENDING',
      instructions: {
        bankName: p.paymentInstructions?.bankName || null,
        accountName: p.paymentInstructions?.accountName || null,
        accountNumber: p.paymentInstructions?.accountNumber || null,
        expiresAt: p.paymentInstructions?.expiresAt || p.expiresAt || null,
      },
      checkoutUrl: p.checkoutUrl || null,
    });
  } catch (err) {
    console.error('[initiate] unexpected error:', err);
    return res.status(500).json({ error: err.message || 'Payment initialization failed' });
  }
});

app.post('/api/deposits/verify', async (req, res) => {
  try {
    const { paymentReference, userId } = req.body || {};
    if (!paymentReference) return res.status(400).json({ error: 'paymentReference is required' });
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const payQ = await pool.query('SELECT * FROM payments WHERE payment_reference = $1', [paymentReference]);
    if (payQ.rows.length === 0) return res.status(404).json({ error: 'Payment not found' });

    const payment = payQ.rows[0];
    if (String(payment.user_id) !== String(userId)) {
      return res.status(403).json({ error: 'This payment does not belong to that user' });
    }

    // Fallback payments never auto-credit — stay PENDING for manual confirmation
    if (payment.fallback) {
      await pool.query('UPDATE payments SET updated_at = NOW() WHERE payment_reference = $1', [paymentReference]);
      return res.json({
        success: true,
        status: 'PENDING',
        amount: Number(payment.amount_naira),
        alreadyCredited: false,
        credited: false,
        fallback: true,
      });
    }

    if (payment.credited) {
      return res.json({
        success: true,
        status: 'SUCCESS',
        amount: Number(payment.amount_naira),
        alreadyCredited: true,
        credited: true,
        fallback: false,
      });
    }

    if (!CTEXPAY_API_KEY) {
      return res.status(500).json({ error: 'Payment provider key not configured on server' });
    }

    const { data } = await ctex.post(`/payments/${paymentReference}/verify`);
    const latest = data?.data || {};
    const newStatus = latest.status || payment.status;

    let credited = false;
    if (newStatus === 'SUCCESS') {
      credited = true;
      await pool.query(
        `UPDATE payments SET status = $1, credited = TRUE, updated_at = NOW() WHERE payment_reference = $2`,
        [newStatus, paymentReference]
      );

      const userQ = await pool.query('SELECT * FROM users WHERE user_id = $1', [payment.user_id]);
      if (userQ.rows.length > 0) {
        const u = userQ.rows[0];
        const currentWallet = Number(u.wallet);
        const currentTx = Array.isArray(u.transactions) ? u.transactions : [];
        const newTx = [
          {
            label: 'Wallet top-up',
            amount: Number(payment.amount_naira),
            type: 'pos',
            flag: '💳',
            createdAt: Date.now(),
          },
          ...currentTx,
        ];
        await pool.query(
          'UPDATE users SET wallet = $1, transactions = $2::jsonb WHERE user_id = $3',
          [currentWallet + Number(payment.amount_naira), JSON.stringify(newTx), payment.user_id]
        );
      }
    } else {
      await pool.query(
        `UPDATE payments SET status = $1, updated_at = NOW() WHERE payment_reference = $2`,
        [newStatus, paymentReference]
      );
    }

    return res.json({
      success: true,
      status: newStatus,
      amount: Number(payment.amount_naira),
      alreadyCredited: false,
      credited,
      fallback: false,
    });
  } catch (err) {
    const status = err.response?.status || 500;
    const message = err.response?.data?.message || err.message || 'Verification failed';
    console.error('[verify] error:', status, message, err.response?.data);
    return res.status(status).json({ error: message });
  }
});

app.get('/api/deposits/:paymentReference', async (req, res) => {
  const q = await pool.query('SELECT * FROM payments WHERE payment_reference = $1', [req.params.paymentReference]);
  if (q.rows.length === 0) return res.status(404).json({ error: 'Payment not found' });
  const p = q.rows[0];
  return res.json({
    paymentReference: p.payment_reference,
    userId: p.user_id,
    status: p.status,
    amount: Number(p.amount_naira),
    credited: p.credited,
    fallback: Boolean(p.fallback),
    createdAt: p.created_at ? new Date(p.created_at).getTime() : null,
  });
});

// ---------- START ----------
initDB()
  .then(() => {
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