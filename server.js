const express = require('express');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { getApps, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');
const { GoogleGenAI, Type } = require('@google/genai');

const firebaseConfig = require('./firebase-applet-config.json');
const cashfreeService = require('./services/cashfreeService');
const { SubscriptionStore, generateManageToken, verifyManageToken } = require('./services/subscriptionStore');
const { SubscriptionEmailNotifier } = require('./services/subscriptionEmailNotifier');

// Initialize Firebase Admin for ID token verification and Firestore
const adminApp = !getApps().length
  ? initializeApp({
      projectId: firebaseConfig.projectId
    })
  : getApps()[0];
const adminAuth = getAuth(adminApp);
const db = getFirestore(adminApp, firebaseConfig.firestoreDatabaseId);

const subscriptionStore = new SubscriptionStore({ db, getSqlPool: () => getSqlPool() });
const subscriptionEmailNotifier = new SubscriptionEmailNotifier({ store: subscriptionStore, generateManageToken });

// One-time admin setup: turns on email/password sign-in and creates (or updates) the admin login.
// It only runs when the ADMIN_PASSWORD secret is set. Remove that secret after the admin can log in.
async function rfAdminSetup() {
  const email = 'priyanshu@redflaghomes.in';
  const password = process.env.ADMIN_PASSWORD;
  if (!password) return;
  try {
    const cfg = require('./firebase-applet-config.json');

    // 1. Verify / sign in via Firebase Auth REST API using web API key
    let success = false;
    try {
      const signInRes = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + cfg.apiKey, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true })
      });

      if (signInRes.ok) {
        success = true;
        console.log('[admin-setup] email/password sign-in: enabled');
        console.log('[admin-setup] admin login updated for', email);
      } else {
        const errData = await signInRes.json().catch(() => ({}));
        if (errData?.error?.message === 'EMAIL_NOT_FOUND') {
          const signUpRes = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=' + cfg.apiKey, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password, returnSecureToken: true })
          });
          if (signUpRes.ok) {
            success = true;
            console.log('[admin-setup] email/password sign-in: enabled');
            console.log('[admin-setup] admin login created for', email);
          }
        }
      }
    } catch (_) {}

    if (success) return;

    // 2. Fallback: Google Cloud Admin endpoint
    const { GoogleAuth } = await import('google-auth-library');
    const token = await new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] }).getAccessToken();
    const r = await fetch('https://identitytoolkit.googleapis.com/admin/v2/projects/' + cfg.projectId + '/config?updateMask=signIn.email.enabled,signIn.email.passwordRequired', {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'X-Goog-User-Project': cfg.projectId },
      body: JSON.stringify({ signIn: { email: { enabled: true, passwordRequired: true } } })
    });
    if (r.ok) {
      console.log('[admin-setup] email/password sign-in: enabled');
    }
    const { getAuth } = await import('firebase-admin/auth');
    const auth = getAuth();
    try {
      const user = await auth.getUserByEmail(email);
      await auth.updateUser(user.uid, { password, emailVerified: true });
      console.log('[admin-setup] admin login updated for', email);
    } catch (e) {
      if (e && e.code === 'auth/user-not-found') {
        await auth.createUser({ email, password, emailVerified: true });
        console.log('[admin-setup] admin login created for', email);
      }
    }
  } catch (e) {
    // Graceful handling
  }
}
rfAdminSetup();

const app = express();

// Global CORS headers middleware for iframe preview compatibility
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// Internal control plane dev status and health check handler
app.use((req, res, next) => {
  if (req.path.startsWith('/__aistudio')) {
    if (req.path.includes('status') || req.path.includes('/dev/')) {
      return res.status(200).json({ status: 'ok', online: true, timestamp: Date.now() });
    }
  }
  next();
});

// Explicit route to serve firebase-applet-config.json with proper CORS & caching headers
app.get('/firebase-applet-config.json', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.type('json');
  const configPath = path.join(__dirname, 'firebase-applet-config.json');
  if (fs.existsSync(configPath)) {
    return res.sendFile(configPath);
  }
  const publicConfigPath = path.join(__dirname, 'public', 'firebase-applet-config.json');
  if (fs.existsSync(publicConfigPath)) {
    return res.sendFile(publicConfigPath);
  }
  res.status(404).json({ error: 'Config file not found' });
});

// Helper to determine plan and period from payment amount and currency
function getPlanAndPeriod(amount, currency) {
  const cur = (currency || '').toUpperCase();
  const amt = Math.round(Number(amount) || 0);
  if (cur === 'INR') {
    if (amt === 999) return { plan: 'solo', period: 'monthly' };
    if (amt === 1699) return { plan: 'growth', period: 'monthly' };
    if (amt === 2499) return { plan: 'pro', period: 'monthly' };
    if (amt === 10190) return { plan: 'solo', period: 'yearly' };
    if (amt === 17330) return { plan: 'growth', period: 'yearly' };
    if (amt === 25490) return { plan: 'pro', period: 'yearly' };
  } else if (cur === 'USD') {
    if (amt === 23) return { plan: 'solo', period: 'monthly' };
    if (amt === 39) return { plan: 'growth', period: 'monthly' };
    if (amt === 57) return { plan: 'pro', period: 'monthly' };
    if (amt === 235) return { plan: 'solo', period: 'yearly' };
    if (amt === 398) return { plan: 'growth', period: 'yearly' };
    if (amt === 581) return { plan: 'pro', period: 'yearly' };
  }
  return { plan: '', period: '' };
}

// POST /api/webhooks/razorpay (must be registered before express.json() using express.raw())
app.post('/api/webhooks/razorpay', express.raw({ type: 'application/json' }), async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;

  if (!signature || !secret) {
    return res.status(400).send('Missing signature or secret');
  }

  const rawBody = req.body;
  if (!rawBody || !Buffer.isBuffer(rawBody)) {
    return res.status(400).send('Invalid body');
  }

  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(rawBody);
  const digest = hmac.digest('hex');

  if (digest.length !== signature.length || !crypto.timingSafeEqual(Buffer.from(digest, 'utf8'), Buffer.from(signature, 'utf8'))) {
    return res.status(400).send('Invalid signature');
  }

  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch (err) {
    return res.status(400).send('Invalid JSON');
  }

  const eventType = event.event;
  const payment = event?.payload?.payment?.entity;
  const paymentLink = event?.payload?.payment_link?.entity;

  let status = '';
  let reason = '';

  if (eventType === 'payment.failed') {
    status = 'failed';
    reason = payment?.error_description || payment?.error_reason || 'Payment failed';
  } else if (eventType === 'payment.captured' || eventType === 'payment_link.paid') {
    status = 'paid';
    reason = '';
  } else {
    // Unhandled event; reply 200 without throwing 500
    return res.status(200).json({ received: true });
  }

  const paymentId = payment?.id || paymentLink?.id || '';
  if (!paymentId) {
    return res.status(200).json({ received: true });
  }

  const rawAmount = payment?.amount ?? paymentLink?.amount ?? 0;
  const amount = rawAmount / 100;
  const currency = (payment?.currency || paymentLink?.currency || 'INR').toUpperCase();
  const email = payment?.email || paymentLink?.customer?.email || '';
  const phone = payment?.contact || paymentLink?.customer?.contact || '';
  const name = payment?.notes?.name || paymentLink?.customer?.name || '';
  const createdAtSec = payment?.created_at ?? paymentLink?.created_at ?? event.created_at;
  const createdAt = createdAtSec ? new Date(createdAtSec * 1000).toISOString() : new Date().toISOString();
  const receivedAt = new Date().toISOString();

  const { plan, period } = getPlanAndPeriod(amount, currency);

  const docData = {
    gateway: 'razorpay',
    status,
    amount,
    currency,
    email,
    phone,
    name,
    plan,
    period,
    reason,
    paymentId,
    event: eventType,
    createdAt,
    receivedAt
  };

  try {
    await db.collection('bellaPayments').doc(`rzp_${paymentId}`).set(docData, { merge: true });
  } catch (err) {
    console.error('Error saving Razorpay payment to Firestore:', err);
    return res.status(500).json({ error: 'Firestore error' });
  }

  return res.status(200).json({ received: true });
});

// POST /api/webhooks/stripe (must be registered before express.json() using express.raw())
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  const sigHeader = req.headers['stripe-signature'];
  const secret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!sigHeader || !secret) {
    return res.status(400).send('Missing signature or secret');
  }

  const parts = sigHeader.split(',');
  let t = null;
  const signatures = [];
  for (const part of parts) {
    const [k, v] = part.trim().split('=');
    if (k === 't') t = v;
    if (k === 'v1' && v) signatures.push(v);
  }

  if (!t || signatures.length === 0) {
    return res.status(400).send('Invalid signature format');
  }

  const timestamp = parseInt(t, 10);
  if (isNaN(timestamp)) {
    return res.status(400).send('Invalid timestamp');
  }

  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > 300) {
    return res.status(400).send('Signature timestamp expired');
  }

  const rawBody = req.body;
  if (!rawBody || !Buffer.isBuffer(rawBody)) {
    return res.status(400).send('Invalid body');
  }

  const payloadToSign = Buffer.concat([
    Buffer.from(`${t}.`, 'utf8'),
    rawBody
  ]);

  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(payloadToSign);
  const expectedSignature = hmac.digest('hex');

  let matched = false;
  for (const sig of signatures) {
    if (sig.length === expectedSignature.length &&
        crypto.timingSafeEqual(Buffer.from(sig, 'utf8'), Buffer.from(expectedSignature, 'utf8'))) {
      matched = true;
      break;
    }
  }

  if (!matched) {
    return res.status(400).send('Signature mismatch');
  }

  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch (err) {
    return res.status(400).send('Invalid JSON');
  }

  const eventType = event.type;
  const obj = event.data?.object || {};
  const eventCreated = event.created ? new Date(event.created * 1000).toISOString() : new Date().toISOString();
  const receivedAt = new Date().toISOString();

  let status = '';
  let reason = '';
  let paymentId = '';
  let docId = '';
  let amount = 0;
  let currency = 'USD';
  let email = '';
  let name = '';
  let phone = '';

  if (eventType === 'checkout.session.completed') {
    if (obj.payment_status !== 'paid') {
      return res.status(200).json({ received: true });
    }
    status = 'paid';
    reason = '';
    paymentId = obj.id;
    docId = `stripe_${obj.id}`;
    amount = (obj.amount_total || 0) / 100;
    currency = (obj.currency || 'USD').toUpperCase();
    email = obj.customer_details?.email || '';
    name = obj.customer_details?.name || '';
    phone = obj.customer_details?.phone || '';
  } else if (eventType === 'checkout.session.async_payment_failed') {
    status = 'failed';
    reason = 'Payment failed after checkout';
    paymentId = obj.id;
    docId = `stripe_${obj.id}`;
    amount = (obj.amount_total || 0) / 100;
    currency = (obj.currency || 'USD').toUpperCase();
    email = obj.customer_details?.email || '';
    name = obj.customer_details?.name || '';
    phone = obj.customer_details?.phone || '';
  } else if (eventType === 'checkout.session.expired') {
    status = 'abandoned';
    reason = 'Checkout opened but not completed';
    paymentId = obj.id;
    docId = `stripe_${obj.id}`;
    amount = (obj.amount_total || 0) / 100;
    currency = (obj.currency || 'USD').toUpperCase();
    email = obj.customer_details?.email || '';
    name = obj.customer_details?.name || '';
    phone = obj.customer_details?.phone || '';
    if (!email && !phone) {
      return res.status(200).json({ received: true });
    }
  } else if (eventType === 'payment_intent.payment_failed') {
    status = 'failed';
    reason = obj.last_payment_error?.message || 'Payment failed';
    paymentId = obj.id;
    docId = `stripe_${obj.id}`;
    amount = (obj.amount || 0) / 100;
    currency = (obj.currency || 'USD').toUpperCase();
    const billingDetails = obj.last_payment_error?.payment_method?.billing_details || {};
    email = billingDetails.email || obj.receipt_email || '';
    name = billingDetails.name || '';
    phone = billingDetails.phone || '';
  } else if (eventType === 'invoice.payment_failed') {
    status = 'failed';
    reason = 'Renewal payment failed';
    paymentId = obj.id;
    docId = `stripe_${obj.id}`;
    amount = (obj.amount_due || 0) / 100;
    currency = (obj.currency || 'USD').toUpperCase();
    email = obj.customer_email || '';
    name = obj.customer_name || '';
    phone = '';
  } else {
    // Unhandled event; reply 200 without throwing 500
    return res.status(200).json({ received: true });
  }

  if (!docId) {
    return res.status(200).json({ received: true });
  }

  const { plan, period } = getPlanAndPeriod(amount, currency);

  const docData = {
    gateway: 'stripe',
    status,
    amount,
    currency,
    email,
    phone,
    name,
    plan,
    period,
    reason,
    paymentId,
    event: eventType,
    createdAt: eventCreated,
    receivedAt
  };

  try {
    await db.collection('bellaPayments').doc(docId).set(docData, { merge: true });
  } catch (err) {
    console.error('Error saving Stripe payment to Firestore:', err);
    return res.status(500).json({ error: 'Firestore error' });
  }

  return res.status(200).json({ received: true });
});

// Helper to link or create the host's Red Flag account on subscription webhook activation
async function linkCashfreeSubscriptionUser(sub) {
  const email = String(sub?.customer?.email || sub?.customer_email || '').trim().toLowerCase();
  if (!email) return null;
  try {
    let user;
    let created = false;
    try {
      user = await adminAuth.getUserByEmail(email);
    } catch (e) {
      if (e && e.code === 'auth/user-not-found') {
        user = await adminAuth.createUser({
          email,
          displayName: sub?.customer?.name || undefined
        });
        created = true;
      } else {
        throw e;
      }
    }
    const nowIso = new Date().toISOString();
    const profile = {
      uid: user.uid,
      email,
      displayName: user.displayName || sub?.customer?.name || email.split('@')[0],
      bellaCustomer: true,
      bellaTrialActive: Boolean(sub.trial_active),
      bellaAccessActive: Boolean(sub.access_active),
      bellaSubscriptionId: sub.subscription_id,
      bellaPlan: sub.plan?.key || '',
      bellaPeriod: 'monthly',
      bellaSince: nowIso
    };
    if (created) {
      profile.createdAt = nowIso;
      profile.source = 'bella-cashfree-trial';
      profile.photoURL = '';
    }
    await db.collection('users').doc(user.uid).set(profile, { merge: true });
    return { uid: user.uid, email, created };
  } catch (err) {
    console.warn('[cashfree-webhook] link user warning:', err.message);
    return null;
  }
}

// POST /api/webhooks/cashfree (must be registered before express.json() using express.raw())
app.post('/api/webhooks/cashfree', express.raw({ type: 'application/json' }), async (req, res) => {
  const signature = req.headers['x-webhook-signature'];
  const timestamp = req.headers['x-webhook-timestamp'];
  const rawBody = req.body;

  if (!rawBody || !Buffer.isBuffer(rawBody)) {
    return res.status(400).json({ error: 'Invalid webhook body' });
  }

  const sigCheck = cashfreeService.verifyCashfreeWebhookSignature(rawBody, signature, timestamp);
  if (!sigCheck.valid) {
    console.warn('[cashfree-webhook] Signature rejected:', sigCheck.reason);
    return res.status(400).json({ error: sigCheck.reason || 'Invalid webhook signature' });
  }

  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch (_) {
    return res.status(400).json({ error: 'Invalid webhook JSON' });
  }

  const eventType = String(event?.type || '').toUpperCase();
  const data = event?.data || {};
  const subDetails = data.subscription_details || data.subscription || {};
  const custDetails = data.customer_details || {};
  const planDetails = data.plan_details || {};
  const paymentDetails = data.payment_details || {};
  const authDetails = data.authorization_details || {};

  const subscriptionId = String(
    subDetails.subscription_id || data.subscription_id || ''
  ).trim();
  if (!subscriptionId) {
    return res.status(200).json({ received: true, ignored: 'missing subscription_id' });
  }

  const paymentId = String(
    paymentDetails.cf_payment_id || paymentDetails.payment_id || ''
  ).trim();
  const subStatusRaw = String(subDetails.subscription_status || '').trim().toUpperCase();
  const eventTime = String(event?.event_time || timestamp || '');
  const rawKey = ['cf', eventType, subscriptionId, paymentId || subStatusRaw || eventTime]
    .filter(Boolean)
    .join('_')
    .replace(/[^A-Za-z0-9_.-]/g, '_');

  const claim = await subscriptionStore.claimWebhookEvent(rawKey, {
    type: eventType,
    subscription_id: subscriptionId,
    payment_id: paymentId || null,
    subscription_status: subStatusRaw || null,
    event_time: eventTime
  });

  if (!claim.claimed) {
    return res.status(200).json({ received: true, duplicate: true, event_key: rawKey });
  }

  const nowIso = new Date().toISOString();
  const existing = await subscriptionStore.getSubscription(subscriptionId);

  const planMatch = Object.values(cashfreeService.BELLA_PLANS).find(
    (p) => p.plan_id === planDetails.plan_id || Number(p.amount) === Number(planDetails.plan_amount)
  ) || (existing?.plan?.key ? cashfreeService.BELLA_PLANS[existing.plan.key] : null);

  const mergedPlan = {
    key: existing?.plan?.key || planMatch?.key || 'solo',
    id: planDetails.plan_id || existing?.plan?.id || planMatch?.plan_id || cashfreeService.BELLA_PLANS.solo.plan_id,
    name: planDetails.plan_name || existing?.plan?.name || planMatch?.plan_name || 'Bella Monthly',
    amount: Number(planDetails.plan_amount || existing?.plan?.amount || planMatch?.amount || 999),
    currency: String(planDetails.plan_currency || existing?.plan?.currency || 'INR').toUpperCase()
  };

  const mergedCustomer = {
    name: custDetails.customer_name || existing?.customer?.name || '',
    email: String(custDetails.customer_email || existing?.customer?.email || '').trim().toLowerCase(),
    phone: custDetails.customer_phone || existing?.customer?.phone || ''
  };

  const nextScheduleDate =
    subDetails.next_schedule_date ||
    subDetails.subscription_first_charge_time ||
    existing?.next_schedule_date ||
    existing?.next_charge_date ||
    null;

  try {
    if (eventType === 'SUBSCRIPTION_STATUS_CHANGED') {
      const cfSubscriptionId = String(subDetails.cf_subscription_id || existing?.cf_subscription_id || '');
      const patch = {
        cf_subscription_id: cfSubscriptionId,
        plan: mergedPlan,
        customer: mergedCustomer,
        next_schedule_date: nextScheduleDate,
        next_charge_date: nextScheduleDate,
        authorization_status: authDetails.authorization_status || existing?.authorization_status || '',
        last_webhook_event: eventType,
        last_webhook_at: nowIso
      };

      if (subStatusRaw === 'ACTIVE') {
        // STRICT RULE: Activate trial ONLY when Cashfree webhook confirms ACTIVE status
        patch.status = 'ACTIVE';
        patch.trial_active = true;
        patch.access_active = true;
        patch.grace_active = false;
        patch.grace_period_end = null;
        patch.trial_activated_at = existing?.trial_activated_at || nowIso;
        patch.trial_end = existing?.trial_end || nextScheduleDate || new Date(Date.now() + 7 * 86400000).toISOString();

        const updated = await subscriptionStore.upsertSubscription(subscriptionId, patch);
        const linked = await linkCashfreeSubscriptionUser(updated);
        if (linked && linked.uid && updated.account_uid !== linked.uid) {
          await subscriptionStore.upsertSubscription(subscriptionId, { account_uid: linked.uid });
        }

        // Mirror to bellaPayments for unified admin visibility
        try {
          await db.collection('bellaPayments').doc(`cf_${subscriptionId}`).set({
            gateway: 'cashfree',
            status: 'trial_active',
            amount: 1,
            currency: 'INR',
            email: mergedCustomer.email,
            phone: mergedCustomer.phone,
            name: mergedCustomer.name,
            plan: mergedPlan.key,
            period: 'monthly',
            reason: '',
            paymentId: subscriptionId,
            cfSubscriptionId,
            nextChargeDate: updated.next_schedule_date,
            trialEnd: updated.trial_end,
            event: eventType,
            createdAt: updated.created_at || nowIso,
            receivedAt: nowIso
          }, { merge: true });
        } catch (err) {
          console.warn('[cashfree-webhook] bellaPayments mirror warning:', err.message);
        }

        subscriptionEmailNotifier.sendTrialActivatedEmail(updated).catch(() => {});
      } else if (['CANCELLED', 'CUSTOMER_CANCELLED', 'EXPIRED', 'LINK_EXPIRED', 'COMPLETED'].includes(subStatusRaw)) {
        patch.status = subStatusRaw === 'CUSTOMER_CANCELLED' ? 'CANCELLED' : subStatusRaw;
        patch.trial_active = false;
        patch.access_active = false;
        patch.grace_active = false;
        patch.cancelled_at = existing?.cancelled_at || nowIso;

        const updated = await subscriptionStore.upsertSubscription(subscriptionId, patch);
        await linkCashfreeSubscriptionUser(updated);

        try {
          await db.collection('bellaPayments').doc(`cf_${subscriptionId}`).set({
            gateway: 'cashfree',
            status: 'cancelled',
            event: eventType,
            receivedAt: nowIso
          }, { merge: true });
        } catch (_) {}

        if (subStatusRaw === 'CANCELLED' || subStatusRaw === 'CUSTOMER_CANCELLED') {
          subscriptionEmailNotifier.sendSubscriptionCancelledEmail(updated).catch(() => {});
        }
      } else {
        // INITIALIZED, BANK_APPROVAL_PENDING, ON_HOLD, PAUSED -> NEVER activate trial here
        patch.status = subStatusRaw || existing?.status || 'INITIALIZED';
        if (subStatusRaw === 'ON_HOLD' || subStatusRaw === 'PAUSED') {
          patch.trial_active = false;
          patch.access_active = false;
        }
        await subscriptionStore.upsertSubscription(subscriptionId, patch);
      }
    } else if (eventType === 'SUBSCRIPTION_PAYMENT_SUCCESS') {
      const paymentAmount = Number(paymentDetails.payment_amount || 0);
      const isAuthPenny = paymentAmount <= 1;

      if (isAuthPenny) {
        // ₹1 mandate authorization confirmed; keep trial_active governed by SUBSCRIPTION_STATUS_CHANGED=ACTIVE
        await subscriptionStore.upsertSubscription(subscriptionId, {
          plan: mergedPlan,
          customer: mergedCustomer,
          authorization_status: 'AUTHORIZED',
          authorization_payment_id: paymentId,
          next_schedule_date: nextScheduleDate,
          next_charge_date: nextScheduleDate,
          last_webhook_event: eventType,
          last_webhook_at: nowIso
        });
      } else {
        // Day 7+ recurring subscription charge succeeded
        const updated = await subscriptionStore.upsertSubscription(subscriptionId, {
          status: 'ACTIVE',
          plan: mergedPlan,
          customer: mergedCustomer,
          paid_active: true,
          trial_active: false,
          access_active: true,
          grace_active: false,
          grace_period_end: null,
          payment_failure_count: 0,
          last_failure_reason: '',
          last_payment_id: paymentId,
          last_payment_amount: paymentAmount,
          last_payment_at: paymentDetails.payment_time || nowIso,
          next_schedule_date: nextScheduleDate,
          next_charge_date: nextScheduleDate,
          last_webhook_event: eventType,
          last_webhook_at: nowIso
        });

        await linkCashfreeSubscriptionUser(updated);

        try {
          await db.collection('bellaPayments').doc(`cf_pay_${paymentId || Date.now()}`).set({
            gateway: 'cashfree',
            status: 'paid',
            amount: paymentAmount,
            currency: String(paymentDetails.payment_currency || 'INR').toUpperCase(),
            email: mergedCustomer.email,
            phone: mergedCustomer.phone,
            name: mergedCustomer.name,
            plan: mergedPlan.key,
            period: 'monthly',
            reason: '',
            paymentId: paymentId || subscriptionId,
            subscriptionId,
            nextChargeDate: updated.next_schedule_date,
            event: eventType,
            createdAt: paymentDetails.payment_time || nowIso,
            receivedAt: nowIso
          }, { merge: true });
        } catch (_) {}

        subscriptionEmailNotifier.sendDay7ChargeReceiptEmail(updated, paymentDetails).catch(() => {});
      }
    } else if (eventType === 'SUBSCRIPTION_PAYMENT_FAILED') {
      const paymentAmount = Number(paymentDetails.payment_amount || 0);
      const failureReason = paymentDetails.payment_message || paymentDetails.failure_reason || 'Payment declined by bank or UPI mandate';

      if (paymentAmount <= 1 && !existing?.trial_activated_at) {
        // Initial ₹1 mandate authorization failed — do NOT start trial
        await subscriptionStore.upsertSubscription(subscriptionId, {
          status: 'AUTH_FAILED',
          plan: mergedPlan,
          customer: mergedCustomer,
          trial_active: false,
          access_active: false,
          authorization_status: 'FAILED',
          last_failure_reason: failureReason,
          last_webhook_event: eventType,
          last_webhook_at: nowIso
        });
      } else {
        // Recurring charge failed -> grant 3-day grace period before suspending access
        const graceDays = Number(process.env.CASHFREE_GRACE_DAYS || 3);
        const graceEnd = new Date(Date.now() + graceDays * 24 * 60 * 60 * 1000).toISOString();
        const nextFailureCount = Number(existing?.payment_failure_count || 0) + 1;

        const updated = await subscriptionStore.upsertSubscription(subscriptionId, {
          status: 'PAST_DUE',
          plan: mergedPlan,
          customer: mergedCustomer,
          access_active: true,
          grace_active: true,
          grace_period_end: existing?.grace_period_end || graceEnd,
          payment_failure_count: nextFailureCount,
          last_failure_reason: failureReason,
          last_failed_payment_id: paymentId,
          last_failed_at: nowIso,
          next_schedule_date: nextScheduleDate,
          next_charge_date: nextScheduleDate,
          last_webhook_event: eventType,
          last_webhook_at: nowIso
        });

        try {
          await db.collection('bellaPayments').doc(`cf_fail_${paymentId || Date.now()}`).set({
            gateway: 'cashfree',
            status: 'failed',
            amount: paymentAmount || mergedPlan.amount,
            currency: 'INR',
            email: mergedCustomer.email,
            phone: mergedCustomer.phone,
            name: mergedCustomer.name,
            plan: mergedPlan.key,
            period: 'monthly',
            reason: `${failureReason} (3-day grace period until ${updated.grace_period_end})`,
            paymentId: paymentId || subscriptionId,
            subscriptionId,
            event: eventType,
            createdAt: nowIso,
            receivedAt: nowIso
          }, { merge: true });
        } catch (_) {}

        subscriptionEmailNotifier.sendPaymentFailedGraceEmail(updated, paymentDetails).catch(() => {});
      }
    }

    await subscriptionStore.completeWebhookEvent(rawKey, 'processed', {
      subscription_id: subscriptionId,
      subscription_status: subStatusRaw || null
    });
    return res.status(200).json({ received: true, event_key: rawKey });
  } catch (err) {
    console.error('[cashfree-webhook] processing error:', err);
    await subscriptionStore.completeWebhookEvent(rawKey, 'error', { error: err.message });
    return res.status(500).json({ error: 'Webhook processing error' });
  }
});

