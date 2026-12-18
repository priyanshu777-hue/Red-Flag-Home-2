const crypto = require('crypto');

const CASHFREE_API_VERSION = '2025-01-01';

const BELLA_PLANS = {
  solo: {
    key: 'solo',
    plan_id: process.env.CASHFREE_PLAN_ID_SOLO || 'bella_solo_monthly',
    plan_name: 'Bella Solo Monthly',
    display_name: 'Bella Solo',
    amount: 999,
    currency: 'INR',
    interval_type: 'MONTH',
    intervals: 1,
    listings_label: '1 listing',
    trial_days: 7,
    auth_amount: 1
  },
  growth: {
    key: 'growth',
    plan_id: process.env.CASHFREE_PLAN_ID_GROWTH || 'bella_growth_monthly',
    plan_name: 'Bella Growth Monthly',
    display_name: 'Bella Growth',
    amount: 1699,
    currency: 'INR',
    interval_type: 'MONTH',
    intervals: 1,
    listings_label: 'Up to 3 listings',
    trial_days: 7,
    auth_amount: 1
  },
  pro: {
    key: 'pro',
    plan_id: process.env.CASHFREE_PLAN_ID_PRO || 'bella_pro_monthly',
    plan_name: 'Bella Pro Monthly',
    display_name: 'Bella Pro',
    amount: 2499,
    currency: 'INR',
    interval_type: 'MONTH',
    intervals: 1,
    listings_label: 'Up to 5 listings',
    trial_days: 7,
    auth_amount: 1
  }
};

const ensuredPlansCache = new Set();

function getCashfreeMode() {
  const raw = String(process.env.CASHFREE_ENV || '').trim().toLowerCase();
  return raw === 'production' || raw === 'prod' ? 'production' : 'sandbox';
}

function getCashfreeBaseUrl() {
  if (process.env.CASHFREE_BASE_URL) {
    return String(process.env.CASHFREE_BASE_URL).replace(/\/+$/, '');
  }
  return getCashfreeMode() === 'production'
    ? 'https://api.cashfree.com/pg'
    : 'https://sandbox.cashfree.com/pg';
}

function getCashfreeCredentials() {
  const appId = String(process.env.CASHFREE_APP_ID || '').trim();
  const secretKey = String(process.env.CASHFREE_SECRET_KEY || '').trim();
  return { appId, secretKey };
}

function isCashfreeConfigured() {
  const { appId, secretKey } = getCashfreeCredentials();
  return Boolean(appId && secretKey);
}

/**
 * Formats a Date as ISO-8601 in IST (+05:30), e.g. "2026-12-25T15:20:00+05:30",
 * which Cashfree Subscriptions API (2025-01-01) expects for subscription_first_charge_time.
 */
