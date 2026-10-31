const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');

let Resend = null;
try {
  const resendPkg = require('resend');
  Resend = resendPkg.Resend;
} catch (_) {}

const EMAIL_FROM = process.env.EMAIL_FROM || 'Red Flag Homes <hello@redflaghomes.in>';
const EMAIL_TO = process.env.EMAIL_TO || 'redflagmmedia@gmail.com';
const APP_BASE_URL = process.env.APP_BASE_URL || 'https://redflaghomes.in';
const ADMIN_LEADS_BASE_URL = process.env.ADMIN_LEADS_BASE_URL || 'https://redflaghomes.in/admin/free-audit';

/**
 * Formats a currency value with symbol.
 */
function formatCurrency(val, sym = '₹') {
  if (val === null || val === undefined || val === '') return '—';
  const num = Number(val);
  if (isNaN(num)) return String(val);
  return sym + Math.round(num).toLocaleString('en-IN');
}

/**
 * Returns current timestamp formatted in IST (Indian Standard Time).
 */
function getIstTimestamp(date = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'full',
      timeStyle: 'medium',
      hour12: true
    }).format(date) + ' IST';
  } catch (_) {
    return date.toISOString();
  }
}

/**
 * Safely escape text for HTML output to prevent injection.
 */
function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Build responsive HTML and plain-text email content.
 */