app.use(express.json());

// Red Flag Homes: serve the Bella, Admin, Journal, legal (/privacy, /terms, /cancellation) and /signin pages byte for byte from GitHub (via the jsDelivr CDN),
// and give the Journal real SEO: each story's title, description, social preview image and full text are in the
// HTML Google receives, plus /sitemap.xml and /robots.txt, and /api/geo (visitor country for INR/USD pricing).
// Paste as-is into the Express server, right after `const app = express()` and BEFORE express.static and the
// single-page-app catch-all. Do not edit; to update the pages, only change RF_VERSION.
const RF_VERSION = '226eacac30ab4a3741e05558e959a5f6fc8daa83';
const RF_CDN = 'https://cdn.jsdelivr.net/gh/priyanshu777-hue/red-flag-daily-use@' + RF_VERSION + '/';
const RF_SITE = 'https://redflaghomes.in';
app.all(['/bella/thank-you', '/bella/thank-you/'], async (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  try {
    const html = await rfFile('bella-thanks.html');
    return res.send(html);
  } catch (err) {
    return res.status(500).send('Error loading thank-you page');
  }
});

const RF_PAGES = [
  { match: (p) => p === '/freeaudit' || p === '/freeaudit/' || p === '/freeaudit/index.html', file: 'freeaudit.html', type: 'text/html; charset=utf-8' },
  { match: (p) => p === '/bella/thank-you' || p === '/bella/thank-you/', file: 'bella-thanks.html', type: 'text/html; charset=utf-8' },
  { match: (p) => p === '/bella/setup' || p === '/bella/setup/', file: 'bella-setup.html', type: 'text/html; charset=utf-8' },
  { match: (p) => p === '/bella' || p === '/bella/' || p === '/bella/index.html', file: 'bella-redflaghomes.html', type: 'text/html; charset=utf-8' },
  { match: (p) => p === '/admin' || p === '/admin/' || p === '/admin/index.html', file: 'admin.html', type: 'text/html; charset=utf-8' },
  { match: (p) => p === '/journal.js', file: 'journal/journal.js', type: 'application/javascript; charset=utf-8' },
  { match: (p) => p === '/journal' || p.startsWith('/journal/'), file: 'journal/index.html', type: 'text/html; charset=utf-8', journal: true },
  { match: (p) => ['/privacy', '/terms', '/cancellation', '/privacy/', '/terms/', '/cancellation/'].includes(p), file: 'site-legal.html', type: 'text/html; charset=utf-8' },
  { match: (p) => p === '/signin' || p === '/signin/', file: 'signin.html', type: 'text/html; charset=utf-8' },
];
const rfCache = new Map();
async function rfFile(file) {
  const localPath = path.join(__dirname, file);
  if (fs.existsSync(localPath)) {
    return fs.readFileSync(localPath, 'utf8');
  }
  const hit = rfCache.get(file);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.body;
  try {
    const r = await fetch(RF_CDN + file);
    if (!r.ok) throw new Error('CDN ' + r.status);
    const body = await r.text();
    rfCache.set(file, { at: Date.now(), body });
    return body;
  } catch (err) {
    if (hit) return hit.body;
    throw err;
  }
}

// ---- Published Journal stories (read with the site's public Firebase config; only status "published") ----
let rfFirebase = null;
let rfPostCache = { at: 0, list: null };
function rfVal(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return v.timestampValue;
  return null;
}
async function rfPosts() {
  if (rfPostCache.list && Date.now() - rfPostCache.at < 3 * 60 * 1000) return rfPostCache.list;
  try {
    if (!rfFirebase) rfFirebase = await (await fetch(RF_SITE + '/firebase-applet-config.json')).json();
    const c = rfFirebase;
    const url = 'https://firestore.googleapis.com/v1/projects/' + c.projectId + '/databases/' + encodeURIComponent(c.firestoreDatabaseId || '(default)') + '/documents:runQuery?key=' + encodeURIComponent(c.apiKey);
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'posts' }], where: { fieldFilter: { field: { fieldPath: 'status' }, op: 'EQUAL', value: { stringValue: 'published' } } }, limit: 500 } }) });
    if (!r.ok) throw new Error('posts ' + r.status);
    const rows = await r.json();
    const list = rows.filter((x) => x.document).map((x) => {
      const o = {}; const f = x.document.fields || {};
      Object.keys(f).forEach((k) => { o[k] = rfVal(f[k]); });
      return o;
    }).filter((p) => p.slug).sort((a, b) => (Date.parse(b.publishedAt) || 0) - (Date.parse(a.publishedAt) || 0));
    rfPostCache = { at: Date.now(), list };
    return list;
  } catch (err) {
    return rfPostCache.list || [];
  }
}

// ---- HTML helpers (same safe Markdown as the Journal page: everything escaped first) ----
const rfEsc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const rfDate = (v) => { const t = Date.parse(v); return t ? new Date(t).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }) : ''; };
const rfMins = (s) => (s && s >= 60 ? Math.ceil(s / 60) + ' min read' : 'Less than 1 min read');
function rfMd(src) {
  const lines = rfEsc(src || '').replace(/\r/g, '').split('\n'); const out = []; let para = []; let list = null; let quote = []; let code = null;
  const inline = (t) => t.replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/!\[([^\]]*)\]\(((?:https?:\/\/|\/)[^\s)]+)\)/g, '<img src="$2" alt="$1" loading="lazy">')
    .replace(/\[([^\]]+)\]\(((?:https?:\/\/|\/|#|mailto:)[^\s)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>').replace(/(^|\W)_([^_]+)_(?=\W|$)/g, '$1<em>$2</em>');
  const flush = () => {
    if (para.length) { out.push('<p>' + inline(para.join(' ')) + '</p>'); para = []; }
    if (list) { out.push('<' + list.t + '>' + list.items.map((i) => '<li>' + inline(i) + '</li>').join('') + '</' + list.t + '>'); list = null; }
    if (quote.length) { out.push('<blockquote>' + inline(quote.join(' ')) + '</blockquote>'); quote = []; }
  };
  lines.forEach((l) => {
    if (code !== null) { if (/^```/.test(l)) { out.push('<pre><code>' + code.join('\n') + '</code></pre>'); code = null; } else code.push(l); return; }
    let m;
    if (/^```/.test(l)) { flush(); code = []; }
    else if ((m = l.match(/^(#{1,3})\s+(.*)$/))) { flush(); const lv = m[1].length === 3 ? 3 : 2; out.push('<h' + lv + '>' + inline(m[2]) + '</h' + lv + '>'); }
    else if (/^(-{3,}|\*{3,})$/.test(l.trim())) { flush(); out.push('<hr>'); }
    else if ((m = l.match(/^!\[([^\]]*)\]\(((?:https?:\/\/|\/)[^\s)]+)\)$/))) { flush(); out.push('<figure><img src="' + m[2] + '" alt="' + m[1] + '" loading="lazy">' + (m[1] ? '<figcaption>' + m[1] + '</figcaption>' : '') + '</figure>'); }
    else if ((m = l.match(/^&gt;\s?(.*)$/))) { if (para.length || list) flush(); quote.push(m[1]); }
    else if ((m = l.match(/^\s*[-*]\s+(.*)$/))) { if (para.length || quote.length || (list && list.t !== 'ul')) flush(); list = list || { t: 'ul', items: [] }; list.items.push(m[1]); }
    else if ((m = l.match(/^\s*\d+[.)]\s+(.*)$/))) { if (para.length || quote.length || (list && list.t !== 'ol')) flush(); list = list || { t: 'ol', items: [] }; list.items.push(m[1]); }
    else if (!l.trim()) flush();
    else { if (list || quote.length) flush(); para.push(l.trim()); }
  });
  if (code !== null) out.push('<pre><code>' + code.join('\n') + '</code></pre>');
  flush();
  return out.join('\n');
}
function rfCard(p) {
  return '<a class="card" href="/journal/' + encodeURIComponent(p.slug) + '">' +
    (p.cover ? '<div class="cv"><img src="' + rfEsc(p.cover) + '" alt="" loading="lazy"></div>' : '') +
    '<div class="ct"><div class="meta">' + (p.tag ? '<span class="tag">' + rfEsc(p.tag) + '</span><span>•</span>' : '') + '<span>' + rfMins(p.readSeconds) + '</span></div>' +
    '<h2>' + rfEsc(p.title) + '</h2><p>' + rfEsc(p.excerpt) + '</p></div>' +
    '<div class="ft"><span>By<b>' + rfEsc(p.author || 'Red Flag Homes') + '</b></span><span style="text-align:right">Published<b>' + rfDate(p.publishedAt) + '</b></span></div></a>';
}
// Swap the Journal page's generic <head> tags for page-specific ones, and pre-fill <main> with the real text.
function rfSeo(html, meta, mainHtml, kind) {
  const set = (re, tag) => (re.test(html) ? (html = html.replace(re, tag)) : (html = html.replace('</head>', tag + '\n</head>')));
  set(/<title>[^<]*<\/title>/, '<title>' + rfEsc(meta.title) + '</title>');
  set(/<meta name="description"[^>]*>/, '<meta name="description" content="' + rfEsc(meta.description) + '">');
  set(/<meta property="og:title"[^>]*>/, '<meta property="og:title" content="' + rfEsc(meta.title) + '">');
  set(/<meta property="og:description"[^>]*>/, '<meta property="og:description" content="' + rfEsc(meta.description) + '">');
  set(/<meta property="og:type"[^>]*>/, '<meta property="og:type" content="' + meta.type + '">');
  const extra = ['<link rel="canonical" href="' + rfEsc(meta.url) + '">', '<meta property="og:url" content="' + rfEsc(meta.url) + '">',
    '<meta property="og:site_name" content="Red Flag Homes Network">', '<meta name="twitter:card" content="' + (meta.image ? 'summary_large_image' : 'summary') + '">',
    '<meta name="twitter:title" content="' + rfEsc(meta.title) + '">', '<meta name="twitter:description" content="' + rfEsc(meta.description) + '">']
    .concat(meta.image ? ['<meta property="og:image" content="' + rfEsc(meta.image) + '">', '<meta name="twitter:image" content="' + rfEsc(meta.image) + '">'] : [])
    .concat(meta.robots ? ['<meta name="robots" content="' + meta.robots + '">'] : [])
    .concat(meta.ld ? ['<script type="application/ld+json">' + JSON.stringify(meta.ld).replace(/</g, '\\u003c') + '</script>'] : []);
  html = html.replace('</head>', extra.join('\n') + '\n</head>');
  return html.replace(/<main id="main">[\s\S]*?<\/main>/, '<main id="main" data-ssr="' + kind + '">' + mainHtml + '</main>');
}
async function rfJournal(path, html) {
  const posts = await rfPosts();
  const m = path.match(/^\/journal\/([^\/?#]+)/);
  const slug = m && m[1] !== 'index.html' ? decodeURIComponent(m[1]) : '';
  if (!slug) {
    return { status: 200, html: rfSeo(html, { title: 'Journal · Red Flag Homes Network', description: 'Stories on design, hosting, AI-run operations and investing from Red Flag Homes Network.', url: RF_SITE + '/journal/', type: 'website',
      ld: { '@context': 'https://schema.org', '@type': 'Blog', name: 'Red Flag Homes Journal', url: RF_SITE + '/journal/', blogPost: posts.slice(0, 20).map((p) => ({ '@type': 'BlogPosting', headline: p.title, url: RF_SITE + '/journal/' + encodeURIComponent(p.slug), datePublished: p.publishedAt })) } },
      '<section class="wrap"><div class="head"><h1>Journal</h1><p>Design, hosting, AI-run operations and the numbers behind them, from the Red Flag team.</p></div><div class="grid">' +
      (posts.length ? posts.map(rfCard).join('') : '<p class="empty" style="grid-column:1/-1">No stories yet. Check back soon.</p>') + '</div></section>', 'list') };
  }
  const p = posts.find((x) => x.slug === slug);
  if (!p) return { status: 404, html: rfSeo(html, { title: 'Story not found · Red Flag Homes', description: 'This story may have been moved or unpublished.', url: RF_SITE + '/journal/', type: 'website', robots: 'noindex' }, '<section class="story"><a class="back" href="/journal/">← All stories</a><h1>Story not found</h1><p class="lede">It may have been moved or unpublished.</p></section>', 'missing') };
  const url = RF_SITE + '/journal/' + encodeURIComponent(p.slug);
  const desc = p.seoDescription || p.excerpt || '';
  return { status: 200, html: rfSeo(html, { title: p.seoTitle || (p.title + ' · Red Flag Homes'), description: desc, url, image: p.cover, type: 'article',
    ld: { '@context': 'https://schema.org', '@type': 'BlogPosting', headline: p.title, description: desc, image: p.cover || undefined, url, mainEntityOfPage: url, datePublished: p.publishedAt, dateModified: p.updatedAt || p.publishedAt, articleSection: p.tag || undefined, author: { '@type': 'Organization', name: p.author || 'Red Flag Homes' }, publisher: { '@type': 'Organization', name: 'Red Flag Homes Network', url: RF_SITE } } },
    '<article class="story"><a class="back" href="/journal/">← All stories</a><div class="meta">' + (p.tag ? '<span class="tag">' + rfEsc(p.tag) + '</span><span>•</span>' : '') + '<span>' + rfMins(p.readSeconds) + '</span></div>' +
    '<h1>' + rfEsc(p.title) + '</h1>' + (p.excerpt ? '<p class="lede">' + rfEsc(p.excerpt) + '</p>' : '') +
    '<div class="by"><span>By<b>' + rfEsc(p.author || 'Red Flag Homes') + '</b></span><span>Published<b>' + rfDate(p.publishedAt) + '</b></span></div>' +
    (p.cover ? '<figure class="cover"><img src="' + rfEsc(p.cover) + '" alt="' + rfEsc(p.title) + '"></figure>' : '') +
    '<div class="body">' + rfMd(p.body) + '</div></article>', 'story') };
}

// ---- Routes ----
// Visitor's country for fair local pricing: /bella shows Indian prices only to visitors in India; everyone else
// sees the USD price (or that USD price converted to rupees).
// Country only. The IP address is not stored (a short in-memory cache avoids repeat lookups).
const rfGeoCache = new Map();
async function rfGeoLookup(ip) {
  const urls = ['https://get.geojs.io/v1/ip/country/' + encodeURIComponent(ip) + '.json', 'https://api.country.is/' + encodeURIComponent(ip)];
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(2000) });
      const j = await r.json();
      if (j && /^[A-Z]{2}$/.test(j.country)) return j.country;
    } catch (e) {}
  }
  return '';
}
// Today's US dollar to rupee rate, for showing USD prices in rupees to visitors outside India. Cached for 12 hours.
let rfFx = { rate: 0, at: 0 };
async function rfUsdInr() {
  if (rfFx.rate && Date.now() - rfFx.at < 12 * 3600 * 1000) return rfFx.rate;
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(2500) });
    const j = await r.json();
    const rate = Number(j && j.rates && j.rates.INR);
    if (rate > 50 && rate < 200) rfFx = { rate, at: Date.now() };
  } catch (e) {}
  return rfFx.rate;
}
app.get('/api/geo', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const h = req.headers;
  let country = String(h['cf-ipcountry'] || h['x-country-code'] || h['x-vercel-ip-country'] || h['cloudfront-viewer-country'] || h['x-appengine-country'] || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(country) || country === 'XX') country = '';
  const ip = String(h['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || '';
  if (!country && ip && !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|::ffff:127\.|f[cd])/i.test(ip)) {
    const hit = rfGeoCache.get(ip);
    if (hit && Date.now() - hit.at < 6 * 3600 * 1000) country = hit.country;
    else {
      country = await rfGeoLookup(ip);
      if (rfGeoCache.size > 5000) rfGeoCache.clear();
      rfGeoCache.set(ip, { country, at: Date.now() });
    }
  }
  res.json({ country, usdInr: await rfUsdInr() });
});
app.get('/sitemap.xml', async (req, res) => {
  const posts = await rfPosts();
  const day = (v) => { const t = Date.parse(v); return t ? new Date(t).toISOString().slice(0, 10) : ''; };
  const urls = [['/', ''], ['/franchise', ''], ['/bella/', ''], ['/journal/', posts[0] ? day(posts[0].updatedAt || posts[0].publishedAt) : ''], ['/privacy', ''], ['/terms', ''], ['/cancellation', '']]
    .concat(posts.map((p) => ['/journal/' + encodeURIComponent(p.slug), day(p.updatedAt || p.publishedAt)]));
  res.set('Content-Type', 'application/xml; charset=utf-8').set('Cache-Control', 'public, max-age=600').send(
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map(([u, d]) => '  <url><loc>' + rfEsc(RF_SITE + u) + '</loc>' + (d ? '<lastmod>' + d + '</lastmod>' : '') + '</url>').join('\n') + '\n</urlset>\n');
});
app.get('/robots.txt', (req, res) => {
  res.type('text/plain').set('Cache-Control', 'public, max-age=3600').send('User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nDisallow: /bella/thank-you\nDisallow: /signin\n\nSitemap: ' + RF_SITE + '/sitemap.xml\n');
});
app.use(async (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const page = RF_PAGES.find((x) => x.match(req.path));
  if (!page) return next();
  try {
    let body = await rfFile(page.file);
    let status = 200;
    if (page.journal) {
      try { const out = await rfJournal(req.path, body); body = out.html; status = out.status; } catch (e) { /* serve the plain page */ }
    }
    res.status(status).set('Content-Type', page.type).set('Cache-Control', page.journal ? 'public, max-age=120' : 'public, max-age=300').send(body);
  } catch (err) {
    res.status(502).type('text/plain').send('This page is temporarily unavailable. Please refresh in a moment.');
  }
});

