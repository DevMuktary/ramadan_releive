const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cors = require('cors');
const { Server } = require('socket.io');
const { PrismaClient } = require('@prisma/client');
require('dotenv').config();

const app = express();
const server = http.createServer(app);
const prisma = new PrismaClient();

// Trust first proxy (Coolify / Traefik / Cloudflare) for accurate IPs & HTTPS detection
app.set('trust proxy', 1);

const PORT = Number(process.env.PORT) || 3000;
const CAMPAIGN_GOAL = Math.max(1000, Number(process.env.CAMPAIGN_GOAL) || 1000000);
const PAYSTACK_PUBLIC_KEY = (process.env.PAYSTACK_PUBLIC_KEY || '').trim();
const PAYSTACK_SECRET_KEY = (process.env.PAYSTACK_SECRET_KEY || '').trim();
const PAYSTACK_DEFAULT_EMAIL = (process.env.PAYSTACK_DEFAULT_EMAIL || 'donations@abuhayyan.org').trim();
const MIN_DONATION_NGN = 100;
const MAX_DONATION_NGN = 50000000;
const TRANSFER_EXPIRY_MINUTES = 20;
const REFERENCE_REGEX = /^RAMADAN-[A-F0-9]{12}$/;
const SAFE_HOST_REGEX = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/;

if (!PAYSTACK_PUBLIC_KEY || !PAYSTACK_SECRET_KEY) {
  console.warn('[startup] PAYSTACK_PUBLIC_KEY or PAYSTACK_SECRET_KEY is not set. Payment routes will return 503 until configured.');
}

// Parse explicit CORS allowlist from APP_URL / ALLOWED_ORIGINS
function getAllowedOrigins() {
  const raw = process.env.ALLOWED_ORIGINS || process.env.APP_URL || '';
  return raw
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

const allowedOrigins = getAllowedOrigins();

const io = new Server(server, {
  cors: allowedOrigins.length > 0
    ? { origin: allowedOrigins, methods: ['GET', 'POST'] }
    : undefined,
});

// Security Headers + Strict CSP
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://js.paystack.co', 'https://checkout.paystack.com'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://paystack.com', 'https://*.paystack.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:', 'https://checkout.paystack.com', 'https://*.paystack.com'],
      connectSrc: ["'self'", 'ws:', 'wss:', 'https://api.paystack.co', 'https://checkout.paystack.com'],
      frameSrc: ["'self'", 'https://checkout.paystack.com', 'https://standard.paystack.co', 'https://js.paystack.co'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));

app.use(cors({
  origin(origin, callback) {
    // Allow non-browser requests or same-origin requests without Origin header
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(null, false);
  },
}));

// Capture exact rawBody bytes for Paystack HMAC-SHA512 webhook verification
app.use(express.json({
  limit: '100kb',
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  },
}));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

// Static assets & EJS view engine (no long cache on CSS/JS so deploys apply immediately)
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  maxAge: 0,
}));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Rate Limiting
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
});

const donateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many donation attempts. Please wait a few minutes and try again.' },
});

const statusLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many status checks. Please wait a moment.' },
});

app.use((req, res, next) => {
  if (req.path === '/paystack/webhook' || req.path === '/health') return next();
  return generalLimiter(req, res, next);
});

// --- HELPERS ---

