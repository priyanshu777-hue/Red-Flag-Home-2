const nodemailer = require('nodemailer');

let Resend = null;
try {
  Resend = require('resend').Resend;
} catch (_) {}

const EMAIL_FROM = process.env.EMAIL_FROM || 'Bella by Red Flag Homes <hello@redflaghomes.in>';
const SUPPORT_EMAIL = 'hello@redflaghomes.in';
const APP_BASE_URL = (process.env.APP_BASE_URL || 'https://redflaghomes.in').replace(/\/+$/, '');
const RF_BELLA_IMG = 'https://cdn.jsdelivr.net/gh/priyanshu777-hue/red-flag-daily-use@87bfd22d27321db2eb471e9599e801e6721cf07b/bella-assets/';

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function formatIstDate(isoOrDate) {
  if (!isoOrDate) return 'After 7 days';
  const d = new Date(isoOrDate);
  if (isNaN(d.getTime())) return String(isoOrDate);
  try {
    return d.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short'
    }) + ' IST';
  } catch (_) {
    return d.toISOString();
  }
}

function formatInr(amount) {
  return '₹' + Number(amount || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

function layoutEmail({ preheader, badgeText, badgeBg, badgeColor, heading, intro, rowsHtml, ctaLabel, ctaUrl, secondaryNote }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${esc(heading)}</title>
</head>
<body style="margin:0;padding:0;background:#F6F1EC;font-family:Arial,Helvetica,sans-serif;color:#141217;">
  <div style="display:none;max-height:0;overflow:hidden;">${esc(preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F1EC;">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:20px;overflow:hidden;border:1px solid #EEE6DF;">
          <tr>
            <td style="padding:28px 28px 8px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td style="vertical-align:middle;">
                    <div style="font:700 26px/1 Arial,sans-serif;color:#0B0A0C;letter-spacing:-1px;">Bella<span style="color:#C8102E;">.</span></div>
                    <div style="font:400 13px Arial,sans-serif;color:#6B635A;margin-top:4px;">by Red Flag Homes</div>
                  </td>
                  <td align="right" style="vertical-align:middle;">
                    <img src="${RF_BELLA_IMG}bella-face-email.jpg" width="64" height="64" alt="Bella" style="display:block;border-radius:32px;border:3px solid #F6F1EC;">
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:12px 28px 4px;">
              <div style="display:inline-block;padding:5px 12px;border-radius:999px;background:${badgeBg};color:${badgeColor};font:700 12px Arial,sans-serif;">${esc(badgeText)}</div>
              <h1 style="margin:14px 0 8px;font:700 26px/1.2 Arial,sans-serif;color:#0B0A0C;">${esc(heading)}</h1>
              <p style="margin:0;font:400 15px/1.55 Arial,sans-serif;color:#6B635A;">${intro}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:18px 28px 8px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #EEE6DF;border-radius:14px;">
                <tr>
                  <td style="padding:14px 18px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                      ${rowsHtml}
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          ${ctaLabel && ctaUrl ? `
          <tr>
            <td align="center" style="padding:18px 28px 8px;">
              <a href="${esc(ctaUrl)}" style="display:inline-block;padding:13px 26px;border-radius:999px;background:#C8102E;color:#ffffff;font:700 15px Arial,sans-serif;text-decoration:none;">${esc(ctaLabel)}</a>
            </td>
          </tr>` : ''}
          ${secondaryNote ? `
          <tr>
            <td style="padding:8px 28px 16px;font:400 13px/1.55 Arial,sans-serif;color:#6B635A;text-align:center;">
              ${secondaryNote}
            </td>
          </tr>` : ''}
          <tr>
            <td style="padding:16px 28px 26px;border-top:1px solid #F3ECE5;font:400 12px/1.6 Arial,sans-serif;color:#6B635A;">
              Need help? WhatsApp <a href="https://wa.me/918881306632" style="color:#141217;">+91 88813 06632</a> or reply to <a href="mailto:${SUPPORT_EMAIL}" style="color:#141217;">${SUPPORT_EMAIL}</a>.<br>
              Red Flag Homes Network · <a href="${APP_BASE_URL}/terms" style="color:#6B635A;">Terms</a> · <a href="${APP_BASE_URL}/cancellation" style="color:#6B635A;">Cancellation</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function kvRow(label, valueHtml) {
  return `<tr>
    <td style="padding:6px 0;color:#6B635A;font-size:13px;width:155px;vertical-align:top;">${esc(label)}</td>
    <td style="padding:6px 0;color:#141217;font-size:14px;font-weight:600;word-break:break-word;">${valueHtml}</td>
  </tr>`;
}

class SubscriptionEmailNotifier {
  constructor({ store, generateManageToken }) {
    this.store = store;
    this.generateManageToken = generateManageToken;
  }

  manageUrl(subscriptionId) {
    const token = this.generateManageToken(subscriptionId);
    return `${APP_BASE_URL}/bella/thank-you?gw=cashfree&subscription_id=${encodeURIComponent(subscriptionId)}&token=${encodeURIComponent(token)}`;
  }

  async dispatchEmail({ to, subject, html, text }) {
    if (process.env.RESEND_API_KEY) {
      if (Resend) {
        const resend = new Resend(process.env.RESEND_API_KEY);
        const { data, error } = await resend.emails.send({
          from: EMAIL_FROM,
          to: [to],
          reply_to: SUPPORT_EMAIL,
          subject,
          html,
          text
        });
        if (error) throw new Error(error.message || JSON.stringify(error));
        return { provider: 'resend', messageId: data?.id || `res_${Date.now()}` };
      }
    }

    if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
      const transport = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 465),
        secure: Number(process.env.SMTP_PORT || 465) === 465,
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS
        }
      });
      const info = await transport.sendMail({
        from: { name: 'Bella by Red Flag Homes', address: process.env.SMTP_USER },
        replyTo: SUPPORT_EMAIL,
        to,
        subject,
        html,
        text
      });
      return { provider: 'smtp', messageId: info.messageId || `smtp_${Date.now()}` };
    }

    // Safe development simulation fallback when no mail provider secret is configured
    console.log(`[SubscriptionEmail SIMULATION] -> To: ${to} | Subject: ${subject}`);
    return { provider: 'simulation', messageId: `sim_${Date.now()}` };
  }

  async sendIdempotent({ subscriptionId, emailType, idempotencyKey, to, subject, html, text }) {
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      return { ok: false, skipped: true, reason: 'Invalid recipient email' };
    }
    if (this.store.hasEmailBeenSent(idempotencyKey)) {
      return { ok: true, duplicate: true };
    }

    const logId = `subem_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const record = {
      id: logId,
      subscription_id: subscriptionId,
      email_type: emailType,
      idempotency_key: idempotencyKey,
      to,
      subject,
      status: 'pending',
      created_at: new Date().toISOString()
    };
    await this.store.logEmail(record);

    try {
      const res = await this.dispatchEmail({ to, subject, html, text });
      await this.store.logEmail({
        ...record,
        status: 'sent',
        provider: res.provider,
        provider_message_id: res.messageId,
        sent_at: new Date().toISOString()
      });
      return { ok: true, status: 'sent', provider: res.provider, messageId: res.messageId };
    } catch (err) {
      await this.store.logEmail({
        ...record,
        status: 'failed',
        error_message: err.message
      });
      console.error(`[SubscriptionEmail] Failed (${emailType} -> ${to}):`, err.message);
      return { ok: false, error: err.message };
    }
  }

  async sendTrialActivatedEmail(sub) {
    const first = String(sub.customer?.name || '').trim().split(/\s+/)[0] || 'there';
    const firstCharge = formatIstDate(sub.next_schedule_date || sub.next_charge_date || sub.trial_end);
    const manageLink = this.manageUrl(sub.subscription_id);
    const planName = sub.plan?.name || 'Bella Monthly';
    const amountStr = formatInr(sub.plan?.amount || 999);

    const html = layoutEmail({
      preheader: `Your 7-day free trial for ${planName} is active. First charge on ${firstCharge}.`,
      badgeText: '✓ 7-Day Free Trial Active',
      badgeBg: '#E3F2EA',
      badgeColor: '#1D6B41',
      heading: `Welcome to Bella, ${first}.`,
      intro: `Your 7-day free trial for <b>${esc(planName)}</b> is now active. Today's ₹1 mandate authorisation is refundable, and you won't be billed ${esc(amountStr)} until your trial ends. Add Bella as co-host on your bnb listing using <b>bella@redflaghomes.in</b>.`,
      rowsHtml: [
        kvRow('Plan', esc(`${planName} (${amountStr}/month)`)),
        kvRow('Subscription ID', `<code>${esc(sub.subscription_id)}</code>`),
        kvRow('Authorisation today', '₹1 (refundable)'),
        kvRow('First charge date', esc(firstCharge)),
        kvRow('Co-host invite email', '<b>bella@redflaghomes.in</b>')
      ].join(''),
      ctaLabel: 'Open Setup Guide & Manage Trial',
      ctaUrl: manageLink,
      secondaryNote: `You can cancel anytime before ${esc(firstCharge)} with one click from your trial page and pay ₹0.`
    });

    const text = `Welcome to Bella, ${first}!\n\nYour 7-day free trial for ${planName} (${amountStr}/month) is active.\nSubscription ID: ${sub.subscription_id}\nAuthorisation today: ₹1 (refundable)\nFirst charge date: ${firstCharge}\n\nSetup: Add bella@redflaghomes.in as a co-host with full access on your bnb listing.\nManage or cancel anytime: ${manageLink}\n`;

    return this.sendIdempotent({
      subscriptionId: sub.subscription_id,
      emailType: 'trial_activated',
      idempotencyKey: `${sub.subscription_id}_trial_activated`,
      to: sub.customer?.email,
      subject: `Your 7-day Bella free trial is active (${planName})`,
      html,
      text
    });
  }

  /**
   * Day 5 Reminder Email: 2 days left in free trial.
   */
  async sendDay5ReminderEmail(sub) {
    const first = String(sub.customer?.name || '').trim().split(/\s+/)[0] || 'there';
    const firstCharge = formatIstDate(sub.next_schedule_date || sub.next_charge_date || sub.trial_end);
    const manageLink = this.manageUrl(sub.subscription_id);
    const planName = sub.plan?.name || 'Bella Monthly';
    const amountStr = formatInr(sub.plan?.amount || 999);

    const html = layoutEmail({
      preheader: `2 days left in your Bella free trial. First charge of ${amountStr} scheduled for ${firstCharge}.`,
      badgeText: '2 Days Left in Your Free Trial',
      badgeBg: '#FEF3C7',
      badgeColor: '#92400E',
      heading: `2 days left in your Bella trial, ${first}.`,
      intro: `Just a quick heads-up: your 7-day free trial for <b>${esc(planName)}</b> ends in 2 days. Unless you cancel before then, your first monthly payment of <b>${esc(amountStr)}</b> will run automatically on <b>${esc(firstCharge)}</b>.`,
      rowsHtml: [
        kvRow('Plan', esc(planName)),
        kvRow('Subscription ID', `<code>${esc(sub.subscription_id)}</code>`),
        kvRow('Scheduled charge', esc(`${amountStr}/month`)),
        kvRow('First charge date', esc(firstCharge))
      ].join(''),
      ctaLabel: 'Manage or Cancel Subscription',
      ctaUrl: manageLink,
      secondaryNote: `Happy with Bella? No action needed — your AI co-host keeps running seamlessly. Want to cancel before being charged? Use the button above anytime.`
    });

    const text = `Hi ${first},\n\nThere are 2 days left in your Bella 7-day free trial (${planName}).\nYour first charge of ${amountStr} is scheduled for ${firstCharge}.\n\nIf you love Bella, no action is needed. To cancel anytime before you're charged, visit:\n${manageLink}\n`;

    return this.sendIdempotent({
      subscriptionId: sub.subscription_id,
      emailType: 'day5_trial_reminder',
      idempotencyKey: `${sub.subscription_id}_day5_reminder`,
      to: sub.customer?.email,
      subject: `Reminder: 2 days left in your Bella free trial (${amountStr} on ${firstCharge})`,
      html,
      text
    });
  }

  /**
   * Day 7+ Charge Receipt Email (triggered by SUBSCRIPTION_PAYMENT_SUCCESS for recurring charge).
   */
  async sendDay7ChargeReceiptEmail(sub, payment) {
    const first = String(sub.customer?.name || '').trim().split(/\s+/)[0] || 'there';
    const paymentId = payment?.cf_payment_id || payment?.payment_id || `pay_${Date.now()}`;
    const amount = Number(payment?.payment_amount || sub.plan?.amount || 999);
    const amountStr = formatInr(amount);
    const paidAt = formatIstDate(payment?.payment_time || new Date());
    const nextDate = formatIstDate(sub.next_schedule_date || sub.next_charge_date);
    const manageLink = this.manageUrl(sub.subscription_id);
    const planName = sub.plan?.name || 'Bella Monthly';
    const receiptNo = `RF-CF-${String(paymentId).replace(/[^A-Za-z0-9]/g, '').slice(-8).toUpperCase()}`;

    const html = layoutEmail({
      preheader: `Receipt for ${amountStr} (${planName}). Next renewal: ${nextDate}.`,
      badgeText: '✓ Payment Receipt',
      badgeBg: '#E3F2EA',
      badgeColor: '#1D6B41',
      heading: `Payment receipt — ${amountStr}`,
      intro: `Hi ${esc(first)}, thank you for continuing with <b>${esc(planName)}</b>. Your monthly subscription charge succeeded and your receipt details are below.`,
      rowsHtml: [
        kvRow('Receipt No.', `<code>${esc(receiptNo)}</code>`),
        kvRow('Plan', esc(planName)),
        kvRow('Amount paid', `<b>${esc(amountStr)}</b>`),
        kvRow('Paid on', esc(paidAt)),
        kvRow('Payment ID', `<code>${esc(String(paymentId))}</code>`),
        kvRow('Subscription ID', `<code>${esc(sub.subscription_id)}</code>`),
        kvRow('Next charge date', esc(nextDate))
      ].join(''),
      ctaLabel: 'View Subscription & Setup Guide',
      ctaUrl: manageLink,
      secondaryNote: `This receipt confirms your recurring payment to Red Flag Homes Network. Cancel anytime from your subscription link.`
    });

    const text = `Payment Receipt (${receiptNo})\n\nHi ${first},\nYour payment of ${amountStr} for ${planName} succeeded on ${paidAt}.\nPayment ID: ${paymentId}\nSubscription ID: ${sub.subscription_id}\nNext charge date: ${nextDate}\n\nManage subscription: ${manageLink}\n`;

    return this.sendIdempotent({
      subscriptionId: sub.subscription_id,
      emailType: 'day7_charge_receipt',
      idempotencyKey: `${sub.subscription_id}_receipt_${paymentId}`,
      to: sub.customer?.email,
      subject: `Payment receipt: ${amountStr} for ${planName} (${receiptNo})`,
      html,
      text
    });
  }

  /**
   * Payment Failed + Grace Period Notice (triggered by SUBSCRIPTION_PAYMENT_FAILED).
   */
  async sendPaymentFailedGraceEmail(sub, payment) {
    const first = String(sub.customer?.name || '').trim().split(/\s+/)[0] || 'there';
    const paymentId = payment?.cf_payment_id || payment?.payment_id || Date.now();
    const reason = payment?.payment_message || sub.last_failure_reason || 'Payment declined by issuing bank or UPI mandate.';
    const graceUntil = formatIstDate(sub.grace_period_end);
    const manageLink = this.manageUrl(sub.subscription_id);
    const planName = sub.plan?.name || 'Bella Monthly';
    const amountStr = formatInr(sub.plan?.amount || 999);

    const html = layoutEmail({
      preheader: `Action needed: ${amountStr} charge failed. Bella stays active during your 3-day grace period until ${graceUntil}.`,
      badgeText: 'Action Required · 3-Day Grace Period',
      badgeBg: '#FBE4E6',
      badgeColor: '#9C0C24',
      heading: `Payment failed — Bella is still active for 3 days`,
      intro: `Hi ${esc(first)}, our attempt to collect <b>${esc(amountStr)}</b> for <b>${esc(planName)}</b> did not go through (${esc(reason)}). To prevent any interruption to your guests, we've enabled a <b>3-day grace period</b> until <b>${esc(graceUntil)}</b>.`,
      rowsHtml: [
        kvRow('Plan', esc(planName)),
        kvRow('Amount due', esc(amountStr)),
        kvRow('Failure reason', esc(reason)),
        kvRow('Grace period ends', esc(graceUntil))
      ].join(''),
      ctaLabel: 'Review Subscription Status',
      ctaUrl: manageLink,
      secondaryNote: `Please ensure your UPI / bank mandate has sufficient balance for the retry, or reply to this email / WhatsApp +91 88813 06632 for instant assistance.`
    });

    const text = `Action Required: Bella Payment Failed\n\nHi ${first},\nYour charge of ${amountStr} for ${planName} failed (${reason}).\nBella remains active during your 3-day grace period until ${graceUntil}.\n\nView status: ${manageLink}\n`;

    return this.sendIdempotent({
      subscriptionId: sub.subscription_id,
      emailType: 'payment_failed_grace',
      idempotencyKey: `${sub.subscription_id}_failed_${paymentId}`,
      to: sub.customer?.email,
      subject: `Action needed: Bella payment failed (3-day grace period active until ${graceUntil})`,
      html,
      text
    });
  }

  async sendSubscriptionCancelledEmail(sub) {
    const first = String(sub.customer?.name || '').trim().split(/\s+/)[0] || 'there';
    const planName = sub.plan?.name || 'Bella Monthly';
    const html = layoutEmail({
      preheader: `Your ${planName} subscription (${sub.subscription_id}) has been cancelled.`,
      badgeText: 'Subscription Cancelled',
      badgeBg: '#F3ECE5',
      badgeColor: '#5C554D',
      heading: `Your Bella subscription is cancelled.`,
      intro: `Hi ${esc(first)}, we've cancelled your <b>${esc(planName)}</b> subscription. No future charges will be made to your payment method.`,
      rowsHtml: [
        kvRow('Plan', esc(planName)),
        kvRow('Subscription ID', `<code>${esc(sub.subscription_id)}</code>`),
        kvRow('Status', 'CANCELLED')
      ].join(''),
      ctaLabel: 'Restart Bella Anytime',
      ctaUrl: `${APP_BASE_URL}/bella/#pricing`,
      secondaryNote: `Need anything? Reply to hello@redflaghomes.in or WhatsApp +91 88813 06632.`
    });

    const text = `Hi ${first},\nYour ${planName} subscription (${sub.subscription_id}) has been cancelled. No future charges will be made.\nRestart anytime: ${APP_BASE_URL}/bella/#pricing\n`;

    return this.sendIdempotent({
      subscriptionId: sub.subscription_id,
      emailType: 'subscription_cancelled',
      idempotencyKey: `${sub.subscription_id}_cancelled`,
      to: sub.customer?.email,
      subject: `Cancelled: Your ${planName} subscription`,
      html,
      text
    });
  }
}

module.exports = {
  SubscriptionEmailNotifier,
  formatIstDate,
  formatInr
};