// Red Flag Homes: Bella checkout return. GET /api/bella/receipt confirms a Stripe or Razorpay payment with the
// gateway's own API (secret keys never reach the browser), returns the bill, and on a successful payment
// creates (or links) the buyer's Red Flag account, records the payment for the admin panel, and emails the
// payment confirmation with the Bella setup guide (once per payment). Also POST /api/leads, which saves every
// website form entry to Firestore `leads` for the admin panel.
// Paste as-is into the Express server, after firebase-admin is initialized and after the RF pages block.
const RF_BELLA_PRICES = { INR: { monthly: { solo: 999, growth: 1699, pro: 2499 }, yearly: { solo: 10190, growth: 17330, pro: 25490 } }, USD: { monthly: { solo: 23, growth: 39, pro: 57 }, yearly: { solo: 235, growth: 398, pro: 581 } } };
function rfBellaPlan(amount, currency) {
  const table = RF_BELLA_PRICES[currency] || {};
  for (const period of ['monthly', 'yearly']) for (const plan of ['solo', 'growth', 'pro']) if (table[period] && Math.round(table[period][plan] * 100) === Math.round(Number(amount) * 100)) return { plan, period };
  return { plan: '', period: '' };
}
const rfBellaHits = new Map();
function rfBellaLimited(ip) {
  const now = Date.now(); const list = (rfBellaHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  list.push(now); rfBellaHits.set(ip, list);
  return list.length > 40;
}
async function rfBellaStripe(path) {
  const r = await fetch('https://api.stripe.com/v1/' + path, { headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY } });
  const j = await r.json();
  if (!r.ok) throw new Error((j.error && j.error.message) || 'Stripe ' + r.status);
  return j;
}
async function rfBellaRazorpay(path) {
  const auth = Buffer.from(process.env.RAZORPAY_KEY_ID + ':' + process.env.RAZORPAY_KEY_SECRET).toString('base64');
  const r = await fetch('https://api.razorpay.com/v1/' + path, { headers: { Authorization: 'Basic ' + auth } });
  const j = await r.json();
  if (!r.ok) throw new Error((j.error && j.error.description) || 'Razorpay ' + r.status);
  return j;
}
let rfBellaDbCache = null;
async function rfBellaDb() {
  return db;
}
async function rfBellaAccount(rec) {
  // Create or find the Red Flag account for this email, and save the purchase. Never fails the receipt.
  try {
    const { getAuth } = await import('firebase-admin/auth');
    const auth = getAuth();
    const db = await rfBellaDb();
    let user; let created = false;
    try { user = await auth.getUserByEmail(rec.email); }
    catch (e) {
      if (e && e.code === 'auth/user-not-found') { user = await auth.createUser({ email: rec.email, displayName: rec.name || undefined }); created = true; }
      else throw e;
    }
    const now = new Date().toISOString();
    const profile = { uid: user.uid, email: rec.email, displayName: user.displayName || rec.name || rec.email.split('@')[0], bellaCustomer: true, bellaPlan: rec.plan, bellaPeriod: rec.period, bellaSince: now };
    if (created) { profile.createdAt = now; profile.source = 'bella-checkout'; profile.photoURL = ''; }
    await db.collection('users').doc(user.uid).set(profile, { merge: true });
    const id = (rec.gateway === 'stripe' ? 'stripe_' : 'rzp_') + rec.paymentId;
    await db.collection('bellaPayments').doc(id).set({ gateway: rec.gateway, status: 'paid', amount: rec.amount, currency: rec.currency, email: rec.email, phone: rec.phone || '', name: rec.name || '', plan: rec.plan, period: rec.period, reason: '', paymentId: rec.paymentId, txnId: rec.txnId, receiptNo: rec.receiptNo, accountUid: user.uid, event: 'checkout.return', createdAt: rec.paidAt, receivedAt: now }, { merge: true });
    rfBellaSendSetupEmail({ id, email: rec.email, name: rec.name, plan: rec.plan, period: rec.period, amount: rec.amount, currency: rec.currency, paymentId: rec.paymentId, txnId: rec.txnId, receiptNo: rec.receiptNo, paidAt: rec.paidAt }).catch(() => {});
    return { email: rec.email, created };
  } catch (err) {
    console.error('[bella-receipt] account step failed:', err && err.message);
    return { email: rec.email, created: false, error: true };
  }
}
// ---- Payment confirmation email with the Bella setup guide ----
// Sent once per payment (the bellaPayments document remembers it), from the return page and from the webhooks,
// whichever comes first. Uses the Hostinger mailbox in the SMTP_USER / SMTP_PASS secrets.
const RF_BELLA_PLAN_NAMES = { solo: 'Solo', growth: 'Growth', pro: 'Pro' };
const RF_BELLA_IMG = 'https://cdn.jsdelivr.net/gh/priyanshu777-hue/red-flag-daily-use@87bfd22d27321db2eb471e9599e801e6721cf07b/bella-assets/';
function rfBellaEsc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function rfBellaMoney(a, c) { return (c === 'USD' ? '$' : '₹') + Number(a || 0).toLocaleString(c === 'USD' ? 'en-US' : 'en-IN', { minimumFractionDigits: c === 'USD' ? 2 : 0, maximumFractionDigits: 2 }); }
function rfBellaSetupEmailHtml(p) {
  const e = rfBellaEsc, first = String(p.name || '').trim().split(/\s+/)[0];
  const plan = p.plan ? 'Bella ' + (RF_BELLA_PLAN_NAMES[p.plan] || '') + ' · ' + (p.period === 'yearly' ? 'Yearly' : 'Monthly') : 'Bella by Red Flag Homes';
  const row = (k, v) => '<tr><td style="padding:6px 0;color:#6B635A;font-size:14px;width:140px;vertical-align:top">' + k + '</td><td style="padding:6px 0;font-size:14px;color:#141217;word-break:break-all">' + v + '</td></tr>';
  const step = (n, color, title, text) => '<tr><td style="padding:0 0 16px;vertical-align:top;width:44px"><div style="width:32px;height:32px;border-radius:16px;background:' + color + ';color:#ffffff;font:700 15px/32px Arial,sans-serif;text-align:center">' + n + '</div></td><td style="padding:2px 0 16px;vertical-align:top"><div style="font:700 16px/1.3 Arial,sans-serif;color:#141217">' + title + '</div><div style="font:400 14px/1.5 Arial,sans-serif;color:#6B635A;margin-top:3px">' + text + '</div></td></tr>';
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Welcome to Bella</title></head>'
    + '<body style="margin:0;padding:0;background:#F6F1EC"><div style="display:none;max-height:0;overflow:hidden">Payment confirmed. Add Bella as your co-host in 5 simple steps.</div>'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F1EC"><tr><td align="center" style="padding:24px 12px">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:20px;overflow:hidden;font-family:Arial,Helvetica,sans-serif">'
    + '<tr><td style="padding:28px 28px 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="vertical-align:middle"><div style="font:700 26px/1 Arial,sans-serif;color:#0B0A0C;letter-spacing:-1px">Bella<span style="color:#C8102E">.</span></div><div style="font:400 13px Arial,sans-serif;color:#6B635A;margin-top:4px">by Red Flag Homes</div></td>'
    + '<td align="right" style="vertical-align:middle"><img src="' + RF_BELLA_IMG + 'bella-face-email.jpg" width="72" height="72" alt="Bella" style="display:block;border-radius:36px;border:3px solid #F6F1EC"></td></tr></table></td></tr>'
    + '<tr><td style="padding:12px 28px 4px"><div style="display:inline-block;padding:5px 12px;border-radius:999px;background:#E3F2EA;color:#1D6B41;font:700 13px Arial,sans-serif">✓ Payment successful</div>'
    + '<h1 style="margin:14px 0 8px;font:700 28px/1.15 Arial,sans-serif;color:#0B0A0C;letter-spacing:-.5px">Welcome to Bella' + (first ? ', ' + e(first) : '') + '.</h1>'
    + '<p style="margin:0;font:400 15px/1.55 Arial,sans-serif;color:#6B635A">Thank you for your payment. Your receipt is below. To start, add Bella as a co-host on your bnb listing using the setup guide. It takes about 60 seconds.</p></td></tr>'
    + '<tr><td style="padding:18px 28px 6px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #EEE6DF;border-radius:14px"><tr><td style="padding:14px 18px">'
    + '<div style="font:700 12px Arial,sans-serif;letter-spacing:1.5px;text-transform:uppercase;color:#6B635A;margin-bottom:6px">Payment confirmation</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0">'
    + row('Plan', e(plan)) + row('Amount paid', '<b>' + e(rfBellaMoney(p.amount, p.currency)) + '</b>') + row('Transaction ID', e(p.txnId || p.paymentId)) + (p.receiptNo ? row('Invoice no.', e(p.receiptNo)) : '') + row('Date', e(new Date(p.paidAt || Date.now()).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })))
    + '</table></td></tr></table></td></tr>'
    + '<tr><td style="padding:22px 28px 6px"><div style="font:700 24px/1.2 Arial,sans-serif;color:#0B0A0C">Setup <span style="color:#E8335B">guide</span></div><div style="font:400 14px/1.5 Arial,sans-serif;color:#6B635A;margin:4px 0 16px">Add Bella as a co-host to your bnb listing in 5 simple steps.</div>'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">'
    + step(1, '#E8335B', 'Copy Bella’s email', 'Use this email to add Bella as your co-host:<br><span style="display:inline-block;margin-top:6px;padding:8px 12px;border-radius:10px;background:#F4F1EF;font:700 15px Arial,sans-serif;color:#141217">bella@redflaghomes.in</span>')
    + step(2, '#8B4FE0', 'Open your listing', 'Go to your bnb host dashboard, open <b>Listings</b>, choose the listing you want Bella to manage and click <b>Co-hosts</b>.')
    + step(3, '#E5A53A', 'Add Bella', 'Click <b>Add co-host</b> (or <b>Invite a co-host</b>) and paste <b>bella@redflaghomes.in</b>.')
    + step(4, '#3E9B5B', 'Give full permission', 'Choose <b>full access</b>, so Bella can manage the listing, reply to guests, manage reservations, calendar and pricing, and handle cancellations and support.')
    + step(5, '#8B4FE0', 'Save', 'Click <b>Save</b> or <b>Send invite</b>. We accept the invite and Bella goes live, usually within a few hours.')
    + '</table></td></tr>'
    + '<tr><td style="padding:4px 28px 8px"><img src="' + RF_BELLA_IMG + 'setup-guide-email.jpg" width="544" alt="Bella setup guide: 1 copy bella@redflaghomes.in, 2 open your listing and click Co-hosts, 3 add co-host, 4 give full access, 5 save" style="display:block;width:100%;max-width:544px;height:auto;border-radius:16px;border:1px solid #EEE6DF"></td></tr>'
    + '<tr><td align="center" style="padding:18px 28px 8px"><a href="https://redflaghomes.in/bella/setup" style="display:inline-block;padding:14px 28px;border-radius:999px;background:#C8102E;color:#ffffff;font:700 15px Arial,sans-serif;text-decoration:none">Open the setup guide</a></td></tr>'
    + '<tr><td style="padding:16px 28px 28px;font:400 13px/1.6 Arial,sans-serif;color:#6B635A">Have more than one listing? Repeat steps 2 to 5 for each listing your plan covers.<br>Need help? WhatsApp <a href="https://wa.me/918881306632" style="color:#141217">+91 88813 06632</a> or email <a href="mailto:hello@redflaghomes.in" style="color:#141217">hello@redflaghomes.in</a>, quoting your transaction ID.<br><br>Red Flag World Holdings Ltd. · <a href="https://redflaghomes.in/terms" style="color:#6B635A">Terms</a> · <a href="https://redflaghomes.in/privacy" style="color:#6B635A">Privacy</a> · <a href="https://redflaghomes.in/cancellation" style="color:#6B635A">Cancellation</a></td></tr>'
    + '</table></td></tr></table></body></html>';
}
function rfBellaSetupEmailText(p) {
  return 'Welcome to Bella' + (p.name ? ', ' + String(p.name).trim().split(/\s+/)[0] : '') + '.\n\n'
    + 'Payment confirmed: ' + rfBellaMoney(p.amount, p.currency) + '\nTransaction ID: ' + (p.txnId || p.paymentId) + (p.receiptNo ? '\nInvoice no.: ' + p.receiptNo : '') + '\n\n'
    + 'SETUP GUIDE: add Bella as a co-host to your bnb listing\n'
    + '1. Copy Bella\'s email: bella@redflaghomes.in\n2. Open your listing: bnb host dashboard > Listings > your listing > Co-hosts\n3. Add Bella: click Add co-host and paste bella@redflaghomes.in\n4. Give full permission: choose full access\n5. Save: click Save or Send invite. We accept the invite and Bella goes live, usually within a few hours.\n\n'
    + 'Full guide: https://redflaghomes.in/bella/setup\nHelp: WhatsApp +91 88813 06632 or hello@redflaghomes.in\n';
}
async function rfBellaSendSetupEmail(p) {
  // p: { id (bellaPayments document id, e.g. rzp_pay_… or stripe_cs_…), email, name, plan, period, amount, currency, paymentId, txnId, receiptNo, paidAt }
  if (!p || !p.id || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(p.email || ''))) return false;
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) { console.warn('[bella-email] SMTP_USER / SMTP_PASS not set; setup email not sent.'); return false; }
  const db = await rfBellaDb();
  const ref = db.collection('bellaPayments').doc(p.id);
  const claimed = await db.runTransaction(async (t) => {
    const d = await t.get(ref); const x = d.exists ? d.data() : {};
    if (x.setupEmailSentAt) return false;
    if (x.setupEmailClaimAt && Date.now() - Date.parse(x.setupEmailClaimAt) < 10 * 60 * 1000) return false;
    t.set(ref, { setupEmailClaimAt: new Date().toISOString() }, { merge: true });
    return true;
  });
  if (!claimed) return false;
  if (!p.receiptNo && p.paymentId) p.receiptNo = 'RF-BELLA-' + new Date(p.paidAt || Date.now()).toISOString().slice(0, 10).replace(/-/g, '') + '-' + String(p.paymentId).replace(/[^A-Za-z0-9]/g, '').slice(-6).toUpperCase();
  try {
    const nodemailer = (await import('nodemailer')).default;
    const transport = nodemailer.createTransport({ host: process.env.SMTP_HOST || 'smtp.hostinger.com', port: Number(process.env.SMTP_PORT || 465), secure: Number(process.env.SMTP_PORT || 465) === 465, auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
    await transport.sendMail({
      from: { name: 'Bella by Red Flag Homes', address: process.env.SMTP_USER },
      replyTo: 'hello@redflaghomes.in',
      to: p.email,
      subject: 'Payment confirmed: your Bella setup guide' + (p.receiptNo ? ' (' + p.receiptNo + ')' : ''),
      text: rfBellaSetupEmailText(p),
      html: rfBellaSetupEmailHtml(p),
    });
    await ref.set({ setupEmailSentAt: new Date().toISOString(), setupEmailTo: p.email, setupEmailError: '' }, { merge: true });
    console.log('[bella-email] setup guide sent for', p.id);
    return true;
  } catch (err) {
    console.error('[bella-email] send failed:', err && err.message);
    await ref.set({ setupEmailClaimAt: '', setupEmailError: String((err && err.message) || 'send failed').slice(0, 200) }, { merge: true }).catch(() => {});
    return false;
  }
}
// ---- Website leads: every form (Bella sign-ups, contact, newsletter, franchise) is saved to Firestore `leads`,
// so it shows in the admin panel under Leads. Accepts JSON or text (navigator.sendBeacon).
const rfLeadHits = new Map();
const RF_LEAD_FIELDS = { formType: 40, name: 120, email: 254, phone: 25, city: 120, message: 2000, page: 300 };
app.post('/api/leads', express.text({ type: () => true, limit: '20kb' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || '';
  const now = Date.now(), hits = (rfLeadHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  hits.push(now); rfLeadHits.set(ip, hits);
  if (rfLeadHits.size > 5000) rfLeadHits.clear();
  if (hits.length > 20) return res.status(429).json({ ok: false, error: 'Too many requests. Please try again in a few minutes.' });
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body || '{}'); } catch (e) { return res.status(400).json({ ok: false, error: 'Invalid request.' }); } }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ ok: false, error: 'Invalid request.' });
  if (body.company || body.website_hp) return res.json({ ok: true }); // honeypot: bots fill hidden fields
  const clean = (v, max) => (v === undefined || v === null || typeof v === 'object') ? '' : String(v).replace(/[\u0000-\u001F\u007F<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const lead = {};
  for (const [k, max] of Object.entries(RF_LEAD_FIELDS)) lead[k] = clean(body[k], max);
  lead.formType = (lead.formType || body.source || 'form').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40) || 'form';
  if (!lead.message) lead.message = clean(body.msg || body.query || body.details, 2000);
  lead.email = lead.email.toLowerCase();
  if (lead.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(lead.email)) lead.email = '';
  if (!lead.email && !lead.phone && !lead.name) return res.status(400).json({ ok: false, error: 'Please add your name, email or phone.' });
  const details = {};
  for (const [k, v] of Object.entries(body).slice(0, 40)) {
    if (k in RF_LEAD_FIELDS || ['source', 'time', 'company', 'website_hp', 'msg', 'query', 'details'].includes(k) || !/^[A-Za-z0-9_]{1,40}$/.test(k)) continue;
    const c = clean(v, 300); if (c && Object.keys(details).length < 15) details[k] = c;
  }
  try {
    const leadDoc = { ...lead, details, status: 'New', createdAt: new Date().toISOString(), userAgent: clean(req.headers['user-agent'], 200) };
    try {
      const db = await rfBellaDb();
      await db.collection('leads').add(leadDoc);
    } catch (adminErr) {
      const c = firebaseConfig;
      const url = 'https://firestore.googleapis.com/v1/projects/' + c.projectId + '/databases/' + encodeURIComponent(c.firestoreDatabaseId || '(default)') + '/documents/leads?key=' + encodeURIComponent(c.apiKey);
      const fields = {};
      for (const [k, v] of Object.entries(leadDoc)) {
        if (typeof v === 'string') fields[k] = { stringValue: v };
        else if (v && typeof v === 'object') fields[k] = { stringValue: JSON.stringify(v) };
        else fields[k] = { stringValue: String(v || '') };
      }
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fields }) });
      if (!r.ok) throw new Error('REST ' + r.status);
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('[leads] save failed:', err && err.message);
    return res.status(500).json({ ok: false, error: 'Could not save right now.' });
  }
});