function resolveCanonicalBaseUrl(req) {
  const configured = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (configured && /^https?:\/\/[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(configured)) {
    return configured;
  }
  const rawHost = String(req.headers.host || '').trim();
  const safeHost = SAFE_HOST_REGEX.test(rawHost) ? rawHost : `localhost:${PORT}`;
  const proto = req.protocol === 'https' ? 'https' : 'http';
  return `${proto}://${safeHost}`;
}

function stripControlChars(str) {
  return str.replace(/[\u0000-\u001F\u007F]/g, '').trim();
}

function buildPaystackEmail(providedEmail, reference) {
  if (providedEmail) return providedEmail;
  const atIdx = PAYSTACK_DEFAULT_EMAIL.indexOf('@');
  if (atIdx > 0) {
    const local = PAYSTACK_DEFAULT_EMAIL.slice(0, atIdx).split('+')[0];
    const domain = PAYSTACK_DEFAULT_EMAIL.slice(atIdx + 1);
    return `${local}+${reference.toLowerCase()}@${domain}`;
  }
  return `donor+${reference.toLowerCase()}@abuhayyan.org`;
}

function validateDonationInput(body) {
  if (!body || typeof body !== 'object') {
    return { error: 'Invalid request payload.' };
  }

  if (typeof body.amount !== 'number' && typeof body.amount !== 'string') {
    return { error: `Please enter an amount between ₦${MIN_DONATION_NGN.toLocaleString()} and ₦${MAX_DONATION_NGN.toLocaleString()}.` };
  }

  const rawAmount = typeof body.amount === 'string'
    ? body.amount.replace(/,/g, '').trim()
    : body.amount;
  const parsedAmount = rawAmount === '' ? NaN : Number(rawAmount);

  if (!Number.isFinite(parsedAmount) || parsedAmount < MIN_DONATION_NGN || parsedAmount > MAX_DONATION_NGN) {
    return { error: `Please enter an amount between ₦${MIN_DONATION_NGN.toLocaleString()} and ₦${MAX_DONATION_NGN.toLocaleString()}.` };
  }

  const amountKobo = Math.round(parsedAmount * 100);
  const amount = amountKobo / 100;

  const rawEmail = typeof body.email === 'string' ? stripControlChars(body.email).toLowerCase() : '';
  const providedEmail = (rawEmail && rawEmail.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail))
    ? rawEmail
    : null;

  const rawName = typeof body.name === 'string' ? stripControlChars(body.name) : '';
  const donorName = rawName ? rawName.slice(0, 80) : 'Anonymous';

  const rawComment = typeof body.comment === 'string' ? stripControlChars(body.comment) : '';
  const comment = rawComment ? rawComment.slice(0, 280) : null;

  return {
    data: {
      amount,
      amountKobo,
      providedEmail,
      donorName,
      comment,
    },
  };
}

