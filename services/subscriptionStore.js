const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
}
const STORE_FILE = path.join(DATA_DIR, 'bella_subscriptions_store.json');

// In-memory cryptographic fallback key if SESSION_SECRET / CASHFREE_SECRET_KEY are unset
const EPHEMERAL_HMAC_SECRET = crypto.randomBytes(32).toString('hex');

function getManageTokenSecret() {
  return process.env.SUBSCRIPTION_TOKEN_SECRET || process.env.CASHFREE_SECRET_KEY || process.env.SESSION_SECRET || EPHEMERAL_HMAC_SECRET;
}

function generateManageToken(subscriptionId) {
  return crypto
    .createHmac('sha256', getManageTokenSecret())
    .update(`manage:${String(subscriptionId || '')}`)
    .digest('hex');
}

function verifyManageToken(subscriptionId, providedToken) {
  if (!subscriptionId || !providedToken || typeof providedToken !== 'string') return false;
  const expected = generateManageToken(subscriptionId);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(providedToken.trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

class SubscriptionStore {
  constructor({ db, getSqlPool }) {
    this.db = db;
    this.getSqlPool = getSqlPool;
    this.state = {
      subscriptions: {},
      webhook_events: {},
      email_logs: []
    };
    this.loadLocal();
  }

  loadLocal() {
    try {
      if (fs.existsSync(STORE_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          this.state.subscriptions = parsed.subscriptions || {};
          this.state.webhook_events = parsed.webhook_events || {};
          this.state.email_logs = Array.isArray(parsed.email_logs) ? parsed.email_logs : [];
        }
      }
    } catch (err) {
      console.warn('[SubscriptionStore] local load warning:', err.message);
    }
  }

  saveLocal() {
    try {
      fs.writeFileSync(STORE_FILE, JSON.stringify(this.state, null, 2), 'utf8');
    } catch (err) {
      console.warn('[SubscriptionStore] local save warning:', err.message);
    }
  }

  /**
   * Evaluates failed-payment grace period (3 days).
   * If a PAST_DUE subscription's grace_period_end has passed, marks it SUSPENDED with access_active = false.
   */
  evaluateGraceState(sub) {
    if (!sub) return sub;
    const nowMs = Date.now();
    const copy = { ...sub };

    if (copy.status === 'PAST_DUE' && copy.grace_period_end) {
      const graceEndMs = Date.parse(copy.grace_period_end);
      if (!isNaN(graceEndMs)) {
        if (nowMs <= graceEndMs) {
          copy.grace_active = true;
          copy.access_active = true;
        } else {
          copy.grace_active = false;
          copy.access_active = false;
          copy.status = 'SUSPENDED';
          copy.suspended_at = copy.suspended_at || new Date().toISOString();
        }
      }
    } else if (copy.status === 'ACTIVE') {
      copy.access_active = Boolean(copy.trial_active || copy.paid_active);
      copy.grace_active = false;
    } else if (['CANCELLED', 'CUSTOMER_CANCELLED', 'EXPIRED', 'LINK_EXPIRED', 'COMPLETED', 'SUSPENDED'].includes(copy.status)) {
      copy.access_active = false;
      copy.grace_active = false;
      copy.trial_active = false;
    }

    return copy;
  }

  async syncToFirestore(collectionName, docId, payload) {
    if (!this.db) return;
    try {
      await this.db.collection(collectionName).doc(docId).set(payload, { merge: true });
    } catch (err) {
      console.warn(`[SubscriptionStore] Firestore sync notice (${collectionName}/${docId}):`, err.message);
    }
  }

  async syncToPostgres(sub) {
    if (!this.getSqlPool) return;
    const pool = this.getSqlPool();
    if (!pool) return;
    try {
      await pool.query(`
        INSERT INTO bella_subscriptions (
          subscription_id, cf_subscription_id, plan_id, plan_name, plan_amount,
          customer_name, customer_email, customer_phone, trial_end, status,
          next_charge_date, grace_period_end, trial_active, access_active, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
        ON CONFLICT (subscription_id) DO UPDATE SET
          cf_subscription_id = EXCLUDED.cf_subscription_id,
          status = EXCLUDED.status,
          trial_end = EXCLUDED.trial_end,
          next_charge_date = EXCLUDED.next_charge_date,
          grace_period_end = EXCLUDED.grace_period_end,
          trial_active = EXCLUDED.trial_active,
          access_active = EXCLUDED.access_active,
          updated_at = NOW()
      `, [
        sub.subscription_id,
        sub.cf_subscription_id || '',
        sub.plan?.id || '',
        sub.plan?.name || '',
        Number(sub.plan?.amount || 0),
        sub.customer?.name || '',
        sub.customer?.email || '',
        sub.customer?.phone || '',
        sub.trial_end ? new Date(sub.trial_end) : null,
        sub.status || 'INITIALIZED',
        sub.next_charge_date ? new Date(sub.next_charge_date) : null,
        sub.grace_period_end ? new Date(sub.grace_period_end) : null,
        Boolean(sub.trial_active),
        Boolean(sub.access_active)
      ]);
    } catch (err) {
      // Optional PG mirror; ignore if table not pushed yet
      if (!String(err.message || '').includes('does not exist')) {
        console.warn('[SubscriptionStore] Postgres sync notice:', err.message);
      }
    }
  }

  async upsertSubscription(subscriptionId, patch) {
    const existing = this.state.subscriptions[subscriptionId] || {
      subscription_id: subscriptionId,
      created_at: new Date().toISOString()
    };

    const merged = this.evaluateGraceState({
      ...existing,
      ...patch,
      subscription_id: subscriptionId,
      customer: { ...(existing.customer || {}), ...(patch.customer || {}) },
      plan: { ...(existing.plan || {}), ...(patch.plan || {}) },
      updated_at: new Date().toISOString()
    });

    if (merged.customer?.email) {
      merged.customer_email = String(merged.customer.email).trim().toLowerCase();
    }

    this.state.subscriptions[subscriptionId] = merged;
    this.saveLocal();

    await this.syncToFirestore('bella_subscriptions', subscriptionId, merged);
    await this.syncToPostgres(merged);

    return merged;
  }

  async getSubscription(subscriptionId) {
    let sub = this.state.subscriptions[subscriptionId] || null;
    if (!sub && this.db) {
      try {
        const snap = await this.db.collection('bella_subscriptions').doc(subscriptionId).get();
        if (snap.exists) {
          sub = snap.data();
          this.state.subscriptions[subscriptionId] = sub;
          this.saveLocal();
        }
      } catch (err) {
        console.warn('[SubscriptionStore] Firestore get notice:', err.message);
      }
    }
    if (!sub) return null;
    const evaluated = this.evaluateGraceState(sub);
    if (evaluated.status !== sub.status || evaluated.access_active !== sub.access_active) {
      return await this.upsertSubscription(subscriptionId, evaluated);
    }
    return evaluated;
  }

  async listSubscriptions({ status, limit = 200 } = {}) {
    if (this.db) {
      try {
        const snap = await this.db.collection('bella_subscriptions').limit(500).get();
        snap.forEach((doc) => {
          const d = doc.data();
          if (d && d.subscription_id) {
            this.state.subscriptions[d.subscription_id] = {
              ...(this.state.subscriptions[d.subscription_id] || {}),
              ...d
            };
          }
        });
        this.saveLocal();
      } catch (err) {
        console.warn('[SubscriptionStore] Firestore list notice:', err.message);
      }
    }

    let items = Object.values(this.state.subscriptions).map((s) => this.evaluateGraceState(s));
    if (status && status !== 'all') {
      items = items.filter((s) => String(s.status || '').toUpperCase() === String(status).toUpperCase());
    }
    items.sort((a, b) => new Date(b.updated_at || b.created_at || 0) - new Date(a.updated_at || a.created_at || 0));
    return items.slice(0, Number(limit) || 200);
  }

  /**
   * Idempotency check & atomic claim for webhook events.
   * Checks local cache AND Firestore so duplicate retries from Cashfree never double-trigger side effects.
   */
  async claimWebhookEvent(eventKey, meta = {}) {
    if (this.state.webhook_events[eventKey]) {
      return { claimed: false, existing: this.state.webhook_events[eventKey] };
    }

    if (this.db) {
      try {
        const ref = this.db.collection('subscription_webhook_events').doc(eventKey);
        const snap = await ref.get();
        if (snap.exists) {
          this.state.webhook_events[eventKey] = snap.data();
          this.saveLocal();
          return { claimed: false, existing: snap.data() };
        }
      } catch (err) {
        console.warn('[SubscriptionStore] Firestore idempotency read notice:', err.message);
      }
    }

    const record = {
      event_key: eventKey,
      ...meta,
      status: 'processing',
      received_at: new Date().toISOString()
    };
    this.state.webhook_events[eventKey] = record;
    this.saveLocal();
    await this.syncToFirestore('subscription_webhook_events', eventKey, record);

    return { claimed: true, record };
  }

  async completeWebhookEvent(eventKey, status = 'processed', details = {}) {
    const existing = this.state.webhook_events[eventKey] || { event_key: eventKey };
    const updated = {
      ...existing,
      ...details,
      status,
      processed_at: new Date().toISOString()
    };
    this.state.webhook_events[eventKey] = updated;
    this.saveLocal();
    await this.syncToFirestore('subscription_webhook_events', eventKey, updated);
    return updated;
  }

  async logEmail(record) {
    const idx = this.state.email_logs.findIndex((e) => e.id === record.id);
    if (idx !== -1) {
      this.state.email_logs[idx] = { ...this.state.email_logs[idx], ...record, updated_at: new Date().toISOString() };
    } else {
      this.state.email_logs.unshift(record);
      if (this.state.email_logs.length > 1000) this.state.email_logs.length = 1000;
    }
    this.saveLocal();
    await this.syncToFirestore('subscription_email_logs', record.id, record);
    return record;
  }

  hasEmailBeenSent(idempotencyKey) {
    return this.state.email_logs.some(
      (e) => e.idempotency_key === idempotencyKey && (e.status === 'sent' || e.status === 'pending')
    );
  }
}

module.exports = {
  SubscriptionStore,
  generateManageToken,
  verifyManageToken
};