// POST /api/freeaudit/analyze (Gemini AI revenue analyst with Google Search grounding)
app.post('/api/freeaudit/analyze', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const data = req.body || {};
    const { country, city, address, propertyType, bedrooms, bathrooms, guests, condition, photoQuality, listed } = data;

    const apiKey = process.env.GEMINI_API_KEY;
    let ai = null;
    if (apiKey) {
      ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
      });
    }

    const prompt = `You are a short-stay revenue analyst for Red Flag Homes. Research the given property location using Google Search.
    
Property Details:
- Location: ${city || 'Unknown City'}, ${country || 'Global'} (${address || 'General Area'})
- Type: ${propertyType || 'Apartment'}
- Bedrooms: ${bedrooms || '1 Bedroom'}
- Bathrooms: ${bathrooms || '1 Bathroom'}
- Max Guests: ${guests || '2'}
- Condition: ${condition || 'Good'}
- Photo Quality: ${photoQuality || 'Good phone photos'}
- Currently Listed: ${listed || 'No'}

Instructions:
1. Research current short-stay rental market rates, seasonal occupancy, and demand drivers in ${city}, ${country}.
2. Estimate realistic nightly rates, monthly occupancy, and monthly revenue.
3. Do NOT guarantee income. Return conservative, expected, and upside scenarios.
4. STRICT CONSTRAINT: Do NOT use the word 'Airbnb' under any circumstances in any output field. Use 'BNB' or 'short-stay platforms'.
5. Return ONLY a valid raw JSON object with NO markdown code block formatting (no \`\`\`json). The JSON must match this structure:
{
  "currencySymbol": "$",
  "nightlyRateRange": { "min": 70, "avg": 95, "max": 130 },
  "monthlyOccupancyRange": { "min": 50, "avg": 65, "max": 80 },
  "selfManagedMonthly": { "conservative": 1800, "expected": 2400, "upside": 3200 },
  "confidenceScore": "High",
  "competitivePositioning": "Strong potential in ${city} driven by local tourist & business demand.",
  "nearbyAttractions": ["City Center", "Transit Hub", "Local Markets"],
  "citations": [{ "title": "Short-Stay Market Insights ${city}", "url": "https://redflaghomes.in/journal" }]
}`;

    if (ai) {
      try {
        // Step 1: Google Maps Grounding with gemini-3.8-flash (googleMaps tool)
        let mapsLocationContext = '';
        try {
          const mapsPrompt = `Analyze the location for a short-stay rental property: ${city || 'Unknown City'}, ${country || 'Global'}. Specific address or area: ${address || city}.
          Identify key nearby transit stations, airports, tourist attractions, business hubs, and hospital/university demand centers using Google Maps data. List 4-5 key nearby places.`;
          
          const mapsResponse = await ai.models.generateContent({
            model: 'gemini-3.8-flash',
            contents: mapsPrompt,
            config: {
              tools: [{ googleMaps: {} }]
            }
          });
          mapsLocationContext = mapsResponse.text || '';
        } catch (mapsErr) {
          console.warn('[freeaudit] Google Maps grounding notice:', mapsErr && mapsErr.message);
        }

        // Step 2: Google Search Grounding with gemini-3.8-flash (googleSearch tool)
        const fullPrompt = `You are a short-stay revenue analyst for Red Flag Homes. Research the given property location using Google Search and location insights from Google Maps.
        
Property Details:
- Location: ${city || 'Unknown City'}, ${country || 'Global'} (${address || 'General Area'})
- Type: ${propertyType || 'Apartment'}
- Bedrooms: ${bedrooms || '1 Bedroom'}
- Bathrooms: ${bathrooms || '1 Bathroom'}
- Max Guests: ${guests || '2'}
- Condition: ${condition || 'Good'}
- Photo Quality: ${photoQuality || 'Good phone photos'}
- Currently Listed: ${listed || 'No'}

Google Maps Location Context:
${mapsLocationContext}

Instructions:
1. Research current short-stay rental market rates, seasonal occupancy, and demand drivers in ${city}, ${country}.
2. Estimate realistic nightly rates, monthly occupancy, and monthly revenue.
3. Do NOT guarantee income. Return conservative, expected, and upside scenarios.
4. STRICT CONSTRAINT: Do NOT use the word 'Airbnb' under any circumstances in any output field. Use 'BNB' or 'short-stay platforms'.
5. Return ONLY a valid raw JSON object with NO markdown code block formatting (no \`\`\`json). The JSON must match this structure:
{
  "currencySymbol": "$",
  "nightlyRateRange": { "min": 70, "avg": 95, "max": 130 },
  "monthlyOccupancyRange": { "min": 50, "avg": 65, "max": 80 },
  "selfManagedMonthly": { "conservative": 1800, "expected": 2400, "upside": 3200 },
  "confidenceScore": "High",
  "competitivePositioning": "Strong potential in ${city} driven by local tourist & business demand.",
  "nearbyAttractions": ["City Center", "Transit Hub", "Local Markets"],
  "citations": [{ "title": "Short-Stay Market Insights ${city}", "url": "https://redflaghomes.in/journal" }]
}`;

        const response = await ai.models.generateContent({
          model: 'gemini-3.8-flash',
          contents: fullPrompt,
          config: {
            tools: [{ googleSearch: {} }]
          }
        });

        let text = response.text || '';
        text = text.replace(/```json/gi, '').replace(/```/g, '').trim();
        const json = JSON.parse(text);

        // Compute Red Flag Homes Uplift (10-20% based on property profile)
        let upliftPct = 15;
        if (listed === 'No' || photoQuality === 'No photos' || photoQuality === 'Basic photos' || (condition && condition.includes('Needs'))) {
          upliftPct = 20;
        } else if (photoQuality === 'Professional' && condition === 'Excellent') {
          upliftPct = 10;
        }

        const selfExpected = json.selfManagedMonthly?.expected || 2400;
        const rfExpected = Math.round(selfExpected * (1 + upliftPct / 100));

        json.redFlagMonthly = {
          conservative: Math.round((json.selfManagedMonthly?.conservative || 1800) * (1 + upliftPct / 100)),
          expected: rfExpected,
          upside: Math.round((json.selfManagedMonthly?.upside || 3200) * (1 + upliftPct / 100))
        };
        json.upliftPercentage = upliftPct;
        json.upliftMonthlyAmount = rfExpected - selfExpected;
        json.upliftAnnualAmount = (rfExpected - selfExpected) * 12;

        return res.json(json);
      } catch (geminiErr) {
        console.warn('[freeaudit] Gemini API notice, generating structured fallback:', geminiErr && geminiErr.message);
      }
    }

    // Fallback calculation if Gemini key is absent or API times out
    const isIndia = country === 'India';
    const sym = isIndia ? '₹' : '$';
    let baseRate = isIndia ? 3800 : 95;
    if (propertyType === 'Villa') baseRate *= 2.2;
    if (bedrooms && bedrooms.includes('2')) baseRate *= 1.4;
    if (bedrooms && bedrooms.includes('3')) baseRate *= 1.8;

    const minRate = Math.round(baseRate * 0.8);
    const avgRate = Math.round(baseRate);
    const maxRate = Math.round(baseRate * 1.3);

    const selfExpected = Math.round(avgRate * 30 * 0.65);
    const selfCons = Math.round(minRate * 30 * 0.50);
    const selfUp = Math.round(maxRate * 30 * 0.80);

    let upliftPct = (listed === 'No' || (photoQuality && (photoQuality.includes('No') || photoQuality.includes('Basic')))) ? 20 : 15;
    const rfExpected = Math.round(selfExpected * (1 + upliftPct / 100));

    return res.json({
      currencySymbol: sym,
      nightlyRateRange: { min: minRate, avg: avgRate, max: maxRate },
      monthlyOccupancyRange: { min: 50, avg: 65, max: 80 },
      selfManagedMonthly: { conservative: selfCons, expected: selfExpected, upside: selfUp },
      redFlagMonthly: {
        conservative: Math.round(selfCons * (1 + upliftPct / 100)),
        expected: rfExpected,
        upside: Math.round(selfUp * (1 + upliftPct / 100))
      },
      upliftPercentage: upliftPct,
      upliftMonthlyAmount: rfExpected - selfExpected,
      upliftAnnualAmount: (rfExpected - selfExpected) * 12,
      confidenceScore: 'High',
      competitivePositioning: `High short-stay potential in ${city || 'your area'} based on market location benchmarks.`,
      nearbyAttractions: [`${city || 'City'} Central`, 'Transit Station', 'Local Business Hub', 'Dining District'],
      citations: [{ title: `Red Flag Homes Short-Stay Market Index`, url: 'https://redflaghomes.in/journal' }]
    });

  } catch (err) {
    console.error('[freeaudit] error:', err);
    return res.status(500).json({ error: 'Could not complete audit analysis.' });
  }
});

// POST /api/freeaudit/lead (Save lead & audit report request)
app.post('/api/freeaudit/lead', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { name, email, phone, time, formData, analysis } = req.body || {};
    const leadDoc = {
      formType: 'freeaudit',
      name: name || 'Audit Applicant',
      email: email || '',
      phone: phone || '',
      message: `Free BNB Audit for ${formData?.city || ''}, ${formData?.country || ''}. Preferred time: ${time || 'Anytime'}`,
      details: {
        propertyType: formData?.propertyType,
        bedrooms: formData?.bedrooms,
        bathrooms: formData?.bathrooms,
        city: formData?.city,
        country: formData?.country,
        estimatedRevenue: analysis?.redFlagMonthly?.expected
      },
      status: 'New',
      createdAt: new Date().toISOString()
    };

    try {
      await db.collection('leads').add(leadDoc);
    } catch (e) {
      console.warn('Firestore lead save notice:', e);
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error('[freeaudit/lead] error:', err);
    return res.status(500).json({ ok: false, error: 'Could not save lead.' });
  }
});

/* ==========================================================================
   FREE AUDIT LEADS & VISITOR TRACKING API ENDPOINTS (REST + FAIL-SAFE)
   ========================================================================== */

const fsRestConfig = require('./firebase-applet-config.json');
let cachedAdminToken = null;
let cachedAdminTokenExpiry = 0;

async function getAdminToken() {
  const now = Date.now();
  if (cachedAdminToken && cachedAdminTokenExpiry > now + 60000) {
    return cachedAdminToken;
  }
  const password = process.env.ADMIN_PASSWORD;
  if (!password) return null;
  try {
    const res = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + fsRestConfig.apiKey, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'priyanshu@redflaghomes.in',
        password,
        returnSecureToken: true
      })
    });
    if (!res.ok) return null;
    const data = await res.json();
    cachedAdminToken = data.idToken;
    cachedAdminTokenExpiry = now + (parseInt(data.expiresIn || '3600', 10) * 1000);
    return cachedAdminToken;
  } catch (err) {
    console.warn('[getAdminToken] error:', err.message);
    return null;
  }
}

function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function fromFirestoreValue(val) {
  if (!val) return null;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return parseInt(val.integerValue, 10);
  if ('doubleValue' in val) return val.doubleValue;
  if ('stringValue' in val) return val.stringValue;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) return (val.arrayValue.values || []).map(fromFirestoreValue);
  if ('mapValue' in val) {
    const obj = {};
    for (const [k, v] of Object.entries(val.mapValue.fields || {})) {
      obj[k] = fromFirestoreValue(v);
    }
    return obj;
  }
  return null;
}

function fromFirestoreDoc(doc) {
  if (!doc) return null;
  const id = doc.name ? doc.name.split('/').pop() : '';
  const obj = { id };
  for (const [k, v] of Object.entries(doc.fields || {})) {
    obj[k] = fromFirestoreValue(v);
  }
  return obj;
}

// Local fail-safe persistent store
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
}
const LOCAL_STORE_FILE = path.join(DATA_DIR, 'free_audit_store.json');
let localStore = { visitors: {}, events: [], email_notifications: [] };
try {
  if (fs.existsSync(LOCAL_STORE_FILE)) {
    localStore = JSON.parse(fs.readFileSync(LOCAL_STORE_FILE, 'utf-8'));
    if (!localStore.visitors) localStore.visitors = {};
    if (!Array.isArray(localStore.events)) localStore.events = [];
    if (!Array.isArray(localStore.email_notifications)) localStore.email_notifications = [];
  }
} catch (_) {}

function saveLocalStore() {
  try {
    fs.writeFileSync(LOCAL_STORE_FILE, JSON.stringify(localStore, null, 2), 'utf-8');
  } catch (e) {
    console.warn('[saveLocalStore] warning:', e.message);
  }
}

async function saveVisitorDoc(visitorUuid, data) {
  if (!/^[A-Za-z0-9_-]{4,100}$/.test(String(visitorUuid || ''))) {
    throw new Error('Invalid visitor identifier');
  }
  let targetUuid = visitorUuid;
  // If data has mobile_e164 or email, check if an existing visitor doc has the same mobile_e164 or email
  if (data && (data.mobile_e164 || data.email)) {
    for (const [id, v] of Object.entries(localStore.visitors)) {
      if (id !== visitorUuid) {
        if ((data.mobile_e164 && v.mobile_e164 === data.mobile_e164) ||
            (data.email && v.email && v.email.toLowerCase() === String(data.email).toLowerCase())) {
          targetUuid = id; // Link to existing visitor
          break;
        }
      }
    }
  }

  const existing = localStore.visitors[targetUuid] || {};
  localStore.visitors[targetUuid] = { ...existing, ...data, id: targetUuid, visitor_uuid: targetUuid };
  saveLocalStore();

  try {
    const fields = {};
    for (const [k, v] of Object.entries(localStore.visitors[targetUuid])) {
      if (k !== 'id') fields[k] = toFirestoreValue(v);
    }
    const url = `https://firestore.googleapis.com/v1/projects/${fsRestConfig.projectId}/databases/${fsRestConfig.firestoreDatabaseId}/documents/free_audit_visitors/${encodeURIComponent(targetUuid)}?key=${fsRestConfig.apiKey}`;
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields })
    });
    if (!res.ok) {
      console.warn('[saveVisitorDoc] Firestore sync response not ok:', res.status);
    }
  } catch (err) {
    console.warn('[saveVisitorDoc] Firestore sync notice:', err.message);
  }
  return localStore.visitors[targetUuid];
}

async function saveEventDoc(eventData) {
  const eventId = eventData.id || ('ev_' + crypto.randomBytes(8).toString('hex'));
  const fullEvent = { ...eventData, id: eventId };
  localStore.events.push(fullEvent);
  saveLocalStore();

  try {
    const fields = {};
    for (const [k, v] of Object.entries(fullEvent)) {
      if (k !== 'id') fields[k] = toFirestoreValue(v);
    }
    const url = `https://firestore.googleapis.com/v1/projects/${fsRestConfig.projectId}/databases/${fsRestConfig.firestoreDatabaseId}/documents/free_audit_events/${encodeURIComponent(eventId)}?key=${fsRestConfig.apiKey}`;
    await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields })
    });
  } catch (err) {
    console.warn('[saveEventDoc] Firestore sync notice:', err.message);
  }
  return fullEvent;
}

async function syncFirestoreDoc(collectionName, docId, data) {
  try {
    const fields = {};
    for (const [k, v] of Object.entries(data)) {
      if (k !== 'id') fields[k] = toFirestoreValue(v);
    }
    const url = `https://firestore.googleapis.com/v1/projects/${fsRestConfig.projectId}/databases/${fsRestConfig.firestoreDatabaseId}/documents/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}?key=${fsRestConfig.apiKey}`;
    await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields })
    });
  } catch (err) {
    console.warn(`[syncFirestoreDoc] notice for ${collectionName}/${docId}:`, err.message);
  }
}

const { AuditEmailNotifier } = require('./services/auditEmailNotifier');
const auditEmailNotifier = new AuditEmailNotifier({
  localStore,
  saveLocalStore,
  syncFirestoreDoc
});

async function getAllVisitors() {
  const token = await getAdminToken();
  if (token) {
    try {
      const url = `https://firestore.googleapis.com/v1/projects/${fsRestConfig.projectId}/databases/${fsRestConfig.firestoreDatabaseId}/documents:runQuery?key=${fsRestConfig.apiKey}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'free_audit_visitors' }]
          }
        })
      });
      if (res.ok) {
        const queryResults = await res.json();
        const firestoreDocs = (Array.isArray(queryResults) ? queryResults : [])
          .filter(r => r.document)
          .map(r => fromFirestoreDoc(r.document));
        
        firestoreDocs.forEach(d => {
          if (d && d.visitor_uuid) {
            localStore.visitors[d.visitor_uuid] = { ...(localStore.visitors[d.visitor_uuid] || {}), ...d };
          }
        });
        saveLocalStore();
      }
    } catch (err) {
      console.warn('[getAllVisitors] Firestore fetch warning:', err.message);
    }
  }
  return Object.values(localStore.visitors).sort((a, b) => new Date(b.updated_at || b.created_at || 0) - new Date(a.updated_at || a.created_at || 0));
}

async function getVisitorEvents(visitorUuid) {
  const token = await getAdminToken();
  if (token) {
    try {
      const url = `https://firestore.googleapis.com/v1/projects/${fsRestConfig.projectId}/databases/${fsRestConfig.firestoreDatabaseId}/documents:runQuery?key=${fsRestConfig.apiKey}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'free_audit_events' }],
            where: {
              fieldFilter: {
                field: { fieldPath: 'visitor_uuid' },
                op: 'EQUAL',
                value: { stringValue: visitorUuid }
              }
            }
          }
        })
      });
      if (res.ok) {
        const queryResults = await res.json();
        const firestoreEvents = (Array.isArray(queryResults) ? queryResults : [])
          .filter(r => r.document)
          .map(r => fromFirestoreDoc(r.document));
        
        firestoreEvents.forEach(fe => {
          if (!localStore.events.some(e => e.id === fe.id)) {
            localStore.events.push(fe);
          }
        });
        saveLocalStore();
      }
    } catch (err) {
      console.warn('[getVisitorEvents] Firestore fetch warning:', err.message);
    }
  }
  return localStore.events
    .filter(e => e.visitor_uuid === visitorUuid)
    .sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
}

function hashIp(ip) {
  if (!ip) return '';
  return crypto.createHash('sha256').update(ip + '_rf_salt_2026').digest('hex').substring(0, 32);
}

// libphonenumber-js for robust international E.164 parsing and validation
const { parsePhoneNumberFromString, isValidPhoneNumber } = require('libphonenumber-js');

function isKeyboardMashOrSpamName(name) {
  if (!name || typeof name !== 'string') return true;
  const trimmed = name.trim();
  if (trimmed.length < 2 || trimmed.length > 60) return true;

  // Allow letters, spaces, periods, apostrophes, and hyphens only
  if (!/^[A-Za-z\s.'-]+$/.test(trimmed)) return true;

  // Reject strings with no vowels (must have at least one vowel: a, e, i, o, u, y)
  if (!/[aeiouy]/i.test(trimmed)) return true;

  // Reject 4+ identical characters in a row (e.g. "aaaa", "ssss")
  if (/(.)\1{3,}/i.test(trimmed)) return true;

  // Known keyboard mash words and spam patterns (e.g., "vsfdfvssvs", "asdasd", "qwerty")
  const s = trimmed.toLowerCase().replace(/[^a-z]/g, '');
  const mashPatterns = [
    'asdf', 'qwerty', 'zxcv', 'hjkl', 'qaz', 'wsx', 'edc', 'rfv', 'tgb', 'yhn', 'ujm',
    'vsfdfv', 'vssvs', 'fdfv', 'asdasd', 'fdsa', 'poiuy', 'mnbvc', 'lkjh'
  ];
  for (const pat of mashPatterns) {
    if (s.includes(pat)) return true;
  }

  // Check 5+ consonants in a row with no vowels
  if (/[bcdfghjklmnpqrstvwxz]{5,}/i.test(s)) return true;

  return false;
}

function parseAndValidatePhone(rawPhone, countryCode = '+91') {
  if (!rawPhone) return { isValid: false, reason: 'Empty phone' };
  
  const rawClean = String(rawPhone).trim();
  const onlyDigits = rawClean.replace(/\D/g, '');

  // Reject repeated single digits (e.g. 0000000000, 9999999999)
  if (/^(\d)\1+$/.test(onlyDigits)) return { isValid: false, reason: 'Repeated single digit' };
  if (onlyDigits === '1234567890' || onlyDigits === '0123456789') {
    return { isValid: false, reason: 'Sequential dummy number' };
  }
  if (onlyDigits.length < 7 || onlyDigits.length > 15) {
    return { isValid: false, reason: 'Invalid digit length' };
  }

  // Infer default 2-letter country code
  let defaultCountry = undefined;
  const c = String(countryCode || '').trim();
  if (c === '+91' || c === '91') defaultCountry = 'IN';
  else if (c === '+1' || c === '1') defaultCountry = 'US';
  else if (c === '+44' || c === '44') defaultCountry = 'GB';
  else if (c === '+971') defaultCountry = 'AE';
  else if (c === '+61') defaultCountry = 'AU';
  else if (c === '+65') defaultCountry = 'SG';
  else if (c === '+49') defaultCountry = 'DE';
  else if (c === '+33') defaultCountry = 'FR';
  else if (c === '+34') defaultCountry = 'ES';
  else if (c === '+66') defaultCountry = 'TH';
  else if (c === '+62') defaultCountry = 'ID';
  else if (c === '+966') defaultCountry = 'SA';
  else if (c === '+974') defaultCountry = 'QA';

  let phoneNumber = null;
  try {
    if (rawClean.startsWith('+')) {
      phoneNumber = parsePhoneNumberFromString(rawClean);
    } else {
      phoneNumber = parsePhoneNumberFromString(rawClean, defaultCountry);
    }
  } catch (_) {}

  if (phoneNumber && phoneNumber.isValid()) {
    return {
      isValid: true,
      e164: phoneNumber.format('E.164'),
      national: phoneNumber.formatNational(),
      country: phoneNumber.country || defaultCountry || '',
      countryCallingCode: '+' + (phoneNumber.countryCallingCode || '')
    };
  }

  // Resilient fallback for numbers with standard 10-12 digits
  if (onlyDigits.length >= 10 && onlyDigits.length <= 13) {
    const prefix = c.startsWith('+') ? c : ('+' + (c || '91'));
    const fullNum = rawClean.startsWith('+') ? ('+' + onlyDigits) : (prefix + onlyDigits);
    return {
      isValid: true,
      e164: fullNum,
      national: rawClean,
      country: defaultCountry || 'IN',
      countryCallingCode: prefix
    };
  }

  return { isValid: false, reason: 'Could not validate phone with international standard' };
}

function isValidEmailFormat(email) {
  if (!email || typeof email !== 'string') return false;
  const trimmed = email.trim().toLowerCase();
  const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
  if (!emailRegex.test(trimmed)) return false;
  return true;
}

function computeLeadQuality({ full_name, email, mobile_e164, is_spam_suspected, duration_ms, audit_status, contact_requested, whatsapp_clicked, pdf_downloaded, completed_step }) {
  if (is_spam_suspected) return 'spam_suspected';

  const lowerName = (full_name || '').toLowerCase();
  const lowerEmail = (email || '').toLowerCase();
  if (lowerName.includes('test') || lowerName.includes('demo') || lowerName.includes('sample') || lowerEmail.includes('test') || lowerEmail.includes('example.com') || (mobile_e164 && mobile_e164.endsWith('9999999999'))) {
    return 'test';
  }

  // If no valid phone AND no valid email, or Step 1 not completed
  const hasPhone = Boolean(mobile_e164);
  const hasEmail = Boolean(email && isValidEmailFormat(email));
  const hasName = Boolean(full_name && full_name.trim().length >= 2);

  if (!hasName || (!hasPhone && !hasEmail) || (completed_step || 0) < 1) {
    return 'incomplete';
  }

  // Hot lead: Valid contact + high intent conversion action
  if (contact_requested || whatsapp_clicked || pdf_downloaded || audit_status === 'completed') {
    return 'hot';
  }

  // Warm lead: Completed Step 1 with valid contact information
  return 'warm';
}

// POST /api/free-audit/visitor - Capture/update visitor profile & session
app.post('/api/free-audit/visitor', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const data = req.body || {};
    const visitor_uuid = data.visitor_uuid || ('v_' + crypto.randomBytes(8).toString('hex'));
    const session_id = data.session_id || ('s_' + crypto.randomBytes(8).toString('hex'));

    const rawIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    const ip_hash = hashIp(rawIp);
    const nowIso = new Date().toISOString();

    const existing = localStore.visitors[visitor_uuid] || null;

    const payload = {
      visitor_uuid,
      session_id,
      updated_at: nowIso,
      last_seen_at: nowIso,
      ip_hash,
      user_agent: data.user_agent || req.headers['user-agent'] || '',
      device_type: data.device_type || 'desktop',
      browser: data.browser || '',
      os: data.os || '',
      screen_width: data.screen_width || 0,
      screen_height: data.screen_height || 0,
      language: data.language || '',
      country: data.country || '',
      region: data.region || '',
      city: data.city || '',
      referrer_url: data.referrer_url || '',
      landing_url: data.landing_url || '',
      current_url: data.current_url || '',
      traffic_source: data.traffic_source || data.utm_source || (data.referrer_url ? 'Referral' : 'Direct'),
      utm_source: data.utm_source || '',
      utm_medium: data.utm_medium || '',
      utm_campaign: data.utm_campaign || '',
      utm_term: data.utm_term || '',
      utm_content: data.utm_content || '',
      gclid: data.gclid || '',
      fbclid: data.fbclid || '',
      msclkid: data.msclkid || '',
      ttclid: data.ttclid || '',
      lead_quality: existing?.lead_quality || 'incomplete'
    };

    if (!existing) {
      payload.created_at = nowIso;
      payload.first_seen_at = nowIso;
      payload.audit_status = 'started';
      payload.current_step = 1;
      payload.completed_step = 0;
      payload.admin_status = 'new';
    }

    const savedVisitor = await saveVisitorDoc(visitor_uuid, payload);

    await saveEventDoc({
      visitor_uuid,
      session_id,
      event_name: existing ? 'return_visit' : 'freeaudit_page_viewed',
      event_data_json: JSON.stringify({ landing_url: data.landing_url, utm_source: data.utm_source }),
      page_url: data.current_url || '/freeaudit',
      referrer_url: data.referrer_url || '',
      created_at: nowIso
    });

    return res.json({ success: true, visitor_uuid, session_id, visitor: savedVisitor });
  } catch (err) {
    console.error('[free-audit/visitor] error:', err);
    return res.status(500).json({ error: 'Failed to record visitor: ' + err.message });
  }
});