function generateEmailTemplates({ visitor, event_name, event_data = {} }) {
  const fullName = visitor.full_name || visitor.name || '';
  const city = visitor.property_city || visitor.city || 'Unknown City';
  const country = visitor.property_country || visitor.country || 'India';
  const cityCountry = [city, country].filter(Boolean).join(', ');

  const subject = fullName.trim()
    ? `New Free Audit Lead: ${fullName.trim()} — ${cityCountry}`
    : `New Free Audit Visitor: ${cityCountry}`;

  const leadQuality = visitor.lead_quality || (visitor.is_spam_suspected ? 'spam_suspected' : (visitor.mobile_e164 ? 'warm' : 'incomplete'));
  const isSpam = Boolean(visitor.is_spam_suspected);

  let qualityBadgeHtml = '';
  let qualityBadgeText = '';
  if (isSpam || leadQuality === 'spam_suspected') {
    qualityBadgeHtml = '<span style="background-color:#ef4444; color:#ffffff; padding:4px 10px; border-radius:9999px; font-weight:700; font-size:11px; letter-spacing:0.5px; text-transform:uppercase;">⚠️ SPAM SUSPECTED</span>';
    qualityBadgeText = '[SPAM SUSPECTED]';
  } else if (leadQuality === 'hot') {
    qualityBadgeHtml = '<span style="background-color:#dc2626; color:#ffffff; padding:4px 10px; border-radius:9999px; font-weight:700; font-size:11px; letter-spacing:0.5px; text-transform:uppercase;">🔥 HOT LEAD</span>';
    qualityBadgeText = '[HOT LEAD]';
  } else if (leadQuality === 'warm') {
    qualityBadgeHtml = '<span style="background-color:#d97706; color:#ffffff; padding:4px 10px; border-radius:9999px; font-weight:700; font-size:11px; letter-spacing:0.5px; text-transform:uppercase;">⚡ WARM LEAD</span>';
    qualityBadgeText = '[WARM LEAD]';
  } else {
    qualityBadgeHtml = '<span style="background-color:#64748b; color:#ffffff; padding:4px 10px; border-radius:9999px; font-weight:700; font-size:11px; letter-spacing:0.5px; text-transform:uppercase;">INCOMPLETE AUDIT</span>';
    qualityBadgeText = '[INCOMPLETE]';
  }

  const eventLabels = {
    estimate_generated: 'Completed Free Audit & Viewed AI Revenue Estimate',
    pdf_downloaded: 'Downloaded Free Audit PDF Report',
    contact_form_submitted: 'Submitted "Talk to Red Flag Homes" Contact Form',
    contact_requested: 'Submitted "Talk to Red Flag Homes" Contact Request',
    whatsapp_clicked: 'Clicked Direct WhatsApp Chat CTA',
    return_audit_completed: 'Returned & Completed Previously Abandoned Audit',
    lead_identified: 'Provided Valid Contact Details (Name / Phone / Email)',
    step_1_completed: 'Completed Step 1 with Verified Contact Details'
  };
  const eventLabel = eventLabels[event_name] || (event_name || 'Free Audit Lead Event').replace(/_/g, ' ').toUpperCase();

  const sym = visitor.currency || '₹';
  const rawPhone = visitor.mobile_e164 || visitor.mobile_number || visitor.phone || '';
  const cleanPhone = rawPhone.replace(/\D/g, '');
  const emailAddr = (visitor.email || '').trim().toLowerCase();

  const selfExpected = visitor.expected_revenue || null;
  const rfExpected = visitor.redflag_revenue || null;
  const upliftMonthly = visitor.uplift_amount || (rfExpected && selfExpected ? (rfExpected - selfExpected) : null);
  const upliftPct = visitor.uplift_percentage || (rfExpected && selfExpected ? Math.round(((rfExpected - selfExpected) / selfExpected) * 100) : null);
  const upliftAnnual = upliftMonthly ? upliftMonthly * 12 : null;

  const adminLeadUrl = `${ADMIN_LEADS_BASE_URL}?lead=${encodeURIComponent(visitor.visitor_uuid || visitor.id)}`;
  const waUrl = cleanPhone ? `https://wa.me/${cleanPhone}?text=${encodeURIComponent(`Hi ${fullName || 'there'}, this is Red Flag Homes regarding your short-stay property earning audit for ${city}.`)}` : '';
  const callUrl = cleanPhone ? `tel:${rawPhone.startsWith('+') ? rawPhone : ('+' + cleanPhone)}` : '';
  const replyMailUrl = emailAddr ? `mailto:${emailAddr}?subject=${encodeURIComponent('Your BNB Earning Audit - Red Flag Homes')}` : '';

  const mapsQuery = visitor.lat && visitor.lng
    ? `${visitor.lat},${visitor.lng}`
    : encodeURIComponent(visitor.property_formatted_address || `${city}, ${country}`);
  const googleMapsUrl = `https://www.google.com/maps/search/?api=1&query=${mapsQuery}`;

  const istTime = getIstTimestamp();

  // HTML EMAIL
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0; padding:0; background-color:#f4f4f5; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color:#18181b; line-height:1.5;">
  <div style="max-width:640px; margin:24px auto; background-color:#ffffff; border-radius:12px; overflow:hidden; border:1px solid #e4e4e7; box-shadow:0 4px 6px -1px rgba(0,0,0,0.05);">
    
    <!-- Header Banner -->
    <div style="background-color:#18181b; padding:24px 28px; border-bottom:3px solid #b91c1c;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td>
            <div style="font-size:20px; font-weight:800; letter-spacing:1px; color:#ffffff; text-transform:uppercase;">
              RED FLAG <span style="color:#ef4444;">HOMES</span>
            </div>
            <div style="font-size:12px; color:#a1a1aa; margin-top:2px;">
              Free BNB Earning Audit · Sales Lead Notification
            </div>
          </td>
          <td align="right">
            ${qualityBadgeHtml}
          </td>
        </tr>
      </table>
    </div>

    <!-- Alert Trigger Box -->
    <div style="background-color:#fef2f2; border-bottom:1px solid #fee2e2; padding:16px 28px;">
      <div style="font-size:11px; text-transform:uppercase; letter-spacing:0.8px; color:#991b1b; font-weight:700;">
        Trigger Event
      </div>
      <div style="font-size:16px; font-weight:700; color:#b91c1c; margin-top:2px;">
        ${escapeHtml(eventLabel)}
      </div>
    </div>

    <!-- Quick Action Bar -->
    <div style="padding:16px 28px; background-color:#fafafa; border-bottom:1px solid #e4e4e7;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td align="left" style="padding-right:6px;">
            <a href="${adminLeadUrl}" target="_blank" style="display:inline-block; background-color:#b91c1c; color:#ffffff; padding:9px 16px; border-radius:6px; font-size:13px; font-weight:700; text-decoration:none;">Open Lead in Admin →</a>
          </td>
          ${waUrl ? `
          <td align="left" style="padding-right:6px;">
            <a href="${waUrl}" target="_blank" style="display:inline-block; background-color:#16a34a; color:#ffffff; padding:9px 14px; border-radius:6px; font-size:13px; font-weight:700; text-decoration:none;">💬 WhatsApp</a>
          </td>` : ''}
          ${callUrl ? `
          <td align="left" style="padding-right:6px;">
            <a href="${callUrl}" style="display:inline-block; background-color:#27272a; color:#ffffff; padding:9px 14px; border-radius:6px; font-size:13px; font-weight:700; text-decoration:none;">📞 Call</a>
          </td>` : ''}
          ${replyMailUrl ? `
          <td align="left">
            <a href="${replyMailUrl}" style="display:inline-block; background-color:#f4f4f5; color:#18181b; border:1px solid #d4d4d8; padding:8px 12px; border-radius:6px; font-size:13px; font-weight:600; text-decoration:none;">✉️ Reply</a>
          </td>` : ''}
        </tr>
      </table>
    </div>

    <!-- Body Content -->
    <div style="padding:28px;">

      <!-- 1. Owner & Contact Information -->
      <div style="margin-bottom:24px;">
        <h3 style="margin:0 0 12px; font-size:14px; text-transform:uppercase; letter-spacing:0.8px; color:#71717a; border-bottom:1px solid #f4f4f5; padding-bottom:6px;">
          1. Owner Contact Details
        </h3>
        <table width="100%" cellpadding="6" cellspacing="0" border="0" style="font-size:13px;">
          <tr>
            <td width="35%" style="color:#71717a; vertical-align:top;">Full Name:</td>
            <td style="color:#18181b; font-weight:700; font-size:14px;">${escapeHtml(fullName || '— (Anonymous / Not Provided)')}</td>
          </tr>
          <tr>
            <td style="color:#71717a; vertical-align:top;">Mobile / WhatsApp:</td>
            <td style="color:#18181b; font-weight:700; font-size:14px;">
              ${rawPhone ? `<a href="${callUrl}" style="color:#b91c1c; text-decoration:none;">${escapeHtml(rawPhone)}</a>` : '—'}
              ${visitor.mobile_national_format ? `<span style="color:#71717a; font-weight:normal; margin-left:6px;">(${escapeHtml(visitor.mobile_national_format)})</span>` : ''}
            </td>
          </tr>
          <tr>
            <td style="color:#71717a; vertical-align:top;">Email Address:</td>
            <td style="color:#18181b;">
              ${emailAddr ? `<a href="${replyMailUrl}" style="color:#b91c1c; text-decoration:none; font-weight:600;">${escapeHtml(emailAddr)}</a>` : '—'}
            </td>
          </tr>
          <tr>
            <td style="color:#71717a; vertical-align:top;">Lead Quality:</td>
            <td>${qualityBadgeHtml} ${isSpam ? `<span style="color:#ef4444; font-size:12px; margin-left:6px;">(${escapeHtml(visitor.spam_reason || 'Suspicious submission')})</span>` : ''}</td>
          </tr>
          <tr>
            <td style="color:#71717a; vertical-align:top;">Marketing Consent:</td>
            <td style="color:#18181b;">${visitor.consent_marketing ? '✓ Opted In' : 'Not specified'}</td>
          </tr>
        </table>
      </div>

      <!-- 2. Property Specifications -->
      <div style="margin-bottom:24px;">
        <h3 style="margin:0 0 12px; font-size:14px; text-transform:uppercase; letter-spacing:0.8px; color:#71717a; border-bottom:1px solid #f4f4f5; padding-bottom:6px;">
          2. Property Specifications & Location
        </h3>
        <table width="100%" cellpadding="6" cellspacing="0" border="0" style="font-size:13px;">
          <tr>
            <td width="35%" style="color:#71717a; vertical-align:top;">Location / Address:</td>
            <td style="color:#18181b; font-weight:600;">
              ${escapeHtml(visitor.property_formatted_address || `${city}, ${country}`)}
              <div style="margin-top:4px;">
                <a href="${googleMapsUrl}" target="_blank" style="color:#2563eb; font-size:12px; text-decoration:none;">📍 View on Google Maps →</a>
              </div>
            </td>
          </tr>
          <tr>
            <td style="color:#71717a; vertical-align:top;">Property Type:</td>
            <td style="color:#18181b; font-weight:600;">${escapeHtml(visitor.property_type || '—')}</td>
          </tr>
          <tr>
            <td style="color:#71717a; vertical-align:top;">Bedrooms / Capacity:</td>
            <td style="color:#18181b;">${escapeHtml(visitor.bedrooms || '—')} · ${escapeHtml(visitor.max_guests || '—')} · ${escapeHtml(visitor.bathrooms || '—')}</td>
          </tr>
          <tr>
            <td style="color:#71717a; vertical-align:top;">Furnishing & Condition:</td>
            <td style="color:#18181b;">${escapeHtml(visitor.furnishing_status || 'Furnished')} · ${escapeHtml(visitor.property_condition || 'Good')}</td>
          </tr>
          <tr>
            <td style="color:#71717a; vertical-align:top;">Already Listed:</td>
            <td style="color:#18181b;">${escapeHtml(visitor.already_listed || 'No')}</td>
          </tr>
        </table>
      </div>

      <!-- 3. Revenue & Yield Projections -->
      <div style="margin-bottom:24px; background-color:#fafafa; border:1px solid #e4e4e7; border-radius:8px; padding:16px;">
        <h3 style="margin:0 0 12px; font-size:14px; text-transform:uppercase; letter-spacing:0.8px; color:#b91c1c;">
          3. Revenue & Yield Projections
        </h3>
        <table width="100%" cellpadding="6" cellspacing="0" border="0" style="font-size:13px;">
          <tr>
            <td width="40%" style="color:#71717a;">Self-Managed Expected:</td>
            <td style="color:#18181b; font-size:14px;">${formatCurrency(selfExpected, sym)} / mo</td>
          </tr>
          <tr>
            <td style="color:#71717a;">Red Flag Homes Yield:</td>
            <td style="color:#b91c1c; font-size:16px; font-weight:800;">${formatCurrency(rfExpected, sym)} / mo</td>
          </tr>
          <tr>
            <td style="color:#71717a;">Projected Monthly Uplift:</td>
            <td style="color:#16a34a; font-weight:700;">+${formatCurrency(upliftMonthly, sym)} / mo (+${upliftPct || 15}%)</td>
          </tr>
          <tr>
            <td style="color:#71717a;">Projected Annual Uplift:</td>
            <td style="color:#16a34a; font-weight:700;">+${formatCurrency(upliftAnnual, sym)} / yr</td>
          </tr>
          <tr>
            <td style="color:#71717a;">Confidence Score:</td>
            <td style="color:#18181b;">${escapeHtml(visitor.confidence_score || 'High')}</td>
          </tr>
        </table>
      </div>

      <!-- 4. Attribution & Marketing Source -->
      <div style="margin-bottom:24px;">
        <h3 style="margin:0 0 12px; font-size:14px; text-transform:uppercase; letter-spacing:0.8px; color:#71717a; border-bottom:1px solid #f4f4f5; padding-bottom:6px;">
          4. Campaign Attribution & Traffic Source
        </h3>
        <table width="100%" cellpadding="5" cellspacing="0" border="0" style="font-size:12px; color:#52525b;">
          <tr>
            <td width="35%" style="color:#71717a;">Traffic Source:</td>
            <td style="color:#18181b; font-weight:600;">${escapeHtml(visitor.traffic_source || visitor.utm_source || 'Direct')}</td>
          </tr>
          ${visitor.utm_campaign ? `
          <tr>
            <td style="color:#71717a;">Campaign:</td>
            <td style="color:#18181b; font-weight:600;">${escapeHtml(visitor.utm_campaign)}</td>
          </tr>` : ''}
          ${visitor.utm_medium ? `
          <tr>
            <td style="color:#71717a;">Medium:</td>
            <td>${escapeHtml(visitor.utm_medium)}</td>
          </tr>` : ''}
          ${visitor.fbclid ? `
          <tr>
            <td style="color:#71717a;">Facebook Ad Click (fbclid):</td>
            <td style="font-family:monospace; font-size:11px;">${escapeHtml(visitor.fbclid)}</td>
          </tr>` : ''}
          ${visitor.gclid ? `
          <tr>
            <td style="color:#71717a;">Google Ad Click (gclid):</td>
            <td style="font-family:monospace; font-size:11px;">${escapeHtml(visitor.gclid)}</td>
          </tr>` : ''}
          <tr>
            <td style="color:#71717a;">Device / OS:</td>
            <td>${escapeHtml(visitor.device_type || 'desktop')} · ${escapeHtml(visitor.os || '')} ${escapeHtml(visitor.browser || '')}</td>
          </tr>
          <tr>
            <td style="color:#71717a;">Landing Page:</td>
            <td style="word-break:break-all;">${escapeHtml(visitor.landing_url || '/freeaudit')}</td>
          </tr>
        </table>
      </div>

      <!-- 5. Audit Funnel Progression -->
      <div style="margin-bottom:24px;">
        <h3 style="margin:0 0 12px; font-size:14px; text-transform:uppercase; letter-spacing:0.8px; color:#71717a; border-bottom:1px solid #f4f4f5; padding-bottom:6px;">
          5. Funnel Progress & Conversion Actions
        </h3>
        <table width="100%" cellpadding="5" cellspacing="0" border="0" style="font-size:12px;">
          <tr>
            <td width="35%" style="color:#71717a;">Current Step:</td>
            <td style="color:#18181b; font-weight:600;">Step ${visitor.current_step || 1} of 5</td>
          </tr>
          <tr>
            <td style="color:#71717a;">PDF Report Downloaded:</td>
            <td style="font-weight:600; color:${visitor.pdf_downloaded ? '#16a34a' : '#71717a'};">${visitor.pdf_downloaded ? '✓ Yes' : 'No'}</td>
          </tr>
          <tr>
            <td style="color:#71717a;">Contact Form Submitted:</td>
            <td style="font-weight:600; color:${visitor.contact_requested ? '#16a34a' : '#71717a'};">${visitor.contact_requested ? '✓ Yes' : 'No'}</td>
          </tr>
          <tr>
            <td style="color:#71717a;">WhatsApp Clicked:</td>
            <td style="font-weight:600; color:${visitor.whatsapp_clicked ? '#16a34a' : '#71717a'};">${visitor.whatsapp_clicked ? '✓ Yes' : 'No'}</td>
          </tr>
        </table>
      </div>

      <!-- CTA Box -->
      <div style="text-align:center; padding:20px; background-color:#18181b; border-radius:8px; margin-top:16px;">
        <div style="color:#ffffff; font-size:15px; font-weight:700; margin-bottom:8px;">
          Ready to follow up with this property owner?
        </div>
        <a href="${adminLeadUrl}" target="_blank" style="display:inline-block; background-color:#b91c1c; color:#ffffff; padding:10px 24px; border-radius:6px; font-size:14px; font-weight:700; text-decoration:none;">Open Lead in Admin Panel →</a>
      </div>

    </div>

    <!-- Footer -->
    <div style="background-color:#f4f4f5; padding:20px 28px; border-top:1px solid #e4e4e7; font-size:11px; color:#71717a; line-height:1.6;">
      <p style="margin:0 0 6px;">This notification was generated automatically by the Red Flag Homes Free Audit system.</p>
      <p style="margin:0;">
        <b>Timestamp:</b> ${escapeHtml(istTime)}<br>
        <b>Visitor UUID:</b> <code style="font-family:monospace;">${escapeHtml(visitor.visitor_uuid || '—')}</code><br>
        <b>Lead ID:</b> <code style="font-family:monospace;">${escapeHtml(visitor.id || visitor.visitor_uuid || '—')}</code>
      </p>
    </div>

  </div>
</body>
</html>`;

  // PLAIN TEXT EMAIL
  const text = `=======================================================
RED FLAG HOMES — FREE BNB EARNING AUDIT LEAD NOTIFICATION
${qualityBadgeText}
=======================================================

Trigger Event: ${eventLabel}
Timestamp: ${istTime}

--- 1. OWNER CONTACT DETAILS ---
Full Name: ${fullName || 'Not Provided (Anonymous)'}
Mobile / WhatsApp: ${rawPhone || 'Not Provided'} ${visitor.mobile_national_format ? `(${visitor.mobile_national_format})` : ''}
Email Address: ${emailAddr || 'Not Provided'}
Lead Quality: ${leadQuality.toUpperCase()} ${isSpam ? `(Reason: ${visitor.spam_reason || 'Spam suspected'})` : ''}
Marketing Consent: ${visitor.consent_marketing ? 'Yes' : 'No'}

--- 2. PROPERTY SPECIFICATIONS & LOCATION ---
Location: ${visitor.property_formatted_address || `${city}, ${country}`}
Google Maps: ${googleMapsUrl}
Property Type: ${visitor.property_type || '—'}
Bedrooms / Capacity: ${visitor.bedrooms || '—'} · ${visitor.max_guests || '—'} · ${visitor.bathrooms || '—'}
Furnishing / Condition: ${visitor.furnishing_status || 'Furnished'} · ${visitor.property_condition || 'Good'}
Already Listed: ${visitor.already_listed || 'No'}

--- 3. REVENUE & YIELD PROJECTIONS ---
Self-Managed Expected: ${formatCurrency(selfExpected, sym)} / mo
Red Flag Homes Yield: ${formatCurrency(rfExpected, sym)} / mo
Projected Monthly Uplift: +${formatCurrency(upliftMonthly, sym)} / mo (+${upliftPct || 15}%)
Projected Annual Uplift: +${formatCurrency(upliftAnnual, sym)} / yr
Confidence Score: ${visitor.confidence_score || 'High'}

--- 4. CAMPAIGN ATTRIBUTION ---
Traffic Source: ${visitor.traffic_source || visitor.utm_source || 'Direct'}
Campaign: ${visitor.utm_campaign || '—'}
Medium: ${visitor.utm_medium || '—'}
Click ID: ${visitor.fbclid ? 'fbclid: ' + visitor.fbclid : (visitor.gclid ? 'gclid: ' + visitor.gclid : '—')}
Landing URL: ${visitor.landing_url || '/freeaudit'}

--- 5. FUNNEL PROGRESS ---
Current Step: Step ${visitor.current_step || 1} of 5
PDF Downloaded: ${visitor.pdf_downloaded ? 'Yes' : 'No'}
Contact Requested: ${visitor.contact_requested ? 'Yes' : 'No'}
WhatsApp Clicked: ${visitor.whatsapp_clicked ? 'Yes' : 'No'}

--- ADMIN QUICK ACTIONS ---
Open Lead in Admin: ${adminLeadUrl}
${cleanPhone ? `WhatsApp Lead: ${waUrl}\nCall Lead: ${callUrl}\n` : ''}${emailAddr ? `Reply to Lead: ${emailAddr}\n` : ''}

-------------------------------------------------------
This notification was generated automatically by the Red Flag Homes Free Audit system.
Visitor UUID: ${visitor.visitor_uuid || '—'}
Lead ID: ${visitor.id || visitor.visitor_uuid || '—'}
=======================================================`;

  return { subject, html, text, replyTo: emailAddr || undefined };
}

/**
 * AuditEmailNotifier class with retry, idempotency, and multi-provider delivery.
 */
class AuditEmailNotifier {
  constructor({ localStore, saveLocalStore, syncFirestoreDoc }) {
    this.localStore = localStore;
    this.saveLocalStore = saveLocalStore;
    this.syncFirestoreDoc = syncFirestoreDoc;

    if (!this.localStore.email_notifications) {
      this.localStore.email_notifications = [];
    }
  }

  /**
   * Check idempotency key to prevent duplicate emails for the same event and day.
   */
  isDuplicate(idempotencyKey, event_name) {
    // Contact form submissions are always allowed (in case customer submits a new inquiry)
    if (event_name === 'contact_form_submitted' || event_name === 'contact_requested') {
      return false;
    }

    const existing = this.localStore.email_notifications.find(
      n => n.idempotency_key === idempotencyKey && (n.email_status === 'sent' || n.email_status === 'pending')
    );
    return Boolean(existing);
  }

  /**
   * Log notification to local store and Firestore.
   */
  async logNotification(record) {
    const existingIdx = this.localStore.email_notifications.findIndex(n => n.id === record.id);
    if (existingIdx !== -1) {
      this.localStore.email_notifications[existingIdx] = { ...this.localStore.email_notifications[existingIdx], ...record, updated_at: new Date().toISOString() };
    } else {
      this.localStore.email_notifications.unshift(record);
    }
    this.saveLocalStore();

    if (this.syncFirestoreDoc) {
      try {
        await this.syncFirestoreDoc('free_audit_email_notifications', record.id, record);
      } catch (err) {
        console.warn('[AuditEmailNotifier] Firestore sync notice:', err.message);
      }
    }
    return record;
  }

  /**
   * Send transactional email using Resend, Nodemailer SMTP, or simulated fallback.
   */
  async sendEmailWithProvider({ to, from, replyTo, subject, html, text }) {
    // 1. Try Resend
    if (process.env.RESEND_API_KEY) {
      if (Resend) {
        const resendClient = new Resend(process.env.RESEND_API_KEY);
        const { data, error } = await resendClient.emails.send({
          from: from || EMAIL_FROM,
          to: Array.isArray(to) ? to : [to],
          reply_to: replyTo,
          subject,
          html,
          text
        });
        if (error) {
          throw new Error(`Resend error: ${error.message || JSON.stringify(error)}`);
        }
        return { provider: 'resend', messageId: data?.id || ('res_' + Date.now()) };
      } else {
        // Fallback to Resend REST API fetch
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer ' + process.env.RESEND_API_KEY,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: from || EMAIL_FROM,
            to: Array.isArray(to) ? to : [to],
            reply_to: replyTo,
            subject,
            html,
            text
          })
        });
        const json = await res.json();
        if (!res.ok) {
          throw new Error(`Resend HTTP error ${res.status}: ${json.message || JSON.stringify(json)}`);
        }
        return { provider: 'resend', messageId: json.id || ('res_' + Date.now()) };
      }
    }

    // 2. Try Nodemailer SMTP
    if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT || '465', 10),
        secure: String(process.env.SMTP_PORT || '465') === '465',
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS
        }
      });
      let info;
      try {
        info = await transporter.sendMail({
          from: from || EMAIL_FROM,
          to,
          replyTo,
          subject,
          html,
          text
        });
      } catch (smtpErr) {
        if (smtpErr.message && (smtpErr.message.includes('not owned by user') || smtpErr.message.includes('553')) && process.env.SMTP_USER) {
          console.warn('[AuditEmailNotifier] SMTP server rejected alias address, retrying with authenticated user:', process.env.SMTP_USER);
          info = await transporter.sendMail({
            from: `Red Flag Homes <${process.env.SMTP_USER}>`,
            to,
            replyTo: replyTo || from || EMAIL_FROM,
            subject,
            html,
            text
          });
        } else {
          throw smtpErr;
        }
      }
      return { provider: 'smtp', messageId: info.messageId || ('smtp_' + Date.now()) };
    }

    // 3. Simulated fallback (logs to console and marks sent so preview/dev works without secrets)
    console.log('[AuditEmailNotifier SIMULATION]');
    console.log(`  To: ${to}`);
    console.log(`  From: ${from || EMAIL_FROM}`);
    console.log(`  Subject: ${subject}`);
    console.log(`  Reply-To: ${replyTo || 'None'}`);
    return {
      provider: 'simulation',
      messageId: 'sim_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)
    };
  }

  /**
   * Main entry point to queue or send notification for a lead event.
   */
  async notify({ visitor, event_name, event_data = {} }) {
    if (!visitor || !visitor.visitor_uuid) {
      return { success: false, reason: 'Invalid visitor' };
    }

    const dateStr = new Date().toISOString().slice(0, 10);
    const idempotencyKey = `${visitor.visitor_uuid}_${event_name}_${dateStr}`;
    const notificationId = 'em_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);

    // Check duplicate
    if (this.isDuplicate(idempotencyKey, event_name)) {
      const skippedRecord = {
        id: notificationId,
        visitor_uuid: visitor.visitor_uuid,
        lead_id: visitor.id || visitor.visitor_uuid,
        event_name,
        email_to: EMAIL_TO,
        email_from: EMAIL_FROM,
        email_subject: `(Skipped Duplicate) New Free Audit Lead: ${visitor.full_name || visitor.name || 'Visitor'}`,
        email_status: 'skipped_duplicate',
        provider_message_id: null,
        error_message: 'Duplicate event suppressed for ' + idempotencyKey,
        retry_count: 0,
        idempotency_key: idempotencyKey,
        sent_at: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      await this.logNotification(skippedRecord);
      return { success: true, status: 'skipped_duplicate', notification: skippedRecord };
    }

    const { subject, html, text, replyTo } = generateEmailTemplates({ visitor, event_name, event_data });

    const notificationRecord = {
      id: notificationId,
      visitor_uuid: visitor.visitor_uuid,
      lead_id: visitor.id || visitor.visitor_uuid,
      event_name,
      email_to: EMAIL_TO,
      email_from: EMAIL_FROM,
      email_subject: subject,
      email_status: 'pending',
      provider_message_id: null,
      error_message: null,
      retry_count: 0,
      idempotency_key: idempotencyKey,
      sent_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    await this.logNotification(notificationRecord);

    // Asynchronous delivery with exponential backoff (non-blocking)
    setImmediate(async () => {
      let success = false;
      let lastError = null;
      let providerMsgId = null;

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          if (attempt > 0) {
            await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 1000));
          }
          const sendRes = await this.sendEmailWithProvider({
            to: EMAIL_TO,
            from: EMAIL_FROM,
            replyTo,
            subject,
            html,
            text
          });
          providerMsgId = sendRes.messageId;
          success = true;
          break;
        } catch (err) {
          lastError = err;
          notificationRecord.retry_count = attempt + 1;
        }
      }

      const nowIso = new Date().toISOString();
      if (success) {
        notificationRecord.email_status = 'sent';
        notificationRecord.provider_message_id = providerMsgId;
        notificationRecord.sent_at = nowIso;
        notificationRecord.error_message = null;
      } else {
        notificationRecord.email_status = 'failed';
        notificationRecord.error_message = lastError ? (lastError.message || String(lastError)) : 'Delivery failed after 3 attempts';
      }
      notificationRecord.updated_at = nowIso;

      await this.logNotification(notificationRecord);

      // Also update visitor record with latest email_notification_status
      if (this.localStore.visitors && this.localStore.visitors[visitor.visitor_uuid]) {
        this.localStore.visitors[visitor.visitor_uuid].email_notification_status = notificationRecord.email_status;
        this.localStore.visitors[visitor.visitor_uuid].email_notification_sent_at = notificationRecord.sent_at;
        this.localStore.visitors[visitor.visitor_uuid].email_provider_message_id = notificationRecord.provider_message_id;
        this.saveLocalStore();
      }
    });

    return { success: true, status: 'pending', notification: notificationRecord };
  }

  /**
   * Resend a notification manually from admin panel.
   */
  async resend(notificationId) {
    const record = this.localStore.email_notifications.find(n => n.id === notificationId);
    if (!record) {
      throw new Error('Notification record not found');
    }

    const visitor = this.localStore.visitors[record.visitor_uuid] || {
      visitor_uuid: record.visitor_uuid,
      full_name: 'Lead',
      id: record.lead_id
    };

    const { subject, html, text, replyTo } = generateEmailTemplates({
      visitor,
      event_name: record.event_name,
      event_data: { is_resend: true }
    });

    record.email_status = 'pending';
    record.retry_count = (record.retry_count || 0) + 1;
    record.updated_at = new Date().toISOString();
    await this.logNotification(record);

    try {
      const sendRes = await this.sendEmailWithProvider({
        to: record.email_to || EMAIL_TO,
        from: record.email_from || EMAIL_FROM,
        replyTo,
        subject,
        html,
        text
      });
      record.email_status = 'sent';
      record.provider_message_id = sendRes.messageId;
      record.sent_at = new Date().toISOString();
      record.error_message = null;
      await this.logNotification(record);

      if (this.localStore.visitors[record.visitor_uuid]) {
        this.localStore.visitors[record.visitor_uuid].email_notification_status = 'sent';
        this.localStore.visitors[record.visitor_uuid].email_notification_sent_at = record.sent_at;
        this.saveLocalStore();
      }

      return { success: true, record };
    } catch (err) {
      record.email_status = 'failed';
      record.error_message = err.message;
      record.updated_at = new Date().toISOString();
      await this.logNotification(record);
      throw err;
    }
  }

  /**
   * Get filtered email notification logs.
   */
  getLogs({ visitor_uuid, status, limit = 100 } = {}) {
    let logs = [...(this.localStore.email_notifications || [])];
    if (visitor_uuid) {
      logs = logs.filter(l => l.visitor_uuid === visitor_uuid || l.lead_id === visitor_uuid);
    }
    if (status && status !== 'all') {
      logs = logs.filter(l => l.email_status === status);
    }
    return logs.slice(0, Number(limit) || 100);
  }
}

module.exports = {
  AuditEmailNotifier,
  generateEmailTemplates,
  EMAIL_FROM,
  EMAIL_TO,
  APP_BASE_URL,
  ADMIN_LEADS_BASE_URL
};