function generateReference() {
  return `RAMADAN-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
}

function verifyPaystackSignature(rawBody, signatureHeader) {
  if (!PAYSTACK_SECRET_KEY || !Buffer.isBuffer(rawBody) || typeof signatureHeader !== 'string') {
    return false;
  }
  const expected = crypto
    .createHmac('sha512', PAYSTACK_SECRET_KEY)
    .update(rawBody)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(signatureHeader.trim().toLowerCase(), 'utf8');
  if (expectedBuf.length !== receivedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

/**
 * Atomically and idempotently confirms a pending donation after verifying
 * Paystack payment status, currency, and paid kobo amount.
 */
async function confirmDonation(reference, paystackData) {
  if (!reference || !REFERENCE_REGEX.test(String(reference)) || !paystackData || paystackData.status !== 'success') {
    return { confirmed: false, status: 'pending' };
  }

  if (paystackData.reference && String(paystackData.reference) !== reference) {
    console.warn(`[security] Reference mismatch: expected ${reference}, got ${paystackData.reference}`);
    return { confirmed: false, status: 'failed' };
  }

  if (paystackData.metadata?.campaign && paystackData.metadata.campaign !== 'ramadan-relief') {
    return { confirmed: false, status: 'ignored' };
  }

  if (paystackData.currency && String(paystackData.currency).toUpperCase() !== 'NGN') {
    console.warn(`[security] Currency mismatch for ${reference}: ${paystackData.currency}`);
    return { confirmed: false, status: 'failed' };
  }

  const existing = await prisma.donation.findUnique({ where: { reference } });
  if (!existing) {
    return { confirmed: false, status: 'not_found' };
  }

  if (existing.status === 'success') {
    return { confirmed: true, status: 'success', duplicate: true };
  }

  const expectedKobo = existing.amountKobo ?? Math.round(existing.amount * 100);
  const paidKobo = Number(paystackData.amount);
  if (!Number.isFinite(paidKobo) || paidKobo < expectedKobo) {
    console.warn(`[security] Amount mismatch for ${reference}: expected ${expectedKobo} kobo, got ${paidKobo} kobo`);
    await prisma.donation.updateMany({
      where: { reference, status: 'pending' },
      data: { status: 'failed' },
    });
    return { confirmed: false, status: 'failed' };
  }

  const channel = paystackData.channel === 'bank_transfer' ? 'bank_transfer' : (paystackData.channel || existing.paymentChannel);

  // Atomic conditional update prevents duplicate Socket.IO broadcasts on concurrent webhook + verify calls
  const updateResult = await prisma.donation.updateMany({
    where: { reference, status: 'pending' },
    data: {
      status: 'success',
      paymentChannel: channel,
      paidAt: new Date(),
    },
  });

  if (updateResult.count === 1) {
    const stats = await prisma.donation.aggregate({
      _sum: { amount: true },
      _count: { id: true },
      where: { status: 'success' },
    });

    io.emit('new_donation', {
      donorName: existing.donorName,
      amount: existing.amount,
      comment: existing.comment,
      totalRaised: stats._sum.amount || 0,
      totalCount: stats._count.id || 0,
    });
  }

  return { confirmed: true, status: 'success' };
}

// --- ROUTES ---

// Healthcheck for Docker & Coolify
app.get('/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({ status: 'ok' });
  } catch (error) {
    console.error('[health] Database check failed:', error.message);
    res.status(503).json({ status: 'error' });
  }
});

// Home page
app.get('/', async (req, res) => {
  try {
    const [stats, recentDonations] = await Promise.all([
      prisma.donation.aggregate({
        _sum: { amount: true },
        _count: { id: true },
        where: { status: 'success' },
      }),
      prisma.donation.findMany({
        where: { status: 'success' },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: {
          donorName: true,
          amount: true,
          comment: true,
          createdAt: true,
        },
      }),
    ]);

    const raised = stats._sum.amount || 0;
    const totalCount = stats._count.id || 0;
    const baseUrl = resolveCanonicalBaseUrl(req);

    res.render('index', {
      raised,
      totalCount,
      goal: CAMPAIGN_GOAL,
      donations: recentDonations,
      publicKey: PAYSTACK_PUBLIC_KEY,
      shareUrl: baseUrl,
      ogImageUrl: `${baseUrl}/images/banner.jpg`,
    });
  } catch (error) {
    console.error('[home] Error loading campaign page:', error.message);
    res.status(500).send('System is currently under maintenance. Please check back shortly.');
  }
});

// Paginated public donations list (for "See all" modal; exposes zero PII)
app.get('/donations', async (req, res) => {
  const offset = Math.max(0, Number.parseInt(String(req.query.offset || '0'), 10) || 0);
  const limit = Math.min(50, Math.max(1, Number.parseInt(String(req.query.limit || '50'), 10) || 50));

  try {
    const [totalCount, rows] = await Promise.all([
      prisma.donation.count({ where: { status: 'success' } }),
      prisma.donation.findMany({
        where: { status: 'success' },
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit,
        select: {
          donorName: true,
          amount: true,
          comment: true,
          createdAt: true,
        },
      }),
    ]);

    return res.json({
      donations: rows,
      totalCount,
      hasMore: offset + rows.length < totalCount,
    });
  } catch (error) {
    console.error('[donations] Error loading donations:', error.message);
    return res.status(500).json({ error: 'Unable to load donations right now.' });
  }
});

// Channel A: Single-Use Pay with Bank Transfer (Paystack Charge API)
app.post('/donate/transfer', donateLimiter, async (req, res) => {
  if (!PAYSTACK_SECRET_KEY) {
    return res.status(503).json({ error: 'Payment gateway is not configured yet.' });
  }

  const validation = validateDonationInput(req.body);
  if (validation.error) {
    return res.status(400).json({ error: validation.error });
  }

  const clean = validation.data;
  const reference = generateReference();
  const paystackEmail = buildPaystackEmail(clean.providedEmail, reference);
  const expiresAt = new Date(Date.now() + TRANSFER_EXPIRY_MINUTES * 60 * 1000);

  try {
    await prisma.donation.create({
      data: {
        amount: clean.amount,
        amountKobo: clean.amountKobo,
        currency: 'NGN',
        email: clean.providedEmail,
        donorName: clean.donorName,
        comment: clean.comment,
        reference,
        paymentChannel: 'bank_transfer',
        status: 'pending',
      },
    });
  } catch (dbErr) {
    console.error('[donate/transfer] Database error:', dbErr.message);
    return res.status(500).json({ error: 'Could not prepare your donation. Please try again.' });
  }

  try {
    const paystackResp = await axios.post(
      'https://api.paystack.co/charge',
      {
        email: paystackEmail,
        amount: String(clean.amountKobo),
        currency: 'NGN',
        reference,
        metadata: {
          donor_name: clean.donorName,
          campaign: 'ramadan-relief',
          custom_fields: [
            {
              display_name: 'Donor Name',
              variable_name: 'donor_name',
              value: clean.donorName,
            },
          ],
        },
        bank_transfer: {
          account_expires_at: expiresAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
        },
      },
      {
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      }
    );

    const payload = paystackResp.data;
    const txData = payload?.data || {};
    const nested = txData.data || {};
    const bt = txData.bank_transfer || {};

    const accountNumber = txData.account_number || nested.account_number || bt.account_number;
    const accountName = txData.account_name || nested.account_name || bt.account_name || 'Paystack Checkout';
    const bankName = txData.bank?.name || nested.bank?.name || bt.bank_name || bt.bank?.name;
    const resolvedExpiresAt = txData.account_expires_at || nested.account_expires_at || bt.account_expires_at || expiresAt.toISOString();

    if (!payload?.status || !accountNumber || !bankName) {
      console.warn('[donate/transfer] Unexpected Paystack response shape, falling back to Inline bank_transfer:', JSON.stringify({
        ok: payload?.status,
        message: payload?.message,
        txStatus: txData?.status,
      }));
      if (PAYSTACK_PUBLIC_KEY) {
        return res.json({
          fallbackInline: true,
          reference,
          amountKobo: clean.amountKobo,
          email: paystackEmail,
        });
      }
      await prisma.donation.updateMany({
        where: { reference, status: 'pending' },
        data: { status: 'failed' },
      });
      return res.status(502).json({
        error: 'Unable to generate a transfer account right now. Please try paying with Card / USSD instead.',
      });
    }

    return res.json({
      reference,
      amount: clean.amount,
      currency: 'NGN',
      expiresAt: resolvedExpiresAt,
      bankTransfer: {
        accountNumber: String(accountNumber),
        accountName: String(accountName),
        bankName: String(bankName),
      },
    });
  } catch (error) {
    const status = error.response?.status;
    const apiMessage = error.response?.data?.message;
    console.warn('[donate/transfer] Paystack /charge error, falling back to Inline bank_transfer:', status || error.message, apiMessage || '');

    if (PAYSTACK_PUBLIC_KEY) {
      return res.json({
        fallbackInline: true,
        reference,
        amountKobo: clean.amountKobo,
        email: paystackEmail,
      });
    }

    await prisma.donation.updateMany({
      where: { reference, status: 'pending' },
      data: { status: 'failed' },
    }).catch(() => {});

    return res.status(502).json({
      error: 'Could not reach the bank transfer service. Please try again or choose Card / USSD.',
    });
  }
});

// Channel B: Card / USSD / Online via Paystack Inline
app.post('/donate/initialize', donateLimiter, async (req, res) => {
  if (!PAYSTACK_PUBLIC_KEY || !PAYSTACK_SECRET_KEY) {
    return res.status(503).json({ error: 'Payment gateway is not configured yet.' });
  }

  const validation = validateDonationInput(req.body);
  if (validation.error) {
    return res.status(400).json({ error: validation.error });
  }

  const clean = validation.data;
  const reference = generateReference();
  const paystackEmail = buildPaystackEmail(clean.providedEmail, reference);

  try {
    await prisma.donation.create({
      data: {
        amount: clean.amount,
        amountKobo: clean.amountKobo,
        currency: 'NGN',
        email: clean.providedEmail,
        donorName: clean.donorName,
        comment: clean.comment,
        reference,
        paymentChannel: 'card',
        status: 'pending',
      },
    });

    return res.json({
      reference,
      amountKobo: clean.amountKobo,
      email: paystackEmail,
    });
  } catch (error) {
    console.error('[donate/initialize] Database error:', error.message);
    return res.status(500).json({ error: 'Could not prepare your donation. Please try again.' });
  }
});

// Poll or manually verify donation status (exposes zero PII)
app.get('/donate/:reference/status', statusLimiter, async (req, res) => {
  const reference = String(req.params.reference || '').trim();
  if (!REFERENCE_REGEX.test(reference)) {
    return res.status(400).json({ error: 'Invalid payment reference.' });
  }

  try {
    const donation = await prisma.donation.findUnique({
      where: { reference },
      select: { status: true },
    });

    if (!donation) {
      return res.status(404).json({ error: 'Donation reference not found.' });
    }

    if (donation.status !== 'pending' || !PAYSTACK_SECRET_KEY) {
      return res.json({ status: donation.status });
    }

    // Fallback verification against Paystack API in case webhook delivery is delayed
    try {
      const verifyResp = await axios.get(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
        {
          headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` },
          timeout: 10000,
        }
      );

      const txData = verifyResp.data?.data;
      if (txData?.status === 'success') {
        const result = await confirmDonation(reference, txData);
        return res.json({ status: result.status });
      }
      if (txData?.status === 'failed') {
        await prisma.donation.updateMany({
          where: { reference, status: 'pending' },
          data: { status: 'failed' },
        });
        return res.json({ status: 'failed' });
      }
    } catch (verifyErr) {
      // Paystack returns 400/404 for unpaid pending charges before transfer arrives
      if (verifyErr.response?.status && verifyErr.response.status >= 500) {
        console.warn('[donate/status] Paystack verify temporary error:', verifyErr.response.status);
      }
    }

    return res.json({ status: 'pending' });
  } catch (error) {
    console.error('[donate/status] Error:', error.message);
    return res.status(500).json({ error: 'Unable to check payment status right now.' });
  }
});