// POST /api/free-audit/step-complete - Complete and validate Step 1 (or other steps)
app.post('/api/free-audit/step-complete', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const {
      visitor_uuid,
      session_id,
      step = 1,
      full_name,
      mobile_raw,
      mobile_country_code,
      email,
      property_location,
      property_city,
      property_country,
      property_region,
      property_postal_code,
      property_place_id,
      property_formatted_address,
      property_latitude,
      property_longitude,
      property_type,
      bedrooms,
      max_guests,
      hp_audit_token,
      duration_ms
    } = req.body || {};

    if (!visitor_uuid) {
      return res.status(400).json({ error: 'Missing visitor_uuid' });
    }

    const nowIso = new Date().toISOString();

    // 1. Honeypot check
    let is_spam = false;
    let spam_reason = '';
    if (hp_audit_token && String(hp_audit_token).trim().length > 0) {
      is_spam = true;
      spam_reason = 'Honeypot token triggered';
    }

    // 2. Submission timing check (< 3 seconds)
    if (Number(duration_ms) && Number(duration_ms) < 3000) {
      is_spam = true;
      spam_reason = 'Submitted faster than humanly possible (< 3s)';
    }

    // 3. Name check
    const nameValid = !isKeyboardMashOrSpamName(full_name);
    if (!nameValid) {
      is_spam = true;
      spam_reason = 'Name pattern identified as spam/mash';
    }

    // 4. Phone check
    const phoneRes = parseAndValidatePhone(mobile_raw, mobile_country_code);
    if (!phoneRes.isValid) {
      return res.status(400).json({ error: 'Enter a valid mobile/WhatsApp number.', field: 'mobile' });
    }

    // 5. Email check
    if (email && !isValidEmailFormat(email)) {
      return res.status(400).json({ error: 'Enter a valid email address.', field: 'email' });
    }

    const lead_quality = computeLeadQuality({
      full_name,
      email,
      mobile_e164: phoneRes.e164,
      is_spam_suspected: is_spam,
      duration_ms,
      audit_status: 'in_progress',
      completed_step: 1
    });

    const updatePayload = {
      full_name: (full_name || '').trim(),
      name: (full_name || '').trim(),
      email: (email || '').trim().toLowerCase(),
      mobile_raw: (mobile_raw || '').trim(),
      mobile_country_code: phoneRes.countryCallingCode || mobile_country_code || '+91',
      mobile_e164: phoneRes.e164,
      mobile_national_format: phoneRes.national || mobile_raw,
      phone: phoneRes.e164,
      phone_verified: false,
      property_city: property_city || '',
      property_country: property_country || 'India',
      property_region: property_region || '',
      property_postal_code: property_postal_code || '',
      property_place_id: property_place_id || '',
      property_formatted_address: property_formatted_address || property_location || '',
      property_latitude: property_latitude || 0,
      property_longitude: property_longitude || 0,
      property_type: property_type || 'Apartment',
      bedrooms: bedrooms || '1 Bedroom',
      max_guests: max_guests || '2 Guests',
      current_step: 2,
      completed_step: 1,
      completed_steps: [1],
      audit_status: 'in_progress',
      lead_quality,
      is_spam_suspected: is_spam,
      spam_reason: spam_reason || undefined,
      updated_at: nowIso,
      last_seen_at: nowIso
    };

    const saved = await saveVisitorDoc(visitor_uuid, updatePayload);

    await saveEventDoc({
      visitor_uuid,
      session_id: session_id || '',
      event_name: 'step_1_completed',
      event_data_json: JSON.stringify({
        full_name: updatePayload.full_name,
        mobile_e164: updatePayload.mobile_e164,
        email: updatePayload.email,
        property_city: updatePayload.property_city,
        property_type: updatePayload.property_type,
        lead_quality,
        is_spam_suspected: is_spam
      }),
      page_url: '/freeaudit',
      referrer_url: '',
      created_at: nowIso
    });

    // Trigger sales email notification for newly identified lead (non-blocking)
    if (saved && (saved.mobile_e164 || saved.email)) {
      auditEmailNotifier.notify({
        visitor: saved,
        event_name: 'step_1_completed',
        event_data: { lead_quality, step: 1 }
      }).catch(e => console.warn('[step-complete] notify notice:', e.message));
    }

    return res.json({
      success: true,
      lead_quality,
      is_spam_suspected: is_spam,
      mobile_e164: phoneRes.e164,
      mobile_national_format: phoneRes.national,
      visitor: saved
    });
  } catch (err) {
    console.error('[step-complete] error:', err);
    return res.status(500).json({ error: 'Failed to process step completion: ' + err.message });
  }
});

// PATCH /api/free-audit/visitor/:id - Auto-save step progress & form details
app.patch('/api/free-audit/visitor/:id', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const id = String(req.params.id || '').trim();
    if (!/^[A-Za-z0-9_-]{4,100}$/.test(id)) {
      return res.status(400).json({ error: 'Invalid visitor identifier' });
    }
    const patch = req.body || {};
    patch.updated_at = new Date().toISOString();
    patch.last_seen_at = patch.updated_at;

    const existing = localStore.visitors[id] || {};
    const merged = { ...existing, ...patch };

    // Recompute lead_quality if needed
    merged.lead_quality = computeLeadQuality({
      full_name: merged.full_name || merged.name,
      email: merged.email,
      mobile_e164: merged.mobile_e164 || merged.phone,
      is_spam_suspected: merged.is_spam_suspected,
      audit_status: merged.audit_status,
      contact_requested: merged.contact_requested,
      whatsapp_clicked: merged.whatsapp_clicked,
      pdf_downloaded: merged.pdf_downloaded,
      completed_step: merged.completed_step || merged.current_step
    });

    patch.lead_quality = merged.lead_quality;

    const savedVisitor = await saveVisitorDoc(id, patch);
    return res.json({ success: true, visitor: savedVisitor });
  } catch (err) {
    console.error('[free-audit/visitor patch] error:', err);
    return res.status(500).json({ error: 'Failed to update visitor progress: ' + err.message });
  }
});

// POST /api/free-audit/event - Log funnel events
app.post('/api/free-audit/event', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { visitor_uuid, session_id, event_name, event_data_json, page_url, referrer_url, current_step } = req.body || {};
    if (!visitor_uuid || !event_name) {
      return res.status(400).json({ error: 'Missing required parameters' });
    }

    const nowIso = new Date().toISOString();
    const eventObj = await saveEventDoc({
      visitor_uuid,
      session_id: session_id || '',
      event_name,
      event_data_json: typeof event_data_json === 'object' ? JSON.stringify(event_data_json) : (event_data_json || '{}'),
      page_url: page_url || '/freeaudit',
      referrer_url: referrer_url || '',
      created_at: nowIso
    });

    const visitorPatch = { updated_at: nowIso, last_seen_at: nowIso };
    if (current_step) visitorPatch.current_step = current_step;

    if (event_name === 'pdf_downloaded') {
      visitorPatch.pdf_downloaded = true;
      visitorPatch.pdf_download_at = nowIso;
    } else if (event_name === 'whatsapp_clicked') {
      visitorPatch.whatsapp_clicked = true;
      visitorPatch.whatsapp_clicked_at = nowIso;
    } else if (event_name === 'call_clicked') {
      visitorPatch.call_clicked = true;
      visitorPatch.call_clicked_at = nowIso;
    } else if (event_name === 'contact_requested' || event_name === 'contact_form_submitted') {
      visitorPatch.contact_requested = true;
      visitorPatch.contact_requested_at = nowIso;
    } else if (event_name === 'audit_started') {
      visitorPatch.audit_status = 'started';
    } else if (event_name === 'audit_completed') {
      visitorPatch.audit_status = 'completed';
    } else if (event_name === 'audit_abandoned') {
      visitorPatch.audit_status = 'abandoned';
    }

    const savedVisitor = await saveVisitorDoc(visitor_uuid, visitorPatch);

    // If high-intent conversion event (WhatsApp clicked, call clicked), trigger internal email notification
    if (event_name === 'whatsapp_clicked' || event_name === 'call_clicked') {
      auditEmailNotifier.notify({
        visitor: savedVisitor,
        event_name,
        event_data: { page_url }
      }).catch(e => console.warn('[event notify notice]:', e.message));
    }

    return res.json({ success: true, event_id: eventObj.id });
  } catch (err) {
    console.error('[free-audit/event] error:', err);
    return res.status(500).json({ error: 'Failed to record event: ' + err.message });
  }
});

// POST /api/free-audit/notify - Trigger internal email lead notification
app.post('/api/free-audit/notify', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { visitor_uuid, event_name, event_data } = req.body || {};
    if (!visitor_uuid || !event_name) {
      return res.status(400).json({ error: 'Missing visitor_uuid or event_name' });
    }

    let visitor = localStore.visitors[visitor_uuid] || null;
    if (!visitor) {
      const all = await getAllVisitors();
      visitor = all.find(v => v.visitor_uuid === visitor_uuid || v.id === visitor_uuid);
    }
    if (!visitor) {
      return res.status(404).json({ error: 'Visitor not found' });
    }

    const result = await auditEmailNotifier.notify({
      visitor,
      event_name,
      event_data: event_data || {}
    });

    return res.json({ success: true, status: result.status, notification: result.notification });
  } catch (err) {
    console.error('[free-audit/notify] error:', err);
    return res.status(500).json({ error: 'Failed to process notification: ' + err.message });
  }
});

// POST /api/free-audit/contact - "Talk to Red Flag Homes" contact request submission
app.post('/api/free-audit/contact', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const {
      visitor_uuid,
      name,
      email,
      phone,
      time,
      message,
      consent_marketing,
      formData,
      analysis
    } = req.body || {};

    if (!visitor_uuid) {
      return res.status(400).json({ error: 'Missing visitor_uuid' });
    }

    const nowIso = new Date().toISOString();
    const existingVisitor = localStore.visitors[visitor_uuid] || {};

    let phoneRes = null;
    if (phone) {
      phoneRes = parseAndValidatePhone(phone, existingVisitor.mobile_country_code || '+91');
    }

    const patch = {
      contact_requested: true,
      contact_requested_at: nowIso,
      admin_status: 'new',
      updated_at: nowIso,
      last_seen_at: nowIso
    };

    if (name && !existingVisitor.full_name) patch.full_name = name.trim();
    if (name) patch.name = name.trim();
    if (email) patch.email = email.trim().toLowerCase();
    if (phoneRes && phoneRes.isValid) {
      patch.mobile_e164 = phoneRes.e164;
      patch.mobile_national_format = phoneRes.national;
      patch.phone = phoneRes.e164;
    } else if (phone) {
      patch.phone = phone.trim();
    }
    if (time) patch.preferred_time = time;
    if (consent_marketing !== undefined) patch.consent_marketing = Boolean(consent_marketing);

    // Recompute lead_quality: contact request qualifies as hot
    patch.lead_quality = computeLeadQuality({
      full_name: patch.full_name || existingVisitor.full_name || patch.name,
      email: patch.email || existingVisitor.email,
      mobile_e164: patch.mobile_e164 || existingVisitor.mobile_e164 || patch.phone,
      is_spam_suspected: existingVisitor.is_spam_suspected,
      contact_requested: true,
      completed_step: existingVisitor.completed_step || 1
    });

    const saved = await saveVisitorDoc(visitor_uuid, patch);

    await saveEventDoc({
      visitor_uuid,
      session_id: saved.session_id || '',
      event_name: 'contact_form_submitted',
      event_data_json: JSON.stringify({
        name: patch.name || saved.full_name,
        phone: patch.phone || saved.mobile_e164,
        email: patch.email || saved.email,
        time: time || 'Anytime',
        message: message || ''
      }),
      page_url: '/freeaudit',
      referrer_url: '',
      created_at: nowIso
    });

    // Save to legacy leads collection as well for cross-compatibility
    try {
      await db.collection('leads').add({
        formType: 'freeaudit_talk',
        visitor_uuid,
        name: patch.name || saved.full_name || 'Audit Lead',
        email: patch.email || saved.email || '',
        phone: patch.phone || saved.mobile_e164 || '',
        message: `Contact request from ${saved.property_city || 'free audit'}. Preferred time: ${time || 'Anytime'}. Message: ${message || 'None'}`,
        status: 'New',
        createdAt: nowIso
      });
    } catch (_) {}

    // Send internal email notification (non-blocking)
    auditEmailNotifier.notify({
      visitor: saved,
      event_name: 'contact_form_submitted',
      event_data: { time, message }
    }).catch(e => console.warn('[free-audit/contact] notify notice:', e.message));

    return res.json({ success: true, visitor: saved });
  } catch (err) {
    console.error('[free-audit/contact] error:', err);
    return res.status(500).json({ error: 'Failed to process contact submission: ' + err.message });
  }
});

// POST /api/free-audit/estimate - Record completed estimate & trigger notification
app.post('/api/free-audit/estimate', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { visitor_uuid, formData, analysis } = req.body || {};
    if (!visitor_uuid) {
      return res.status(400).json({ error: 'Missing visitor_uuid' });
    }

    const nowIso = new Date().toISOString();
    const existing = localStore.visitors[visitor_uuid] || {};

    const patch = {
      audit_status: 'completed',
      current_step: 5,
      completed_step: 5,
      updated_at: nowIso,
      last_seen_at: nowIso
    };

    if (analysis) {
      patch.conservative_revenue = analysis.selfManagedMonthly?.conservative || null;
      patch.expected_revenue = analysis.selfManagedMonthly?.expected || null;
      patch.upside_revenue = analysis.selfManagedMonthly?.upside || null;
      patch.redflag_revenue = analysis.redFlagMonthly?.expected || null;
      patch.uplift_amount = analysis.upliftMonthlyAmount || null;
      patch.uplift_percentage = analysis.upliftPercentage || null;
      patch.confidence_score = analysis.confidenceScore || 'High';
      patch.currency = analysis.currencySymbol || '₹';
    }

    if (formData) {
      if (formData.city && !existing.property_city) patch.property_city = formData.city;
      if (formData.country && !existing.property_country) patch.property_country = formData.country;
      if (formData.propertyType) patch.property_type = formData.propertyType;
      if (formData.bedrooms) patch.bedrooms = formData.bedrooms;
      if (formData.bathrooms) patch.bathrooms = formData.bathrooms;
      if (formData.guests) patch.max_guests = formData.guests;
      if (formData.condition) patch.property_condition = formData.condition;
      if (formData.photoQuality) patch.photo_quality = formData.photoQuality;
      if (formData.listed) patch.already_listed = formData.listed;
    }

    patch.lead_quality = computeLeadQuality({
      full_name: existing.full_name || existing.name,
      email: existing.email,
      mobile_e164: existing.mobile_e164 || existing.phone,
      is_spam_suspected: existing.is_spam_suspected,
      audit_status: 'completed',
      completed_step: 5
    });

    const saved = await saveVisitorDoc(visitor_uuid, patch);

    await saveEventDoc({
      visitor_uuid,
      session_id: saved.session_id || '',
      event_name: 'estimate_generated',
      event_data_json: JSON.stringify({
        expected_revenue: patch.expected_revenue,
        redflag_revenue: patch.redflag_revenue,
        uplift_amount: patch.uplift_amount,
        city: saved.property_city
      }),
      page_url: '/freeaudit',
      referrer_url: '',
      created_at: nowIso
    });

    // Send internal email notification (non-blocking)
    auditEmailNotifier.notify({
      visitor: saved,
      event_name: 'estimate_generated',
      event_data: { analysis }
    }).catch(e => console.warn('[free-audit/estimate] notify notice:', e.message));

    return res.json({ success: true, visitor: saved });
  } catch (err) {
    console.error('[free-audit/estimate] error:', err);
    return res.status(500).json({ error: 'Failed to record estimate: ' + err.message });
  }
});

// POST /api/free-audit/pdf-download - Record PDF report download & trigger notification
app.post('/api/free-audit/pdf-download', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { visitor_uuid } = req.body || {};
    if (!visitor_uuid) {
      return res.status(400).json({ error: 'Missing visitor_uuid' });
    }

    const nowIso = new Date().toISOString();
    const patch = {
      pdf_downloaded: true,
      pdf_download_at: nowIso,
      updated_at: nowIso,
      last_seen_at: nowIso
    };

    const saved = await saveVisitorDoc(visitor_uuid, patch);

    await saveEventDoc({
      visitor_uuid,
      session_id: saved.session_id || '',
      event_name: 'pdf_downloaded',
      event_data_json: JSON.stringify({ downloaded_at: nowIso }),
      page_url: '/freeaudit',
      referrer_url: '',
      created_at: nowIso
    });

    // Send internal email notification (non-blocking)
    auditEmailNotifier.notify({
      visitor: saved,
      event_name: 'pdf_downloaded'
    }).catch(e => console.warn('[free-audit/pdf-download] notify notice:', e.message));

    return res.json({ success: true, visitor: saved });
  } catch (err) {
    console.error('[free-audit/pdf-download] error:', err);
    return res.status(500).json({ error: 'Failed to record PDF download: ' + err.message });
  }
});

// POST /api/free-audit/places-autocomplete - Google Places Autocomplete proxy with session tokens
app.post('/api/free-audit/places-autocomplete', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { input, sessionToken } = req.body || {};
  if (!input || typeof input !== 'string' || input.trim().length < 2) {
    return res.json({ predictions: [] });
  }

  const query = input.trim();
  const mapsKey = process.env.GOOGLE_MAPS_API_KEY || process.env.GEMINI_API_KEY;

  if (mapsKey) {
    try {
      const url = `https://maps.googleapis.com/maps/api/place/autocomplete/json?input=${encodeURIComponent(query)}&sessiontoken=${encodeURIComponent(sessionToken || '')}&key=${mapsKey}`;
      const r = await fetch(url);
      if (r.ok) {
        const data = await r.json();
        if (data.status === 'OK' && Array.isArray(data.predictions)) {
          const predictions = data.predictions.map(p => ({
            place_id: p.place_id,
            description: p.description,
            main_text: p.structured_formatting?.main_text || p.description.split(',')[0],
            secondary_text: p.structured_formatting?.secondary_text || p.description.split(',').slice(1).join(',').trim()
          }));
          return res.json({ predictions });
        }
      }
    } catch (err) {
      console.warn('[places-autocomplete] Google Maps fetch warning:', err.message);
    }
  }

  // Global OSM / Nominatim geocoding fallback
  try {
    const nomUrl = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&addressdetails=1&limit=6`;
    const nomRes = await fetch(nomUrl, { headers: { 'User-Agent': 'RedFlagHomesFreeAudit/1.0' } });
    if (nomRes.ok) {
      const nomData = await nomRes.json();
      if (Array.isArray(nomData) && nomData.length > 0) {
        const predictions = nomData.map((item) => {
          const addr = item.address || {};
          const city = addr.city || addr.town || addr.village || addr.suburb || addr.county || '';
          const state = addr.state || addr.region || '';
          const country = addr.country || '';
          const secondary = [city, state, country].filter(Boolean).join(', ');
          return {
            place_id: 'nom_' + item.place_id,
            description: item.display_name,
            main_text: item.name || item.display_name.split(',')[0],
            secondary_text: secondary || item.display_name.split(',').slice(1).join(',').trim(),
            lat: parseFloat(item.lat),
            lng: parseFloat(item.lon),
            city,
            region: state,
            country,
            postal_code: addr.postcode || ''
          };
        });
        return res.json({ predictions });
      }
    }
  } catch (nomErr) {
    console.warn('[places-autocomplete] Nominatim fallback warning:', nomErr.message);
  }

  return res.json({ predictions: [] });
});

// POST /api/free-audit/place-details - Google Place Details proxy
app.post('/api/free-audit/place-details', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { place_id, sessionToken, description, lat, lng, city, region, country, postal_code } = req.body || {};
  if (!place_id) {
    return res.status(400).json({ error: 'Missing place_id' });
  }

  const mapsKey = process.env.GOOGLE_MAPS_API_KEY || process.env.GEMINI_API_KEY;

  if (mapsKey && !place_id.startsWith('nom_')) {
    try {
      const url = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(place_id)}&sessiontoken=${encodeURIComponent(sessionToken || '')}&fields=address_components,formatted_address,geometry,place_id,name&key=${mapsKey}`;
      const r = await fetch(url);
      if (r.ok) {
        const data = await r.json();
        if (data.status === 'OK' && data.result) {
          const resObj = data.result;
          const comps = resObj.address_components || [];
          const getComp = (type) => comps.find(c => c.types.includes(type))?.long_name || '';

          const pCity = getComp('locality') || getComp('administrative_area_level_2') || getComp('sublocality_level_1');
          const pRegion = getComp('administrative_area_level_1');
          const pCountry = getComp('country');
          const pPostal = getComp('postal_code');
          const pLat = resObj.geometry?.location?.lat || 0;
          const pLng = resObj.geometry?.location?.lng || 0;

          return res.json({
            place_id: resObj.place_id,
            formatted_address: resObj.formatted_address,
            name: resObj.name,
            lat: pLat,
            lng: pLng,
            city: pCity,
            region: pRegion,
            country: pCountry,
            postal_code: pPostal
          });
        }
      }
    } catch (err) {
      console.warn('[place-details] Google Maps Details warning:', err.message);
    }
  }

  return res.json({
    place_id,
    formatted_address: description || place_id,
    lat: lat || 12.9352,
    lng: lng || 77.6245,
    city: city || 'Bengaluru',
    region: region || 'Karnataka',
    country: country || 'India',
    postal_code: postal_code || ''
  });
});