function formatIstIso(date) {
  const istOffsetMs = 330 * 60 * 1000;
  const istDate = new Date(date.getTime() + istOffsetMs);
  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = istDate.getUTCFullYear();
  const mm = pad(istDate.getUTCMonth() + 1);
  const dd = pad(istDate.getUTCDate());
  const hh = pad(istDate.getUTCHours());
  const mi = pad(istDate.getUTCMinutes());
  const ss = pad(istDate.getUTCSeconds());
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+05:30`;
}

/**
 * Normalize customer phone number for Cashfree (prefers 10-digit Indian mobile).
 */
function normalizeCashfreePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

function getCashfreeHeaders() {
  const { appId, secretKey } = getCashfreeCredentials();
  if (!appId || !secretKey) {
    throw new Error('Cashfree credentials (CASHFREE_APP_ID, CASHFREE_SECRET_KEY) are not configured on the server.');
  }
  return {
    'Content-Type': 'application/json',
    'x-api-version': CASHFREE_API_VERSION,
    'x-client-id': appId,
    'x-client-secret': secretKey
  };
}

/**
 * Ensures the recurring plan exists in Cashfree (POST /pg/plans) before creating a subscription with plan_id.
 * Ignores "already exists" (HTTP 409) errors idempotently.
 */
async function ensureCashfreePlan(plan) {
  const cacheKey = `${getCashfreeMode()}:${plan.plan_id}`;
  if (ensuredPlansCache.has(cacheKey)) {
    return plan.plan_id;
  }

  const baseUrl = getCashfreeBaseUrl();
  const planPayload = {
    plan_id: plan.plan_id,
    plan_name: plan.plan_name,
    plan_type: 'PERIODIC',
    plan_currency: plan.currency,
    plan_recurring_amount: plan.amount,
    plan_max_amount: plan.amount,
    plan_max_cycles: 120,
    plan_intervals: plan.intervals,
    plan_interval_type: plan.interval_type,
    plan_note: `${plan.display_name} 7-day free trial (₹1 refundable auth today, then ₹${plan.amount}/month)`
  };

  try {
    const res = await fetch(`${baseUrl}/plans`, {
      method: 'POST',
      headers: getCashfreeHeaders(),
      body: JSON.stringify(planPayload)
    });
    const data = await res.json().catch(() => ({}));
    const msg = String(data?.message || '').toLowerCase();
    if (res.ok || res.status === 409 || msg.includes('already exist')) {
      ensuredPlansCache.add(cacheKey);
      return plan.plan_id;
    }
    console.warn(`[cashfree] POST /plans notice (${res.status}):`, data?.message || data);
  } catch (err) {
    console.warn('[cashfree] ensureCashfreePlan notice:', err.message);
  }
  return plan.plan_id;
}

/**
 * Creates a Cashfree Subscription with a 7-day trial and ₹1 refundable mandate authorization.
 * Calls POST /pg/subscriptions with x-api-version: 2025-01-01.
 */
async function createCashfreeSubscription({
  subscriptionId,
  planKey,
  customerName,
  customerEmail,
  customerPhone,
  returnUrl,
  city,
  listings
}) {
  const plan = BELLA_PLANS[planKey];
  if (!plan) {
    throw new Error(`Unsupported Bella plan: ${planKey}`);
  }

  const planId = await ensureCashfreePlan(plan);

  const now = new Date();
  const trialEndDate = new Date(now.getTime() + plan.trial_days * 24 * 60 * 60 * 1000);
  const expiryDate = new Date(now.getTime() + 5 * 365 * 24 * 60 * 60 * 1000);
  const firstChargeIst = formatIstIso(trialEndDate);
  const expiryIst = formatIstIso(expiryDate);
  const cleanPhone = normalizeCashfreePhone(customerPhone);

  const payload = {
    subscription_id: subscriptionId,
    customer_details: {
      customer_name: String(customerName || '').trim().slice(0, 100),
      customer_email: String(customerEmail || '').trim().toLowerCase().slice(0, 150),
      customer_phone: cleanPhone
    },
    plan_details: {
      plan_id: planId
    },
    authorization_details: {
      authorization_amount: plan.auth_amount,
      authorization_amount_refund: true,
      payment_methods: ['upi', 'enach', 'card']
    },
    subscription_first_charge_time: firstChargeIst,
    subscription_expiry_time: expiryIst,
    subscription_meta: {
      return_url: returnUrl,
      notification_channel: ['EMAIL', 'SMS']
    },
    subscription_tags: {
      plan_key: plan.key,
      source: 'bella_website',
      city: String(city || '').slice(0, 60),
      listings: String(listings || '').slice(0, 20)
    }
  };

  const baseUrl = getCashfreeBaseUrl();
  const response = await fetch(`${baseUrl}/subscriptions`, {
    method: 'POST',
    headers: getCashfreeHeaders(),
    body: JSON.stringify(payload)
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errMsg = data?.message || data?.error_description || `Cashfree API returned HTTP ${response.status}`;
    const err = new Error(errMsg);
    err.statusCode = response.status;
    err.cashfreeError = data;
    throw err;
  }

  return {
    cf_subscription_id: data.cf_subscription_id || '',
    subscription_id: data.subscription_id || subscriptionId,
    subscription_session_id: data.subscription_session_id || '',
    subscription_status: data.subscription_status || 'INITIALIZED',
    next_schedule_date: data.next_schedule_date || data.subscription_first_charge_time || firstChargeIst,
    subscription_first_charge_time: data.subscription_first_charge_time || firstChargeIst,
    subscription_expiry_time: data.subscription_expiry_time || expiryIst,
    trial_end_iso: trialEndDate.toISOString(),
    plan,
    raw: data
  };
}

/**
 * Fetches latest subscription state from Cashfree GET /pg/subscriptions/{subscription_id}.
 */
async function getCashfreeSubscription(subscriptionId) {
  const baseUrl = getCashfreeBaseUrl();
  const response = await fetch(`${baseUrl}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    method: 'GET',
    headers: getCashfreeHeaders()
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data?.message || `Cashfree GET subscription failed (${response.status})`);
    err.statusCode = response.status;
    throw err;
  }
  return data;
}