// Paystack Webhook (Cryptographic raw-body HMAC-SHA512 + atomic confirmation)
app.post('/paystack/webhook', async (req, res) => {
  if (!PAYSTACK_SECRET_KEY) {
    return res.sendStatus(503);
  }

  const signature = req.headers['x-paystack-signature'];
  if (!verifyPaystackSignature(req.rawBody, signature)) {
    return res.sendStatus(401);
  }

  try {
    const event = req.body;
    const reference = String(event?.data?.reference || '').trim();

    // Ignore webhook events from other apps sharing the same Paystack account
    if (!REFERENCE_REGEX.test(reference)) {
      return res.sendStatus(200);
    }

    if (event?.event === 'charge.success') {
      const result = await confirmDonation(reference, event.data);
      if (result.confirmed && !result.duplicate) {
        console.log(`[webhook] Confirmed donation ${reference}`);
      }
    } else if (event?.event === 'charge.failed' || event?.event === 'bank.transfer.rejected') {
      await prisma.donation.updateMany({
        where: { reference, status: 'pending' },
        data: { status: 'failed' },
      });
    }

    return res.sendStatus(200);
  } catch (error) {
    console.error('[webhook] Processing error:', error.message);
    return res.sendStatus(500);
  }
});

const activeServer = server.listen(PORT, () => {
  console.log(`Ramadan Relief server listening on port ${PORT}`);
});

async function shutdown(signal) {
  console.log(`[shutdown] Received ${signal}, closing server...`);
  activeServer.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