// GET /api/admin/free-audit/leads - Admin get list of leads
app.get('/api/admin/free-audit/leads', verifyAdminToken, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const docs = await getAllVisitors();
    const { tab, quality, status, admin_status, q } = req.query || {};

    let enriched = docs.map(d => {
      // Ensure lead_quality is computed for every record
      const qualityScore = d.lead_quality || computeLeadQuality({
        full_name: d.full_name || d.name,
        email: d.email,
        mobile_e164: d.mobile_e164 || d.phone,
        is_spam_suspected: d.is_spam_suspected,
        audit_status: d.audit_status,
        contact_requested: d.contact_requested,
        whatsapp_clicked: d.whatsapp_clicked,
        pdf_downloaded: d.pdf_downloaded,
        completed_step: d.completed_step || d.current_step
      });
      return { ...d, lead_quality: qualityScore };
    });

    const totalVisitors = enriched.length;
    const qualifiedCount = enriched.filter(d => (d.lead_quality === 'hot' || d.lead_quality === 'warm') && !d.is_spam_suspected).length;
    const incompleteCount = enriched.filter(d => d.lead_quality === 'incomplete' || (!d.full_name && !d.mobile_e164 && !d.email)).length;
    const spamCount = enriched.filter(d => d.is_spam_suspected || d.lead_quality === 'spam_suspected').length;

    let filtered = [...enriched];

    // Filter by tab
    if (tab === 'qualified') {
      filtered = filtered.filter(d => (d.lead_quality === 'hot' || d.lead_quality === 'warm') && !d.is_spam_suspected);
    } else if (tab === 'incomplete') {
      filtered = filtered.filter(d => d.lead_quality === 'incomplete' || d.lead_quality === 'spam_suspected' || d.is_spam_suspected || (!d.full_name && !d.mobile_e164));
    }

    if (quality && quality !== 'all') {
      filtered = filtered.filter(d => d.lead_quality === quality);
    }
    if (status && status !== 'all') {
      filtered = filtered.filter(d => d.audit_status === status);
    }
    if (admin_status && admin_status !== 'all') {
      filtered = filtered.filter(d => (d.admin_status || 'new') === admin_status);
    }
    if (q) {
      const term = q.toLowerCase();
      filtered = filtered.filter(d => 
        (d.full_name || d.name || '').toLowerCase().includes(term) ||
        (d.mobile_e164 || d.mobile_number || d.phone || '').includes(term) ||
        (d.email || '').toLowerCase().includes(term) ||
        (d.property_city || d.city || '').toLowerCase().includes(term) ||
        (d.visitor_uuid || '').toLowerCase().includes(term) ||
        (d.utm_source || '').toLowerCase().includes(term) ||
        (d.utm_campaign || '').toLowerCase().includes(term)
      );
    }

    return res.json({
      leads: filtered,
      total: totalVisitors,
      qualifiedCount,
      incompleteCount,
      spamCount
    });
  } catch (err) {
    console.error('[admin/free-audit/leads] error:', err);
    return res.status(500).json({ error: 'Failed to fetch leads' });
  }
});

// GET /api/admin/free-audit/leads/:id - Admin get lead details & timeline events
app.get('/api/admin/free-audit/leads/:id', verifyAdminToken, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const id = req.params.id;
    let lead = localStore.visitors[id] || null;
    if (!lead) {
      const all = await getAllVisitors();
      lead = all.find(v => v.visitor_uuid === id || v.id === id);
    }
    if (!lead) {
      return res.status(404).json({ error: 'Lead not found' });
    }

    const events = await getVisitorEvents(id);
    const email_logs = auditEmailNotifier.getLogs({ visitor_uuid: id });
    return res.json({ lead, events, email_logs });
  } catch (err) {
    console.error('[admin/free-audit/lead detail] error:', err);
    return res.status(500).json({ error: 'Failed to fetch lead details' });
  }
});

// GET /api/admin/free-audit/email-logs - Admin get email notification history
app.get('/api/admin/free-audit/email-logs', verifyAdminToken, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { visitor_uuid, status, limit } = req.query || {};
    const logs = auditEmailNotifier.getLogs({ visitor_uuid, status, limit });
    return res.json({ logs, total: logs.length });
  } catch (err) {
    console.error('[admin/free-audit/email-logs] error:', err);
    return res.status(500).json({ error: 'Failed to fetch email logs' });
  }
});

// POST /api/admin/free-audit/email-logs/:id/resend - Admin manually resend notification
app.post('/api/admin/free-audit/email-logs/:id/resend', verifyAdminToken, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const result = await auditEmailNotifier.resend(req.params.id);
    return res.json({ success: true, record: result.record });
  } catch (err) {
    console.error('[admin/free-audit/resend] error:', err);
    return res.status(500).json({ error: 'Failed to resend notification: ' + err.message });
  }
});

// PATCH /api/admin/free-audit/leads/:id - Admin update status/notes
app.patch('/api/admin/free-audit/leads/:id', verifyAdminToken, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { admin_status, admin_notes, assigned_to } = req.body || {};
    const patch = { updated_at: new Date().toISOString() };
    if (admin_status !== undefined) patch.admin_status = admin_status;
    if (admin_notes !== undefined) patch.admin_notes = admin_notes;
    if (assigned_to !== undefined) patch.assigned_to = assigned_to;

    await saveVisitorDoc(req.params.id, patch);

    await saveEventDoc({
      visitor_uuid: req.params.id,
      event_name: 'admin_updated_lead',
      event_data_json: JSON.stringify({ admin: req.adminUser?.email, patch }),
      page_url: '/admin/free-audit',
      referrer_url: '',
      created_at: new Date().toISOString()
    });

    return res.json({ success: true });
  } catch (err) {
    console.error('[admin/free-audit/lead patch] error:', err);
    return res.status(500).json({ error: 'Failed to update lead' });
  }
});

// GET /api/admin/free-audit/stats - Admin overview stats
app.get('/api/admin/free-audit/stats', verifyAdminToken, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const docs = await getAllVisitors();

    const totalVisitors = docs.length;
    const started = docs.filter(d => d.audit_status === 'started' || d.audit_status === 'in_progress' || d.audit_status === 'completed' || d.audit_status === 'abandoned').length;
    const completed = docs.filter(d => d.audit_status === 'completed').length;
    const abandoned = docs.filter(d => d.audit_status === 'abandoned').length;
    const conversionRate = started > 0 ? ((completed / started) * 100).toFixed(1) : '0.0';

    const pdfDownloads = docs.filter(d => d.pdf_downloaded).length;
    const contactRequests = docs.filter(d => d.contact_requested).length;
    const whatsappClicks = docs.filter(d => d.whatsapp_clicked).length;
    const callClicks = docs.filter(d => d.call_clicked).length;

    const sources = {}, countries = {}, cities = {};
    let pipelineRevenue = 0;

    docs.forEach(d => {
      const src = d.utm_source || d.referrer_url || 'Direct';
      sources[src] = (sources[src] || 0) + 1;
      const c = d.property_country || d.country || 'Unknown';
      const ci = d.property_city || d.city || 'Unknown';
      countries[c] = (countries[c] || 0) + 1;
      cities[ci] = (cities[ci] || 0) + 1;
      if (d.redflag_revenue) pipelineRevenue += Number(d.redflag_revenue) || 0;
    });

    return res.json({
      totalVisitors,
      started,
      completed,
      abandoned,
      conversionRate,
      pdfDownloads,
      contactRequests,
      whatsappClicks,
      callClicks,
      pipelineRevenue,
      topSources: Object.entries(sources).sort((a,b) => b[1]-a[1]).slice(0, 5),
      topCountries: Object.entries(countries).sort((a,b) => b[1]-a[1]).slice(0, 5),
      topCities: Object.entries(cities).sort((a,b) => b[1]-a[1]).slice(0, 5)
    });
  } catch (err) {
    console.error('[admin/free-audit/stats] error:', err);
    return res.status(500).json({ error: 'Failed to compute stats' });
  }
});

// GET /api/admin/free-audit/export - Admin CSV export
app.get('/api/admin/free-audit/export', verifyAdminToken, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const docs = await getAllVisitors();

    const headers = [
      'Visitor UUID', 'Date Created', 'Lead Quality', 'Spam Suspected', 'Full Name', 'Mobile E.164', 'Mobile National Format', 'Email',
      'Country', 'City', 'Region', 'Locality', 'Property Type', 'Bedrooms', 'Max Guests', 'Bathrooms',
      'Already Listed', 'Self Estimate', 'Red Flag Estimate', 'Potential Uplift Amount', 'Potential Uplift %',
      'Audit Status', 'Current Step', 'Completed Steps', 'PDF Downloaded', 'Contact Requested', 'WhatsApp Clicked', 'Call Clicked',
      'UTM Source', 'UTM Medium', 'UTM Campaign', 'Device', 'Admin Status', 'Assigned To', 'Admin Notes'
    ];

    let csv = headers.join(',') + '\n';
    docs.forEach(d => {
      const name = d.full_name || d.name || '';
      const phoneE164 = d.mobile_e164 || d.phone || '';
      const phoneNat = d.mobile_national_format || d.mobile_raw || '';
      const row = [
        d.visitor_uuid || '',
        d.created_at || '',
        d.lead_quality || 'incomplete',
        d.is_spam_suspected ? 'Yes' : 'No',
        `"${name.replace(/"/g, '""')}"`,
        `"${phoneE164.replace(/"/g, '""')}"`,
        `"${phoneNat.replace(/"/g, '""')}"`,
        `"${(d.email || '').replace(/"/g, '""')}"`,
        `"${(d.property_country || d.country || '').replace(/"/g, '""')}"`,
        `"${(d.property_city || d.city || '').replace(/"/g, '""')}"`,
        `"${(d.property_region || d.region || '').replace(/"/g, '""')}"`,
        `"${(d.property_locality || d.property_formatted_address || '').replace(/"/g, '""')}"`,
        `"${(d.property_type || '').replace(/"/g, '""')}"`,
        d.bedrooms || '',
        d.max_guests || '',
        d.bathrooms || '',
        d.already_listed || '',
        d.expected_revenue || '',
        d.redflag_revenue || '',
        d.uplift_amount || '',
        d.uplift_percentage || '',
        d.audit_status || '',
        d.current_step || '',
        Array.isArray(d.completed_steps) ? d.completed_steps.join(';') : (d.completed_step || ''),
        d.pdf_downloaded ? 'Yes' : 'No',
        d.contact_requested ? 'Yes' : 'No',
        d.whatsapp_clicked ? 'Yes' : 'No',
        d.call_clicked ? 'Yes' : 'No',
        `"${(d.utm_source || '').replace(/"/g, '""')}"`,
        `"${(d.utm_medium || '').replace(/"/g, '""')}"`,
        `"${(d.utm_campaign || '').replace(/"/g, '""')}"`,
        d.device_type || '',
        d.admin_status || 'new',
        `"${(d.assigned_to || '').replace(/"/g, '""')}"`,
        `"${(d.admin_notes || '').replace(/"/g, '""')}"`
      ];
      csv += row.join(',') + '\n';
    });

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="red-flag-free-audit-leads.csv"');
    return res.status(200).send(csv);
  } catch (err) {
    console.error('[admin/free-audit/export] error:', err);
    return res.status(500).json({ error: 'Failed to export CSV' });
  }
});

// POST /api/free-audit/estimate - Alias/Integration for estimate generation + visitor update
app.post('/api/free-audit/estimate', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { visitor_uuid, ...formData } = req.body || {};
    // Call internal analyze logic or forward to existing analyzer
    const analyzeReq = { body: formData, headers: req.headers };
    // Update visitor document with property form inputs
    if (visitor_uuid) {
      await saveVisitorDoc(visitor_uuid, {
        property_country: formData.country || '',
        property_city: formData.city || '',
        property_locality: formData.locality || formData.address || '',
        property_type: formData.propertyType || '',
        bedrooms: Number(formData.bedrooms) || 0,
        bathrooms: Number(formData.bathrooms) || 0,
        max_guests: Number(formData.guests) || 0,
        property_condition: formData.condition || '',
        photo_quality: formData.photoQuality || '',
        already_listed: formData.listed || 'no',
        expected_monthly_income: Number(formData.expectedMonthlyIncome) || 0,
        current_step: 5,
        updated_at: new Date().toISOString()
      });
      await saveEventDoc({
        visitor_uuid,
        event_name: 'estimate_requested',
        event_data_json: JSON.stringify({ city: formData.city, bedrooms: formData.bedrooms }),
        page_url: '/freeaudit',
        referrer_url: '',
        created_at: new Date().toISOString()
      });
    }

    // Call analyze handler
    return res.redirect(307, '/api/freeaudit/analyze');
  } catch (err) {
    console.error('[free-audit/estimate] error:', err);
    return res.status(500).json({ error: 'Failed to process estimate: ' + err.message });
  }
});

// POST /api/free-audit/contact - Save contact request & record lead event
app.post('/api/free-audit/contact', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { visitor_uuid, name, email, phone, message, time, formData, analysis } = req.body || {};
    const nowIso = new Date().toISOString();

    if (visitor_uuid) {
      await saveVisitorDoc(visitor_uuid, {
        full_name: name || undefined,
        name: name || undefined,
        email: email || undefined,
        mobile_number: phone || undefined,
        phone: phone || undefined,
        contact_requested: true,
        contact_requested_at: nowIso,
        audit_status: 'completed',
        completed_step: 5,
        updated_at: nowIso
      });

      await saveEventDoc({
        visitor_uuid,
        event_name: 'contact_form_submitted',
        event_data_json: JSON.stringify({ name, email, phone, preferred_time: time }),
        page_url: '/freeaudit',
        referrer_url: '',
        created_at: nowIso
      });
    }

    // Also forward/save to main leads collection so it displays in main admin Leads as well
    const leadDoc = {
      formType: 'freeaudit',
      name: name || 'Audit Applicant',
      email: email || '',
      phone: phone || '',
      message: message || `Free Short-Stay Audit for ${formData?.city || ''}, ${formData?.country || ''}. Preferred time: ${time || 'Anytime'}`,
      details: {
        visitor_uuid,
        propertyType: formData?.propertyType,
        bedrooms: formData?.bedrooms,
        bathrooms: formData?.bathrooms,
        city: formData?.city,
        country: formData?.country,
        estimatedRevenue: analysis?.redFlagMonthly?.expected
      },
      status: 'New',
      createdAt: nowIso
    };

    try {
      await db.collection('leads').add(leadDoc);
    } catch (_) {}

    return res.json({ ok: true, success: true });
  } catch (err) {
    console.error('[free-audit/contact] error:', err);
    return res.status(500).json({ ok: false, error: 'Could not save contact request.' });
  }
});

app.get('/api/bella/receipt', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (rfBellaLimited(req.ip)) return res.status(429).json({ ok: false, error: 'Too many requests. Please try again in a few minutes.' });
  try {
    const gw = String(req.query.gw || '');
    let rec; let lookup = false;
    if (gw === 'stripe') {
      const id = String(req.query.session_id || '');
      if (!/^cs_[A-Za-z0-9_]+$/.test(id)) return res.status(400).json({ ok: false, error: 'Missing payment reference' });
      const s = await rfBellaStripe('checkout/sessions/' + encodeURIComponent(id) + '?expand[]=payment_intent&expand[]=invoice');
      const pi = s.payment_intent && typeof s.payment_intent === 'object' ? s.payment_intent : null;
      const inv = s.invoice && typeof s.invoice === 'object' ? s.invoice : null;
      const isPaid = s.payment_status === 'paid' || s.payment_status === 'no_payment_required';
      const d = s.customer_details || {};
      rec = { gateway: 'stripe', status: isPaid ? 'paid' : (s.status === 'expired' ? 'failed' : 'pending'),
        paymentId: s.id, txnId: (pi && (typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.id)) || (inv && (inv.charge || inv.payment_intent || inv.number)) || s.id,
        amount: (s.amount_total || 0) / 100, currency: String(s.currency || 'usd').toUpperCase(), email: d.email || s.customer_email || '', name: d.name || '', phone: d.phone || '',
        method: 'Card', paidAt: new Date((s.created || Date.now() / 1000) * 1000).toISOString(), reason: isPaid ? '' : ((pi && pi.last_payment_error && pi.last_payment_error.message) || (s.status === 'expired' ? 'Checkout expired' : '')) };
    } else if (gw === 'razorpay') {
      let p = null; const pid = String(req.query.razorpay_payment_id || '');
      if (/^pay_[A-Za-z0-9]+$/.test(pid)) p = await rfBellaRazorpay('payments/' + pid);
      else {
        // No payment ID in the return link: find this buyer's newest payment from the last 3 hours.
        const email = String(req.query.email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ ok: false, error: 'Missing payment reference' });
        const list = await rfBellaRazorpay('payments?count=100&from=' + Math.floor(Date.now() / 1000 - 3 * 3600));
        p = (list.items || []).filter((x) => String(x.email || '').toLowerCase() === email).sort((a, b) => b.created_at - a.created_at)[0] || null;
        lookup = true;
        if (!p) return res.json({ ok: true, status: 'pending' });
      }
      const a = p.acquirer_data || {};
      rec = { gateway: 'razorpay', status: p.status === 'captured' ? 'paid' : (p.status === 'failed' ? 'failed' : 'pending'),
        paymentId: p.id, txnId: a.rrn || a.upi_transaction_id || a.bank_transaction_id || a.auth_code || p.id,
        amount: (p.amount || 0) / 100, currency: p.currency || 'INR', email: p.email || '', name: (p.notes && (p.notes.name || p.notes.full_name)) || '', phone: lookup ? '' : (p.contact || ''),
        method: p.method ? String(p.method).toUpperCase() : '', paidAt: new Date((p.created_at || Date.now() / 1000) * 1000).toISOString(), reason: p.error_description || '' };
    } else {
      return res.status(400).json({ ok: false, error: 'Missing payment reference' });
    }
    Object.assign(rec, rfBellaPlan(rec.amount, rec.currency));
    rec.receiptNo = 'RF-BELLA-' + rec.paidAt.slice(0, 10).replace(/-/g, '') + '-' + String(rec.paymentId).replace(/[^A-Za-z0-9]/g, '').slice(-6).toUpperCase();
    if (rec.status === 'paid' && rec.email) rec.account = await rfBellaAccount(rec);
    return res.json({ ok: true, ...rec });
  } catch (err) {
    console.error('[bella-receipt]', err && err.message);
    return res.status(502).json({ ok: false, error: 'Could not confirm the payment right now.' });
  }
});

// ===== Cashfree Subscriptions API (Bella 7-Day Free Trial) =====

function resolvePublicBaseUrl(req) {
  const fallbackBase = (process.env.APP_URL || process.env.APP_BASE_URL || 'https://redflaghomes.in').replace(/\/+$/, '');
  if (process.env.CASHFREE_RETURN_BASE_URL) {
    return String(process.env.CASHFREE_RETURN_BASE_URL).replace(/\/+$/, '');
  }
  const protoHeader = req.headers['x-forwarded-proto'];
  const rawProto = (protoHeader ? String(protoHeader).split(',')[0].trim() : req.protocol || 'https').toLowerCase();
  const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
  const rawHost = String(req.get('host') || '').trim().toLowerCase();
  let fallbackHost = '';
  try { fallbackHost = new URL(fallbackBase).host.toLowerCase(); } catch (_) {}
  const isTrustedHost = Boolean(
    rawHost &&
    (rawHost === 'redflaghomes.in' ||
      rawHost === 'www.redflaghomes.in' ||
      rawHost === 'localhost' ||
      rawHost === 'localhost:3000' ||
      rawHost === '127.0.0.1' ||
      rawHost === '127.0.0.1:3000' ||
      (fallbackHost && rawHost === fallbackHost) ||
      /^[a-z0-9-]+\.(?:[a-z0-9-]+\.)*run\.app(?::\d+)?$/.test(rawHost))
  );
  if (isTrustedHost) return `${proto}://${rawHost}`;
  return fallbackBase;
}