/**
 * Cancels a Cashfree Subscription via POST /pg/subscriptions/{subscription_id}/manage.
 */
async function cancelCashfreeSubscription(subscriptionId) {
  const baseUrl = getCashfreeBaseUrl();
  const response = await fetch(`${baseUrl}/subscriptions/${encodeURIComponent(subscriptionId)}/manage`, {
    method: 'POST',
    headers: getCashfreeHeaders(),
    body: JSON.stringify({
      subscription_id: subscriptionId,
      action: 'CANCEL'
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data?.message || `Cashfree CANCEL subscription failed (${response.status})`);
    err.statusCode = response.status;
    err.cashfreeError = data;
    throw err;
  }
  return data;
}

/**
 * Verifies Cashfree webhook signature using HMAC-SHA256(secret, timestamp + rawBody) -> Base64,
 * and enforces a 15-minute replay protection window on x-webhook-timestamp.
 */
function verifyCashfreeWebhookSignature(rawBody, signatureHeader, timestampHeader) {
  const { secretKey } = getCashfreeCredentials();
  if (!secretKey) {
    return { valid: false, reason: 'CASHFREE_SECRET_KEY is not configured' };
  }
  if (!signatureHeader || !timestampHeader || !rawBody) {
    return { valid: false, reason: 'Missing signature, timestamp, or raw body' };
  }

  const tsStr = String(timestampHeader).trim();
  if (!/^\d{10,16}$/.test(tsStr)) {
    return { valid: false, reason: 'Invalid webhook timestamp format' };
  }
  const tsNum = Number(tsStr);
  const tsMs = tsStr.length <= 10 ? tsNum * 1000 : tsNum;
  if (Math.abs(Date.now() - tsMs) > 15 * 60 * 1000) {
    return { valid: false, reason: 'Webhook timestamp expired' };
  }

  const rawString = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const payloadToSign = tsStr + rawString;

  const computed = crypto
    .createHmac('sha256', secretKey)
    .update(payloadToSign)
    .digest('base64');

  const sigBuf = Buffer.from(String(signatureHeader).trim(), 'utf8');
  const compBuf = Buffer.from(computed, 'utf8');

  if (sigBuf.length !== compBuf.length) {
    return { valid: false, reason: 'Signature length mismatch' };
  }

  const matched = crypto.timingSafeEqual(sigBuf, compBuf);
  return matched ? { valid: true } : { valid: false, reason: 'Signature mismatch' };
}

module.exports = {
  CASHFREE_API_VERSION,
  BELLA_PLANS,
  getCashfreeMode,
  getCashfreeBaseUrl,
  isCashfreeConfigured,
  formatIstIso,
  normalizeCashfreePhone,
  ensureCashfreePlan,
  createCashfreeSubscription,
  getCashfreeSubscription,
  cancelCashfreeSubscription,
  verifyCashfreeWebhookSignature
};