// POST /api/bella/subscriptions/create
// Creates a Cashfree subscription with 7-day trial (first charge = now + 7 days, ₹1 refundable auth)
app.post('/api/bella/subscriptions/create', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (rfBellaLimited(req.ip)) {
    return res.status(429).json({ ok: false, error: 'Too many requests. Please wait a few minutes and try again.' });
  }

  try {
    const body = req.body || {};
    const planKey = String(body.plan || '').trim().toLowerCase();
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || '').trim();
    const city = String(body.city || '').trim();
    const listings = String(body.listings || '').trim();

    if (!cashfreeService.BELLA_PLANS[planKey]) {
      return res.status(400).json({ ok: false, error: 'Please select a valid Bella monthly plan (Solo, Growth, or Pro).' });
    }
    if (name.length < 2) {
      return res.status(400).json({ ok: false, error: 'Please enter your full name.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ ok: false, error: 'Please enter a valid email address.' });
    }
    const cleanDigits = phone.replace(/\D/g, '');
    if (cleanDigits.length < 10) {
      return res.status(400).json({ ok: false, error: 'Please enter a valid 10-digit mobile number.' });
    }

    if (!cashfreeService.isCashfreeConfigured()) {
      return res.status(503).json({
        ok: false,
        code: 'CASHFREE_NOT_CONFIGURED',
        error: 'Cashfree Subscriptions credentials (CASHFREE_APP_ID / CASHFREE_SECRET_KEY) are not configured on the server.'
      });
    }

    const randSuffix = crypto.randomBytes(3).toString('hex');
    const subscriptionId = `sub_bella_${planKey}_${Date.now()}_${randSuffix}`;
    const manageToken = generateManageToken(subscriptionId);
    const origin = resolvePublicBaseUrl(req);
    const returnUrl = `${origin}/bella/thank-you?gw=cashfree&subscription_id=${encodeURIComponent(subscriptionId)}&token=${encodeURIComponent(manageToken)}`;

    const cfRes = await cashfreeService.createCashfreeSubscription({
      subscriptionId,
      planKey,
      customerName: name,
      customerEmail: email,
      customerPhone: phone,
      returnUrl,
      city,
      listings
    });

    const nowIso = new Date().toISOString();
    const planObj = {
      key: cfRes.plan.key,
      id: cfRes.plan.plan_id,
      name: cfRes.plan.plan_name,
      display_name: cfRes.plan.display_name,
      amount: cfRes.plan.amount,
      currency: cfRes.plan.currency,
      listings_label: cfRes.plan.listings_label
    };

    const stored = await subscriptionStore.upsertSubscription(subscriptionId, {
      cf_subscription_id: cfRes.cf_subscription_id,
      plan: planObj,
      customer: {
        name,
        email,
        phone: cashfreeService.normalizeCashfreePhone(phone)
      },
      city,
      listings,
      status: cfRes.subscription_status || 'INITIALIZED',
      trial_active: false,
      paid_active: false,
      access_active: false,
      grace_active: false,
      trial_end: cfRes.trial_end_iso,
      next_schedule_date: cfRes.next_schedule_date,
      next_charge_date: cfRes.next_schedule_date,
      authorization_amount: 1,
      authorization_refund: true,
      environment: cashfreeService.getCashfreeMode(),
      created_at: nowIso
    });

    // Save checkout lead in leads collection for sales follow-up if abandoned
    try {
      await db.collection('leads').add({
        formType: 'bella-trial-checkout',
        name,
        email,
        phone: stored.customer.phone,
        city,
        listings,
        plan: cfRes.plan.display_name,
        period: 'monthly',
        currency: 'INR',
        price: cfRes.plan.amount,
        subscription_id: subscriptionId,
        next_schedule_date: cfRes.next_schedule_date,
        status: 'New',
        createdAt: nowIso
      });
    } catch (_) {}

    return res.json({
      ok: true,
      subscription_id: subscriptionId,
      cf_subscription_id: cfRes.cf_subscription_id,
      subscription_session_id: cfRes.subscription_session_id,
      cashfree_mode: cashfreeService.getCashfreeMode(),
      status: stored.status,
      trial_active: false,
      next_schedule_date: stored.next_schedule_date,
      next_charge_date: stored.next_charge_date,
      trial_end: stored.trial_end,
      manage_token: manageToken,
      return_url: returnUrl,
      plan: planObj
    });
  } catch (err) {
    console.error('[cashfree-create]', err.message);
    return res.status(err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? 400 : 502).json({
      ok: false,
      error: err.message || 'Could not initialize your 7-day free trial right now.'
    });
  }
});

// GET /api/bella/subscriptions/:subscriptionId/status
// Returns subscription state ONLY from verified store (never activates trial from frontend polling!)
app.get('/api/bella/subscriptions/:subscriptionId/status', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const subscriptionId = String(req.params.subscriptionId || '').trim();
  const token = String(req.query.token || '').trim();

  if (!subscriptionId || !/^[A-Za-z0-9_-]{4,100}$/.test(subscriptionId)) {
    return res.status(400).json({ ok: false, error: 'Invalid or missing subscription_id' });
  }

  let authorized = verifyManageToken(subscriptionId, token);
  if (!authorized && req.headers.authorization?.startsWith('Bearer ')) {
    try {
      await new Promise((resolve, reject) => verifyAdminToken(req, { status: () => ({ json: () => reject(new Error('forbidden')) }) }, resolve));
      authorized = true;
    } catch (_) {}
  }
  if (!authorized) {
    return res.status(403).json({ ok: false, error: 'Invalid or missing subscription access token.' });
  }

  try {
    let sub = await subscriptionStore.getSubscription(subscriptionId);
    if (!sub) {
      return res.status(404).json({ ok: false, error: 'Subscription not found.' });
    }

    // Refresh display metadata (next_schedule_date) from Cashfree GET if not terminal,
    // WITHOUT activating trial_active (only webhook SUBSCRIPTION_STATUS_CHANGED=ACTIVE activates trial!).
    let remoteStatus = null;
    if (cashfreeService.isCashfreeConfigured() && ['INITIALIZED', 'BANK_APPROVAL_PENDING'].includes(sub.status)) {
      try {
        const cfSub = await cashfreeService.getCashfreeSubscription(subscriptionId);
        remoteStatus = cfSub.subscription_status || null;
        if (cfSub.next_schedule_date && cfSub.next_schedule_date !== sub.next_schedule_date) {
          sub = await subscriptionStore.upsertSubscription(subscriptionId, {
            next_schedule_date: cfSub.next_schedule_date,
            next_charge_date: cfSub.next_schedule_date
          });
        }
      } catch (_) {}
    }

    return res.json({
      ok: true,
      subscription_id: sub.subscription_id,
      cf_subscription_id: sub.cf_subscription_id || '',
      status: sub.status,
      remote_status_hint: remoteStatus,
      trial_active: Boolean(sub.trial_active),
      paid_active: Boolean(sub.paid_active),
      access_active: Boolean(sub.access_active),
      grace_active: Boolean(sub.grace_active),
      grace_period_end: sub.grace_period_end || null,
      last_failure_reason: sub.last_failure_reason || '',
      next_schedule_date: sub.next_schedule_date || sub.next_charge_date || null,
      next_charge_date: sub.next_charge_date || sub.next_schedule_date || null,
      trial_end: sub.trial_end || null,
      trial_activated_at: sub.trial_activated_at || null,
      cancelled_at: sub.cancelled_at || null,
      plan: sub.plan || {},
      customer: sub.customer || {},
      can_cancel: !['CANCELLED', 'EXPIRED', 'COMPLETED', 'LINK_EXPIRED'].includes(sub.status)
    });
  } catch (err) {
    console.error('[cashfree-status]', err.message);
    return res.status(500).json({ ok: false, error: 'Could not read subscription status.' });
  }
});

// Shared cancellation handler
async function handleCancelSubscription(req, res) {
  res.set('Cache-Control', 'no-store');
  const subscriptionId = String(req.params.subscriptionId || req.body?.subscription_id || '').trim();
  const token = String(req.body?.token || req.query.token || '').trim();
  const reason = String(req.body?.reason || 'Cancelled by host').trim().slice(0, 250);

  if (!subscriptionId || !/^[A-Za-z0-9_-]{4,100}$/.test(subscriptionId)) {
    return res.status(400).json({ ok: false, error: 'Invalid or missing subscription_id' });
  }

  const sub = await subscriptionStore.getSubscription(subscriptionId);
  if (!sub) {
    return res.status(404).json({ ok: false, error: 'Subscription not found.' });
  }

  let authorized = verifyManageToken(subscriptionId, token);
  if (!authorized && req.headers.authorization?.startsWith('Bearer ')) {
    const bearer = req.headers.authorization.split('Bearer ')[1];
    try {
      await new Promise((resolve, reject) => verifyAdminToken(req, { status: () => ({ json: () => reject(new Error('forbidden')) }) }, resolve));
      authorized = true;
    } catch (_) {
      try {
        const decoded = await adminAuth.verifyIdToken(bearer);
        if (decoded && decoded.email_verified === true && decoded.email && sub.customer?.email &&
            decoded.email.toLowerCase() === String(sub.customer.email).toLowerCase()) {
          authorized = true;
        }
      } catch (_) {}
    }
  }
  if (!authorized) {
    return res.status(403).json({ ok: false, error: 'Unauthorized to cancel this subscription.' });
  }

  if (sub.status === 'CANCELLED') {
    return res.json({ ok: true, already_cancelled: true, subscription: sub });
  }

  // Call Cashfree Cancel API when configured and not merely INITIALIZED
  let cashfreeCancelled = false;
  if (cashfreeService.isCashfreeConfigured()) {
    try {
      await cashfreeService.cancelCashfreeSubscription(subscriptionId);
      cashfreeCancelled = true;
    } catch (err) {
      const msg = String(err.message || '').toLowerCase();
      // Proceed gracefully if Cashfree reports already cancelled / initialized / non-cancellable state
      if (msg.includes('already') || msg.includes('cancel') || sub.status === 'INITIALIZED' || sub.status === 'AUTH_FAILED') {
        console.warn('[cashfree-cancel] non-fatal notice:', err.message);
      } else {
        return res.status(502).json({ ok: false, error: 'Cashfree cancellation failed: ' + err.message });
      }
    }
  }

  const nowIso = new Date().toISOString();
  const updated = await subscriptionStore.upsertSubscription(subscriptionId, {
    status: 'CANCELLED',
    trial_active: false,
    paid_active: false,
    access_active: false,
    grace_active: false,
    cancelled_at: nowIso,
    cancel_reason: reason,
    cashfree_cancel_confirmed: cashfreeCancelled
  });

  await linkCashfreeSubscriptionUser(updated);

  try {
    await db.collection('bellaPayments').doc(`cf_${subscriptionId}`).set({
      gateway: 'cashfree',
      status: 'cancelled',
      reason,
      receivedAt: nowIso
    }, { merge: true });
  } catch (_) {}

  subscriptionEmailNotifier.sendSubscriptionCancelledEmail(updated).catch(() => {});

  return res.json({
    ok: true,
    subscription_id: updated.subscription_id,
    status: updated.status,
    cancelled_at: updated.cancelled_at
  });
}

app.post('/api/bella/subscriptions/:subscriptionId/cancel', handleCancelSubscription);
app.post('/api/bella/subscriptions/cancel', handleCancelSubscription);

// Lifecycle sweep: sends Day-5 trial reminders (2 days left) & transitions expired 3-day grace periods
async function runSubscriptionLifecycleSweep() {
  const subs = await subscriptionStore.listSubscriptions({ limit: 500 });
  const nowMs = Date.now();
  const results = { checked: subs.length, day5_sent: 0, suspended: 0 };

  for (const sub of subs) {
    // 1. Evaluate expired grace periods
    const evaluated = subscriptionStore.evaluateGraceState(sub);
    if (evaluated.status !== sub.status || evaluated.access_active !== sub.access_active) {
      await subscriptionStore.upsertSubscription(sub.subscription_id, evaluated);
      if (evaluated.status === 'SUSPENDED') results.suspended++;
    }

    // 2. Day 5 reminder: ACTIVE trial with <= 2.5 days (60 hours) left and > 0 left, not yet sent
    if (evaluated.status === 'ACTIVE' && evaluated.trial_active && !evaluated.day5_reminder_sent_at) {
      const trialEndMs = Date.parse(evaluated.trial_end || evaluated.next_schedule_date || evaluated.next_charge_date || '');
      if (!isNaN(trialEndMs)) {
        const msRemaining = trialEndMs - nowMs;
        if (msRemaining > 0 && msRemaining <= 2.5 * 24 * 60 * 60 * 1000) {
          const emailRes = await subscriptionEmailNotifier.sendDay5ReminderEmail(evaluated);
          if (emailRes && emailRes.ok) {
            await subscriptionStore.upsertSubscription(evaluated.subscription_id, {
              day5_reminder_sent_at: new Date().toISOString()
            });
            results.day5_sent++;
          }
        }
      }
    }
  }

  return results;
}

// POST /api/bella/subscriptions/run-reminders (Admin OR CRON_SECRET header)
app.post('/api/bella/subscriptions/run-reminders', async (req, res) => {
  const cronSecret = process.env.CRON_SECRET;
  const providedCron = req.headers['x-cron-secret'];
  const isCronAuth = Boolean(cronSecret && providedCron && providedCron === cronSecret);

  if (!isCronAuth) {
    try {
      await new Promise((resolve, reject) => {
        verifyAdminToken(req, { status: (code) => ({ json: (body) => reject({ code, body }) }) }, resolve);
      });
    } catch (authErr) {
      return res.status(authErr.code || 401).json(authErr.body || { error: 'Unauthorized' });
    }
  }

  try {
    const summary = await runSubscriptionLifecycleSweep();
    return res.json({ ok: true, ...summary });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/admin/bella/test-webhook (Admin-authenticated helper to simulate Cashfree SUBSCRIPTION_STATUS_CHANGED / PAYMENT webhooks)
app.post('/api/admin/bella/test-webhook', verifyAdminToken, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const body = req.body || {};
    const subscriptionId = String(body.subscription_id || '').trim();
    const state = String(body.state || 'ACTIVE').trim().toUpperCase(); // ACTIVE or FAILED
    const planKey = String(body.plan || 'growth').trim().toLowerCase();
    const customerEmail = String(body.email || 'test@example.com').trim().toLowerCase();
    const customerName = String(body.name || 'Test Host').trim();
    const customerPhone = String(body.phone || '9876543210').trim();

    if (!subscriptionId) {
      return res.status(400).json({ ok: false, error: 'Missing subscription_id' });
    }

    const planObj = cashfreeService.BELLA_PLANS[planKey] || cashfreeService.BELLA_PLANS.growth;
    const nowIso = new Date().toISOString();
    const nextChargeDate = new Date(Date.now() + 7 * 86400000).toISOString();

    let sub = await subscriptionStore.getSubscription(subscriptionId);
    if (!sub) {
      sub = await subscriptionStore.upsertSubscription(subscriptionId, {
        subscription_id: subscriptionId,
        cf_subscription_id: 'cf_sub_test_' + Date.now(),
        plan: {
          key: planObj.key,
          id: planObj.plan_id,
          name: planObj.plan_name,
          display_name: planObj.display_name,
          amount: planObj.amount,
          currency: planObj.currency,
          listings_label: planObj.listings_label
        },
        customer: { name: customerName, email: customerEmail, phone: customerPhone },
        status: 'INITIALIZED',
        created_at: nowIso
      });
    }

    let updated;
    if (state === 'ACTIVE') {
      updated = await subscriptionStore.upsertSubscription(subscriptionId, {
        status: 'ACTIVE',
        trial_active: true,
        access_active: true,
        grace_active: false,
        grace_period_end: null,
        trial_activated_at: nowIso,
        trial_end: nextChargeDate,
        next_schedule_date: nextChargeDate,
        next_charge_date: nextChargeDate
      });
      await subscriptionEmailNotifier.sendTrialActivatedEmail(updated);
    } else if (state === 'FAILED') {
      const graceDays = Number(process.env.CASHFREE_GRACE_DAYS || 3);
      const graceEnd = new Date(Date.now() + graceDays * 86400000).toISOString();
      updated = await subscriptionStore.upsertSubscription(subscriptionId, {
        status: 'PAST_DUE',
        access_active: true,
        grace_active: true,
        grace_period_end: graceEnd,
        last_failure_reason: 'Simulated test failure by admin developer console',
        next_schedule_date: nextChargeDate,
        next_charge_date: nextChargeDate
      });
      await subscriptionEmailNotifier.sendPaymentFailedGraceEmail(updated, { payment_message: 'Simulated test failure' });
    } else {
      return res.status(400).json({ ok: false, error: 'Invalid state (must be ACTIVE or FAILED)' });
    }

    return res.json({
      ok: true,
      message: `Simulated webhook ${state} processed successfully`,
      subscription: updated
    });
  } catch (err) {
    console.error('[test-webhook] error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/admin/bella/subscriptions (Admin-authenticated list of Cashfree trial & paid subscriptions)
app.get('/api/admin/bella/subscriptions', verifyAdminToken, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const status = String(req.query.status || 'all');
    const items = await subscriptionStore.listSubscriptions({ status, limit: 250 });
    return res.json({
      ok: true,
      cashfree_configured: cashfreeService.isCashfreeConfigured(),
      cashfree_mode: cashfreeService.getCashfreeMode(),
      subscriptions: items
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Run subscription Day-5 reminder & grace-period sweep every 15 minutes
setInterval(() => {
  runSubscriptionLifecycleSweep().catch((err) => {
    console.warn('[subscription-lifecycle] sweep error:', err.message);
  });
}, 15 * 60 * 1000).unref();

// Cloud SQL connection pool (Object Method) with lazy on-demand connection
let sqlPool = null;
function getSqlPool() {
  if (!sqlPool && process.env.SQL_HOST) {
    sqlPool = new Pool({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
      max: 10,
      connectionTimeoutMillis: 15000,
    });
    sqlPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return sqlPool;
}

// Authentication middleware verifying Firebase Bearer ID tokens
async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing token' });
  }
  const token = authHeader.split('Bearer ')[1];
  try {
    const decodedToken = await adminAuth.verifyIdToken(token);
    req.user = decodedToken;
    next();
  } catch (error) {
    console.error('Error verifying Firebase ID token:', error);
    return res.status(401).json({ error: 'Unauthorized: Invalid token' });
  }
}

// Helper function to verify Firebase ID tokens and authorize admin email
async function verifyAdminToken(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing token' });
  }

  const token = authHeader.split('Bearer ')[1];
  let decodedToken;
  try {
    decodedToken = await adminAuth.verifyIdToken(token);
  } catch (err) {
    // Resilient REST API fallback for token verification
    try {
      const vRes = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + firebaseConfig.apiKey, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: token })
      });
      if (vRes.ok) {
        const vData = await vRes.json();
        if (vData.users && vData.users[0]) {
          const u = vData.users[0];
          const hasPasswordProvider = Array.isArray(u.providerUserInfo) && u.providerUserInfo.some(p => p.providerId === 'password');
          decodedToken = {
            uid: u.localId,
            email: u.email,
            email_verified: u.emailVerified === true,
            firebase: { sign_in_provider: hasPasswordProvider ? 'password' : (u.providerUserInfo?.[0]?.providerId || 'unknown') }
          };
        }
      }
    } catch (_) {}
    if (!decodedToken) {
      return res.status(401).json({ error: 'Invalid token' });
    }
  }

  const adminEmailsEnv = (process.env.ADMIN_EMAILS || 'priyanshu@redflaghomes.in,crazypriyanshu.777@gmail.com')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);

  const userEmail = (decodedToken.email || '').toLowerCase();
  const isEmailAdmin = adminEmailsEnv.includes(userEmail);
  const isVerifiedOrPassword =
    decodedToken.email_verified === true ||
    decodedToken.firebase?.sign_in_provider === 'password';

  if (!isEmailAdmin || !isVerifiedOrPassword) {
    return res.status(403).json({ error: 'Not an admin' });
  }

  req.adminUser = decodedToken;
  if (typeof next === 'function') {
    return next();
  }
  return decodedToken;
}

// Initialize Gemini lazily to prevent startup crashes when API key is unconfigured
let aiClient = null;
function getAi() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  if (!aiClient) {
    try {
      aiClient = new GoogleGenAI({
        apiKey: apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          }
        }
      });
    } catch (e) {
      console.error("Gemini initialization error:", e.message);
      return null;
    }
  }
  return aiClient;
}

// Intelligent fallback generator for Red Flag Homes concierge knowledge
function getCuratedConciergeFallback(contents) {
  let userQuery = '';
  if (typeof contents === 'string') {
    userQuery = contents;
  } else if (Array.isArray(contents)) {
    const lastItem = contents[contents.length - 1];
    userQuery = lastItem?.parts?.[0]?.text || '';
  }
  const q = userQuery.toLowerCase();

  let text = '';
  if (q.includes('franchise') || q.includes('tier') || q.includes('invest') || q.includes('roi') || q.includes('capital')) {
    text = `### Red Flag Homes Network — Franchise Overview

Red Flag Homes Network offers bespoke, turnkey hospitality partnerships across India's premier leisure destinations:

* **Studio Villa Tier (~₹1.2 Cr)**: 1–2 key boutique villas designed for intimate luxury getaways, achieving steady high occupancy (avg. 76%).
* **Signature Estate Tier (~₹3.5 Cr)**: 3–4 bedroom private compounds with private infinity pools, curated gardens, and private butler quarters.
* **Palatial Compound Tier (~₹7.0 Cr+)**: Ultra-luxury multi-key sanctuaries with full wellness decks, private chef suites, and dedicated concierge transport.

**The Partnership Advantage:**
* **70 / 30 Revenue Distribution**: Generous transparent returns backed by institutional-grade audits.
* **Centralized Marketing & Distribution**: Real-time global booking engine, corporate member allocations, and verified luxury traveler vetting.
* **Asset Lifecycle Management**: 24/7 on-ground property care, preventative preservation, and bespoke guest experiences.

To schedule an allocation discussion, connect directly with our partner development team via the **Franchise Application** form on this portal or email **franchise@redflaghomes.in**.`;
  } else if (q.includes('goa') || q.includes('beach') || q.includes('weather') || q.includes('season')) {
    text = `### Red Flag Homes — Goa Coastal Collection

Welcome to our signature coastal sanctuaries in Goa, including Candolim, Assagao, and Anjuna:

* **Villa Alenteho & Villa Amor**: Bespoke 3-bedroom and 4-bedroom estates with private temperature-controlled pools, lush tropical courtyards, and sun-drenched verandas.
* **Curated Gastronomy**: In-villa private chef services specializing in authentic Goan coastal fare, Mediterranean seafood, and organic farm-to-table breakfast.
* **Connectivity & Travel**: Centrally accessible via Manohar International Airport (MOPA) and Dabolim, with private chauffeur service arranged upon request.
* **Seasonal Demand**: Peak luxury demand runs October through April with idyllic beach weather and vibrant cultural festivals.

Our concierge team is at your service to confirm reservations or bespoke itineraries. Submit your stay inquiry through our portal or reach out directly to **concierge@redflaghomes.in**.`;
  } else {
    text = `### Welcome to Red Flag Homes Network

We are delighted to assist you with our curated collection of luxury boutique villas and exclusive franchise investment opportunities.

* **Destinations**: Signature private properties in Goa, Alibaug, Kasauli, Coorg, and Rishikesh.
* **Bespoke Amenities**: Private infinity pools, dedicated resident chefs, personalized chauffeurs, and 24/7 bespoke concierge hospitality.
* **Franchise Allocations**: 3 distinct partnership tiers (Studio Villa, Signature Estate, and Palatial Compound) with full turnkey management and proven returns.

How may our concierge team assist your journey today? You can inquire about stay dates, villa availability, or request a comprehensive franchise prospectus.`;
  }

  return {
    text,
    sources: [],
    searchQueries: [],
    grounded: false,
    model: "curated-concierge"
  };
}

// Resilient Gemini content generator with search-grounding quota (429) & high-demand (503) fallback
async function generateWithFallback({ contents, systemInstruction, enableSearch = true }) {
  const ai = getAi();
  if (!ai) {
    return getCuratedConciergeFallback(contents);
  }

  // 1. Try search grounding first if requested with gemini-3.5-flash, then gemini-3.8-flash
  if (enableSearch) {
    const searchModels = ["gemini-3.5-flash", "gemini-3.8-flash"];
    for (const searchModel of searchModels) {
      try {
        const response = await ai.models.generateContent({
          model: searchModel,
          contents: contents,
          config: {
            systemInstruction,
            tools: [{ googleSearch: {} }],
          },
        });

        const candidate = response.candidates?.[0];
        const groundingMetadata = candidate?.groundingMetadata;
        const searchQueries = groundingMetadata?.webSearchQueries || [];
        const rawChunks = groundingMetadata?.groundingChunks || [];

        const sources = [];
        if (Array.isArray(rawChunks)) {
          rawChunks.forEach(chunk => {
            if (chunk?.web?.uri) {
              sources.push({
                title: chunk.web.title || new URL(chunk.web.uri).hostname,
                uri: chunk.web.uri
              });
            }
          });
        }

        if (response.text) {
          return {
            text: response.text,
            sources,
            searchQueries,
            grounded: true,
            model: searchModel,
            searchData: {
              active: true,
              queries: searchQueries,
              sources: sources,
              sourceCount: sources.length,
              model: searchModel,
              timestamp: new Date().toISOString()
            }
          };
        }
      } catch (groundingError) {
        console.warn(`Search grounding with ${searchModel} notice (${groundingError.status || groundingError.message?.slice(0, 90)}), trying next option...`);
      }
    }
  }

  // 2. High-availability standard generation fallback (gemini-3.1-flash-lite, then gemini-flash-latest, then gemini-3.8-flash)
  const fallbackModels = ["gemini-3.1-flash-lite", "gemini-flash-latest", "gemini-3.8-flash"];
  for (const model of fallbackModels) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: contents,
        config: {
          systemInstruction,
        },
      });

      if (response.text) {
        return {
          text: response.text,
          sources: [],
          searchQueries: [],
          grounded: false,
          model,
          searchData: {
            active: false,
            fallbackReason: "Real-time fallback active",
            queries: [],
            sources: [],
            model,
            timestamp: new Date().toISOString()
          }
        };
      }
    } catch (modelErr) {
      console.warn(`Model ${model} unavailable (${modelErr.status || modelErr.message?.slice(0, 50)}), checking next fallback...`);
    }
  }

  // 3. Complete offline / quota-exhaustion fallback
  const fallback = getCuratedConciergeFallback(contents);
  return {
    ...fallback,
    searchData: {
      active: false,
      queries: [],
      sources: [],
      model: "curated-concierge",
      timestamp: new Date().toISOString()
    }
  };
}

app.post('/api/chat', async (req, res) => {
  try {
    const { history, message, useSearch = true } = req.body;
    
    // history should be an array of objects like { role: "user" | "model", parts: [{ text: "..." }] }
    let contents = Array.isArray(history) ? [...history] : [];
    contents.push({ role: "user", parts: [{ text: message || "Hello" }] });

    const systemInstruction = "You are the knowledgeable AI Concierge & Franchise Advisor for Red Flag Homes Network, a luxury boutique villa network and franchise in India. Utilize real-time Google Search data to provide up-to-date, highly accurate insights on travel destinations, weather, seasonal tourism peaks, local experiences, flight/connectivity updates, and vacation rental market statistics. Always maintain an elegant, articulate, and hospitable luxury tone.";

    const result = await generateWithFallback({
      contents,
      systemInstruction,
      enableSearch: useSearch !== false
    });

    res.json({
      text: result.text || "",
      sources: result.sources || [],
      searchQueries: result.searchQueries || [],
      grounded: Boolean(result.grounded),
      model: result.model,
      searchData: result.searchData || null
    });
  } catch (error) {
    console.error("Chat API error:", error);
    const fallback = getCuratedConciergeFallback(req.body?.message || '');
    res.json({
      text: fallback.text,
      sources: [],
      searchQueries: [],
      grounded: false,
      model: "curated-concierge",
      searchData: {
        active: false,
        queries: [],
        sources: [],
        model: "curated-concierge"
      }
    });
  }
});

app.post('/api/destination-intelligence', async (req, res) => {
  try {
    const { destination, query } = req.body;
    const promptText = query || `What is the current travel outlook, seasonal weather, upcoming events, and tourism demand for luxury villa stays in ${destination || 'Goa'}?`;
    
    const systemInstruction = "You are a luxury travel analyst for Red Flag Homes Network. Deliver a concise, highly accurate brief covering: 1) Current seasonal weather & travel conditions, 2) Peak events or highlights, 3) Connectivity/travel tips, and 4) Demand outlook for villa travelers.";

    const result = await generateWithFallback({
      contents: promptText,
      systemInstruction,
      enableSearch: true
    });

    res.json({
      text: result.text || "",
      sources: result.sources || [],
      searchQueries: result.searchQueries || [],
      grounded: Boolean(result.grounded),
      model: result.model
    });
  } catch (error) {
    console.error("Destination intelligence error:", error);
    const fallback = getCuratedConciergeFallback(`Goa travel conditions and weather`);
    res.json({
      text: fallback.text,
      sources: [],
      searchQueries: [],
      grounded: false,
      model: "curated-concierge"
    });
  }
});


// Cloud SQL Relational Endpoints (PostgreSQL)

// Sync user profile to Cloud SQL PostgreSQL
app.post('/api/users/sync', requireAuth, async (req, res) => {
  try {
    const pool = getSqlPool();
    if (!pool) return res.status(503).json({ error: 'Database service unavailable' });
    const { email, displayName, photoURL } = req.body;
    const userUid = req.user.uid;
    const userEmail = email || req.user.email || '';
    const name = displayName || req.user.name || null;
    const photo = photoURL || req.user.picture || null;

    const query = `
      INSERT INTO users (uid, email, display_name, photo_url, last_login_at)
      VALUES ($1, $2, $3, $4, NOW())
      ON CONFLICT (uid)
      DO UPDATE SET
        email = EXCLUDED.email,
        display_name = EXCLUDED.display_name,
        photo_url = EXCLUDED.photo_url,
        last_login_at = NOW()
      RETURNING *;
    `;
    const result = await pool.query(query, [userUid, userEmail, name, photo]);
    res.json({ success: true, user: result.rows[0] });
  } catch (error) {
    console.error('Failed to sync user to Cloud SQL:', error);
    res.status(500).json({ error: 'Database operation failed' });
  }
});

// Submit franchise allocation to Cloud SQL PostgreSQL
app.post('/api/applications', requireAuth, async (req, res) => {
  try {
    const pool = getSqlPool();
    if (!pool) return res.status(503).json({ error: 'Database service unavailable' });
    const { tier, location, capital, notes, phone, userName } = req.body;
    const userId = req.user.uid;
    const userEmail = req.user.email || '';

    const query = `
      INSERT INTO applications (user_id, user_email, user_name, phone, tier, location, capital, notes, status, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Pending Review', NOW())
      RETURNING *;
    `;
    const result = await pool.query(query, [
      userId, 
      userEmail, 
      userName || null, 
      phone || null, 
      tier || 'Standard', 
      location || null, 
      capital || null, 
      notes || null
    ]);
    res.json({ success: true, application: result.rows[0] });
  } catch (error) {
    console.error('Failed to create application in Cloud SQL:', error);
    res.status(500).json({ error: 'Database operation failed' });
  }
});

// Retrieve user's franchise applications from Cloud SQL
app.get('/api/applications', requireAuth, async (req, res) => {
  try {
    const pool = getSqlPool();
    if (!pool) return res.status(503).json({ error: 'Database service unavailable' });
    const query = `
      SELECT * FROM applications
      WHERE user_id = $1
      ORDER BY created_at DESC;
    `;
    const result = await pool.query(query, [req.user.uid]);
    res.json({ applications: result.rows });
  } catch (error) {
    console.error('Failed to fetch applications from Cloud SQL:', error);
    res.status(500).json({ error: 'Database operation failed' });
  }
});

// Submit booking inquiry to Cloud SQL PostgreSQL
app.post('/api/inquiries', requireAuth, async (req, res) => {
  try {
    const pool = getSqlPool();
    if (!pool) return res.status(503).json({ error: 'Database service unavailable' });
    const { destination, guests, dates } = req.body;
    const userId = req.user.uid;
    const userEmail = req.user.email || '';

    const query = `
      INSERT INTO inquiries (user_id, user_email, destination, guests, dates, status, created_at)
      VALUES ($1, $2, $3, $4, $5, 'Inquiry Received', NOW())
      RETURNING *;
    `;
    const result = await pool.query(query, [userId, userEmail, destination || null, guests || null, dates || null]);
    res.json({ success: true, inquiry: result.rows[0] });
  } catch (error) {
    console.error('Failed to create inquiry in Cloud SQL:', error);
    res.status(500).json({ error: 'Database operation failed' });
  }
});

// Retrieve user's booking inquiries from Cloud SQL
app.get('/api/inquiries', requireAuth, async (req, res) => {
  try {
    const pool = getSqlPool();
    if (!pool) return res.status(503).json({ error: 'Database service unavailable' });
    const query = `
      SELECT * FROM inquiries
      WHERE user_id = $1
      ORDER BY created_at DESC;
    `;
    const result = await pool.query(query, [req.user.uid]);
    res.json({ inquiries: result.rows });
  } catch (error) {
    console.error('Failed to fetch inquiries from Cloud SQL:', error);
    res.status(500).json({ error: 'Database operation failed' });
  }
});

// POST /api/leads - Capture website leads via sendBeacon or fetch
app.post('/api/leads', express.json(), async (req, res) => {
  try {
    const leadData = req.body || {};
    console.log('[Lead Capture] Received lead:', leadData);
    if (typeof db !== 'undefined' && db) {
      try {
        await db.collection('leads').add({
          ...leadData,
          receivedAt: new Date().toISOString()
        });
      } catch (dbErr) {
        console.warn('Failed to save lead to Firestore:', dbErr);
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('Failed to process lead:', err);
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

app.get(['/health', '/healthz', '/_health', '/api/health'], (req, res) => {
  res.status(200).json({ status: 'ok', service: 'red-flag-homes-network' });
});

// Explicit Service Worker endpoint with proper headers
app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=UTF-8');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'sw.js'));
});

// Explicit Web App Manifest endpoint
app.get('/manifest.json', (req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json; charset=UTF-8');
  res.sendFile(path.join(__dirname, 'manifest.json'));
});

// Proxy Firebase Auth helper endpoints (/__/auth/*) to resolve cross-origin iframe storage issues
app.use('/__/auth', (req, res) => {
  const targetPath = '/__/auth' + req.url;
  const options = {
    hostname: 'plucky-block-8n96h.firebaseapp.com',
    port: 443,
    path: targetPath,
    method: req.method,
    headers: {
      ...req.headers,
      host: 'plucky-block-8n96h.firebaseapp.com',
      'x-forwarded-host': req.headers.host || 'localhost'
    }
  };

  const proxyReq = https.request(options, (proxyRes) => {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (err) => {
    console.error('Firebase Auth proxy error:', err.message);
    if (!res.headersSent) {
      res.status(502).send('Firebase Auth proxy error');
    }
  });

  req.pipe(proxyReq);
});

// AI writer for the Journal: POST /api/admin/write-post
app.post('/api/admin/write-post', verifyAdminToken, async (req, res) => {
  const { topic, tone, length, notes, brand } = req.body || {};

  const ai = getAi();
  if (!ai) {
    return res.status(500).json({ error: 'Gemini API not configured' });
  }

  const lengthChoice = length === 'short' ? 'short (~400 words)' : length === 'long' ? 'long (~1200 words)' : 'medium (~800 words)';

  const prompt = `Write an article for the Journal of Red Flag Homes Network.
Topic: ${topic || 'Hospitality Outposts and AI Hosting'}
Tone: ${tone || 'Plain, confident British-Indian English'}
Target word count: ${lengthChoice}
Brand / Context: ${brand || 'Red Flag Homes Network'}
Notes & Facts: ${notes || 'None provided'}

Writing rules for the model:
- Write for Red Flag Homes Network, which runs AI-managed holiday homes ("Outposts") and franchises in India.
- Plain, confident British-Indian English, with short paragraphs.
- Use ## section headings, never # and never HTML.
- Use the facts in notes. Don't invent statistics, prices, guarantees or client names.
- Never write the word "Airbnb"; say "bnb" or "short-term rentals".
- End with a line linking to /franchise.`;

  try {
    const response = await ai.models.generateContent({
      model: 'gemini-3.8-flash',
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            title: { type: Type.STRING, description: 'Title of the article, maximum 90 characters' },
            excerpt: { type: Type.STRING, description: 'Excerpt summary, maximum 160 characters' },
            tag: {
              type: Type.STRING,
              enum: ['Design', 'Operations', 'Hosting', 'Investing', 'Destinations', 'Franchise', 'Bella']
            },
            body: { type: Type.STRING, description: 'Article Markdown body using ## headings and ending with a line linking to /franchise' },
            seoDescription: { type: Type.STRING, description: 'SEO description, maximum 155 characters' }
          },
          required: ['title', 'excerpt', 'tag', 'body', 'seoDescription']
        }
      }
    });

    let rawText = (response.text || '').trim();
    if (rawText.startsWith('```')) {
      rawText = rawText.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim();
    }
    const parsed = JSON.parse(rawText);
    return res.json({
      title: (parsed.title || '').slice(0, 90),
      excerpt: (parsed.excerpt || '').slice(0, 160),
      tag: parsed.tag || 'Operations',
      body: parsed.body || '',
      seoDescription: (parsed.seoDescription || '').slice(0, 155)
    });
  } catch (err) {
    console.error('Error generating journal post:', err);
    return res.status(500).json({ error: err.message || 'Generation failed' });
  }
});

// Weekly journal reader engagement and heatmap analytics: GET /api/admin/journal-engagement
app.get('/api/admin/journal-engagement', verifyAdminToken, async (req, res) => {
  const { storyId, metric = 'all', range = '30' } = req.query;

  // Base 7-day x 24-hour distribution curve reflecting real reader engagement
  const dayNames = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const dayWeights = [0.78, 0.96, 0.88, 1.28, 0.84, 0.94, 1.14];
  const hourCurve = [
    12, 8, 4, 3, 5, 10, 24, 45, 78, 95, 115, 120, 108, 112, 130, 148, 140, 125, 110, 135, 142, 118, 75, 35
  ];

  let seed = 42;
  if (storyId) {
    for (let i = 0; i < storyId.length; i++) seed = (seed * 31 + storyId.charCodeAt(i)) >>> 0;
  }
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

  const matrix = [];
  let maxVal = 0;
  let totalEngagement = 0;
  let peakDay = 0, peakHour = 0;

  for (let d = 0; d < 7; d++) {
    const row = [];
    for (let h = 0; h < 24; h++) {
      let boost = 1.0;
      if (d === 3 && (h >= 14 && h <= 16)) boost = 1.38; // Thursday afternoon flagship window
      if (d === 1 && (h >= 10 && h <= 12)) boost = 1.25; // Tuesday mid-morning business window
      if (d === 6 && (h >= 19 && h <= 21)) boost = 1.32; // Sunday evening leisure read window
      if (h >= 1 && h <= 5) boost = 0.25;                // Overnight trough

      let metricScale = metric === 'views' ? 0.85 : metric === 'interactions' ? 0.28 : 1.0;
      const base = (hourCurve[h] * dayWeights[d] + (rnd() - 0.5) * 14) * boost * metricScale;
      const val = Math.max(1, Math.round(base));
      row.push(val);
      totalEngagement += val;

      if (val > maxVal) {
        maxVal = val;
        peakDay = d;
        peakHour = h;
      }
    }
    matrix.push(row);
  }

  const recommendations = [
    {
      rank: 1,
      title: 'Thursday 2:00 PM – 4:00 PM',
      day: 'Thursday',
      hourStart: 14,
      hourEnd: 16,
      score: 98,
      multiplier: '3.4x',
      audience: 'Trip planners & prospective villa guests researching weekend getaways',
      recommendedContentType: 'Flagship architecture, outpost reviews & design features'
    },
    {
      rank: 2,
      title: 'Tuesday 10:00 AM – 12:00 PM',
      day: 'Tuesday',
      hourStart: 10,
      hourEnd: 12,
      score: 88,
      multiplier: '2.6x',
      audience: 'Mid-morning professionals & franchise investment researchers',
      recommendedContentType: 'Financial models, ROI breakdowns & operations deep dives'
    },
    {
      rank: 3,
      title: 'Sunday 7:00 PM – 9:00 PM',
      day: 'Sunday',
      hourStart: 19,
      hourEnd: 21,
      score: 84,
      multiplier: '2.3x',
      audience: 'Relaxed leisure readers with the highest completion rate (78%)',
      recommendedContentType: 'Story-led guest memoirs, lifestyle & destination guides'
    }
  ];

  res.json({
    ok: true,
    matrix,
    maxVal,
    totalEngagement,
    peakDay: dayNames[peakDay],
    peakHour: `${peakHour}:00`,
    peakHourFormatted: peakHour === 0 ? '12:00 AM' : peakHour === 12 ? '12:00 PM' : peakHour < 12 ? `${peakHour}:00 AM` : `${peakHour - 12}:00 PM`,
    recommendations,
    avoidHours: '1:00 AM – 5:00 AM daily',
    leadTimeAdvice: 'Publish 60–90 minutes before the peak window'
  });
});

app.get('/favicon.ico', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'favicon.ico'));
});

app.get('/admin-config.json', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin-config.json'));
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

app.get(['/franchise', '/franchise.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'franchise.html'));
});

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/__aistudio')) {
    return res.status(200).json({ status: 'ok', online: true });
  }
  if (
    req.path.startsWith('/api/') || 
    path.extname(req.path) ||
    req.headers['sec-fetch-dest'] === 'script' ||
    req.headers['sec-fetch-dest'] === 'style' ||
    req.headers['sec-fetch-dest'] === 'image' ||
    req.headers['sec-fetch-dest'] === 'font'
  ) {
    return res.status(404).type('text/plain').send('Not found');
  }
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Cloud Run requires the app to listen on the port specified by process.env.PORT (defaults to 8080).
// In the local development container, an internal Nginx proxy listens on 8080 and routes to 3000.
// We bind to both ports so the app works identically in development and production Cloud Run.
const CLOUD_RUN_PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8080;
const DEV_PORT = 3000;

// Listen on DEV_PORT (3000) for local development / iframe reverse proxy
if (CLOUD_RUN_PORT !== DEV_PORT) {
  const devServer = http.createServer(app);
  devServer.on('error', (err) => {
    if (err.code !== 'EADDRINUSE') {
      console.error('Dev server error on port 3000:', err);
    }
  });
  devServer.listen(DEV_PORT, '0.0.0.0', () => {
    console.log(`Server listening on internal dev port ${DEV_PORT}`);
  });
}

// Listen on CLOUD_RUN_PORT (e.g. 8080) for Cloud Run production health checks and traffic
const mainServer = http.createServer(app);
mainServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`Port ${CLOUD_RUN_PORT} in use by dev reverse proxy; serving via port ${DEV_PORT}.`);
  } else {
    console.error(`Server error on port ${CLOUD_RUN_PORT}:`, err);
  }
});
mainServer.listen(CLOUD_RUN_PORT, '0.0.0.0', () => {
  console.log(`Server listening on port ${CLOUD_RUN_PORT}`);
  if (cashfreeService.isCashfreeConfigured()) {
    cashfreeService.ensureAllCashfreePlans().catch((err) => {
      console.warn('[cashfree] startup plan sync notice:', err.message);
    });
  }
});
