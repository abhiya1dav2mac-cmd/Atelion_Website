import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { initDatabase } from './db.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

/* =========================================================
   1. ENVIRONMENT & BOOTSTRAP CONFIGURATION
   ========================================================= */
function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return false;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
  return true;
}

const IS_VERCEL = Boolean(process.env.VERCEL);
const ENV_PATH = path.join(ROOT_DIR, '.env');
if (!loadEnvFile(ENV_PATH) && !IS_VERCEL && !process.env.ADMIN_PASSWORD) {
  const generatedPassword = crypto.randomBytes(12).toString('base64url');
  const generatedSecret = crypto.randomBytes(32).toString('hex');
  const initialEnv = [
    '# Auto-generated local Atelion configuration (do not commit)',
    'PORT=8080',
    'HOST=0.0.0.0',
    'MONGODB_URI=',
    'MONGODB_DB_NAME=atelion',
    'BUDGET_CURRENCY=USD',
    'OWNER_EMAIL=atelion930@gmail.com',
    'RESEND_API_KEY=',
    'EMAIL_FROM=Atelion Studio <onboarding@resend.dev>',
    'SMTP_HOST=',
    'SMTP_PORT=465',
    'SMTP_SECURE=true',
    'SMTP_USER=',
    'SMTP_PASS=',
    'SMTP_FROM=Atelion Studio <atelion930@gmail.com>',
    'ADMIN_USERNAME=admin',
    `ADMIN_PASSWORD=${generatedPassword}`,
    `SESSION_SECRET=${generatedSecret}`,
    ''
  ].join('\n');
  fs.writeFileSync(ENV_PATH, initialEnv, { mode: 0o600 });
  loadEnvFile(ENV_PATH);
  console.log('[Atelion] Created local .env with generated admin credentials. See .env for ADMIN_PASSWORD.');
}

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const OWNER_EMAIL = (process.env.OWNER_EMAIL || 'atelion930@gmail.com').trim();
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'admin').trim();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET =
  process.env.SESSION_SECRET ||
  (ADMIN_PASSWORD
    ? crypto.createHash('sha256').update(`${ADMIN_USERNAME}:${ADMIN_PASSWORD}:atelion-session`).digest('hex')
    : crypto.randomBytes(32).toString('hex'));

if (!ADMIN_PASSWORD && !IS_VERCEL) {
  console.error('[Atelion] ADMIN_PASSWORD must be configured in .env or environment variables.');
  process.exit(1);
}

/* =========================================================
   2. CONFIGURABLE CURRENCY & BUDGET RANGES
   ========================================================= */
const CURRENCY_CONFIGS = {
  USD: {
    code: 'USD',
    symbol: '$',
    options: [
      'Under $500',
      '$500–$1,000',
      '$1,000–$3,000',
      '$3,000–$5,000',
      '$5,000+',
      'Not sure yet'
    ]
  },
  INR: {
    code: 'INR',
    symbol: '₹',
    options: [
      'Under ₹40,000',
      '₹40,000–₹85,000',
      '₹85,000–₹2,50,000',
      '₹2,50,000–₹4,25,000',
      '₹4,25,000+',
      'Not sure yet'
    ]
  },
  EUR: {
    code: 'EUR',
    symbol: '€',
    options: [
      'Under €500',
      '€500–€1,000',
      '€1,000–€3,000',
      '€3,000–€5,000',
      '€5,000+',
      'Not sure yet'
    ]
  },
  GBP: {
    code: 'GBP',
    symbol: '£',
    options: [
      'Under £500',
      '£500–£1,000',
      '£1,000–£3,000',
      '£3,000–£5,000',
      '£5,000+',
      'Not sure yet'
    ]
  }
};

function getCurrencyConfig(requestedCode) {
  const code = String(requestedCode || process.env.BUDGET_CURRENCY || 'USD').toUpperCase();
  return CURRENCY_CONFIGS[code] || CURRENCY_CONFIGS.USD;
}

/* =========================================================
   3. DATABASE INITIALIZATION (MONGODB / SQLITE FALLBACK)
   ========================================================= */
async function getStore() {
  return initDatabase();
}

/* =========================================================
   4. VALIDATION & SANITIZATION HELPERS
   ========================================================= */
const VALID_SERVICES = ['Website Design', 'Website Development', 'AI Automation'];
const VALID_STATUSES = ['new', 'reviewing', 'contacted', 'archived'];
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function cleanStr(val, maxLen = 2000) {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function cleanArray(val, maxItems = 25, maxItemLen = 120) {
  if (!Array.isArray(val)) return [];
  return val
    .map((item) => cleanStr(String(item || ''), maxItemLen))
    .filter(Boolean)
    .slice(0, maxItems);
}

function isValidHttpUrl(str) {
  try {
    const u = new URL(str);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function validateUrlList(raw) {
  const cleaned = cleanStr(raw, 1500);
  if (!cleaned) return { ok: true, urls: [] };
  const parts = cleaned
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const url of parts) {
    if (!isValidHttpUrl(url)) {
      return { ok: false, error: `Invalid URL "${url}". Include http:// or https://.` };
    }
  }
  return { ok: true, urls: parts };
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function validateInquiryPayload(body) {
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }

  const service = cleanStr(body.service, 80);
  if (!VALID_SERVICES.includes(service)) {
    return {
      ok: false,
      status: 400,
      error: `Invalid service. Choose one of: ${VALID_SERVICES.join(', ')}.`
    };
  }

  const currencyCfg = getCurrencyConfig(body.currency);
  const fullName = cleanStr(body.fullName, 160);
  const email = cleanStr(body.email, 200).toLowerCase();
  const estimatedBudget = cleanStr(body.estimatedBudget, 80);
  const expectedTimeline = cleanStr(body.expectedTimeline, 120);

  if (!fullName) {
    return { ok: false, status: 400, error: 'Full Name is required.' };
  }
  if (!email || !EMAIL_REGEX.test(email)) {
    return { ok: false, status: 400, error: 'Please provide a valid Email Address.' };
  }
  if (!estimatedBudget || !currencyCfg.options.includes(estimatedBudget)) {
    return { ok: false, status: 400, error: 'Please select a valid Estimated Budget option.' };
  }

  let companyName = '';
  let serviceDetails = {};

  if (service === 'Website Design') {
    companyName = cleanStr(body.companyName, 180);
    const websiteType = cleanStr(body.websiteType, 80);
    const designRequirements = cleanStr(body.designRequirements, 4000);
    const approxPages = cleanStr(body.approxPages, 60);
    const refUrlCheck = validateUrlList(body.referenceUrls);

    if (!designRequirements) {
      return { ok: false, status: 400, error: 'Design Requirements are required for Website Design.' };
    }
    if (!refUrlCheck.ok) {
      return { ok: false, status: 400, error: refUrlCheck.error };
    }

    serviceDetails = {
      companyName,
      websiteType: websiteType || 'Not specified',
      designRequirements,
      approxPages: approxPages || 'Not specified',
      referenceUrls: refUrlCheck.urls,
      estimatedBudget,
      expectedTimeline: expectedTimeline || 'Not specified'
    };
  } else if (service === 'Website Development') {
    companyName = cleanStr(body.companyName, 180);
    const websiteType = cleanStr(body.websiteType, 80);
    const requiredFeatures = cleanArray(body.requiredFeatures);
    const existingDesign = cleanStr(body.existingDesign, 60);
    const currentWebsiteUrl = cleanStr(body.currentWebsiteUrl, 500);
    const requiredIntegrations = cleanStr(body.requiredIntegrations, 1500);

    if (!websiteType) {
      return { ok: false, status: 400, error: 'Website Type is required for Website Development.' };
    }
    if (currentWebsiteUrl && !isValidHttpUrl(currentWebsiteUrl)) {
      return { ok: false, status: 400, error: 'Current Website URL must start with http:// or https://.' };
    }

    serviceDetails = {
      companyName,
      websiteType,
      requiredFeatures,
      existingDesign: existingDesign || 'Not specified',
      currentWebsiteUrl,
      requiredIntegrations,
      estimatedBudget,
      expectedTimeline: expectedTimeline || 'Not specified'
    };
  } else if (service === 'AI Automation') {
    companyName = cleanStr(body.businessName || body.companyName, 180);
    const businessIndustry = cleanStr(body.businessIndustry, 160);
    const automationTargets = cleanArray(body.automationTargets);
    const currentWorkflow = cleanStr(body.currentWorkflow, 4000);
    const preferredPlatform = cleanStr(body.preferredPlatform, 80);
    const existingTools = cleanStr(body.existingTools, 1000);

    if (!businessIndustry) {
      return { ok: false, status: 400, error: 'Business Industry is required for AI Automation.' };
    }
    if (automationTargets.length === 0) {
      return { ok: false, status: 400, error: 'Select at least one area under "What Would You Like to Automate?".' };
    }
    if (!currentWorkflow) {
      return { ok: false, status: 400, error: 'Current Workflow Description is required for AI Automation.' };
    }

    serviceDetails = {
      businessName: companyName,
      businessIndustry,
      automationTargets,
      currentWorkflow,
      preferredPlatform: preferredPlatform || 'Not specified',
      existingTools,
      estimatedBudget,
      expectedTimeline: expectedTimeline || 'Not specified'
    };
  }

  return {
    ok: true,
    data: {
      service,
      fullName,
      email,
      companyName,
      estimatedBudget,
      expectedTimeline: expectedTimeline || 'Not specified',
      currency: currencyCfg.code,
      idempotencyKey: cleanStr(body.idempotencyKey, 120) || null,
      responses: serviceDetails
    }
  };
}

/* =========================================================
   5. REAL EMAIL ENGINE (RESEND OR SMTP OVER TLS/STARTTLS)
   ========================================================= */
function isResendConfigured() {
  return Boolean(process.env.RESEND_API_KEY && process.env.RESEND_API_KEY.trim());
}

function isSmtpConfigured() {
  return Boolean(
    process.env.SMTP_HOST?.trim() &&
    process.env.SMTP_USER?.trim() &&
    process.env.SMTP_PASS?.trim()
  );
}

async function sendViaResend({ to, subject, html, text, replyTo }) {
  const from = (process.env.EMAIL_FROM || 'Atelion Studio <onboarding@resend.dev>').trim();
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY.trim()}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      html,
      text,
      ...(replyTo ? { reply_to: replyTo } : {})
    })
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(payload?.message || `Resend HTTP ${res.status}`);
  }
  return payload;
}

function sendViaSmtp({ to, subject, html, text, replyTo }) {
  const host = process.env.SMTP_HOST.trim();
  const port = Number(process.env.SMTP_PORT || 465);
  const secure = String(process.env.SMTP_SECURE ?? (port === 465 ? 'true' : 'false')).toLowerCase() === 'true';
  const user = process.env.SMTP_USER.trim();
  const pass = process.env.SMTP_PASS.trim();
  const fromHeader = (process.env.SMTP_FROM || user).trim();
  const envelopeMatch = fromHeader.match(/<([^>]+)>/);
  const envelopeFrom = envelopeMatch ? envelopeMatch[1] : fromHeader;

  return new Promise((resolve, reject) => {
    let socket = secure
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });

    let buffer = '';
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const timeout = setTimeout(() => fail(new Error('SMTP connection timed out')), 12000);

    const readResponse = () =>
      new Promise((res, rej) => {
        const tryParse = () => {
          const lines = buffer.split(/\r?\n/);
          for (let i = 0; i < lines.length - 1; i++) {
            const line = lines[i];
            if (/^\d{3} /.test(line)) {
              const code = Number(line.slice(0, 3));
              const full = lines.slice(0, i + 1).join('\n');
              buffer = lines.slice(i + 1).join('\n');
              cleanup();
              res({ code, message: full });
              return true;
            }
          }
          return false;
        };
        const onData = (chunk) => {
          buffer += chunk.toString('utf8');
          tryParse();
        };
        const onErr = (e) => { cleanup(); rej(e); };
        const cleanup = () => {
          socket.off('data', onData);
          socket.off('error', onErr);
        };
        if (tryParse()) return;
        socket.on('data', onData);
        socket.on('error', onErr);
      });

    const cmd = async (line, expectedCodes) => {
      socket.write(`${line}\r\n`);
      const resp = await readResponse();
      if (!expectedCodes.includes(resp.code)) {
        throw new Error(`SMTP ${line.split(' ')[0]} failed (${resp.code}): ${resp.message}`);
      }
      return resp;
    };

    socket.once('error', fail);
    socket.once(secure ? 'secureConnect' : 'connect', async () => {
      try {
        const greet = await readResponse();
        if (greet.code !== 220) throw new Error(`SMTP greeting ${greet.code}: ${greet.message}`);
        await cmd(`EHLO atelion.local`, [250]);

        if (!secure && port === 587) {
          await cmd('STARTTLS', [220]);
          socket = tls.connect({ socket, servername: host });
          buffer = '';
          await new Promise((res, rej) => {
            socket.once('secureConnect', res);
            socket.once('error', rej);
          });
          await cmd(`EHLO atelion.local`, [250]);
        }

        await cmd('AUTH LOGIN', [334]);
        await cmd(Buffer.from(user).toString('base64'), [334]);
        await cmd(Buffer.from(pass).toString('base64'), [235]);
        await cmd(`MAIL FROM:<${envelopeFrom}>`, [250]);
        await cmd(`RCPT TO:<${to}>`, [250, 251]);
        await cmd('DATA', [354]);

        const boundary = `=_atelion_${crypto.randomBytes(12).toString('hex')}`;
        const mimeHeaders = [
          `From: ${fromHeader}`,
          `To: <${to}>`,
          ...(replyTo ? [`Reply-To: <${replyTo}>`] : []),
          `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`,
          `MIME-Version: 1.0`,
          `Content-Type: multipart/alternative; boundary="${boundary}"`,
          '',
          `--${boundary}`,
          `Content-Type: text/plain; charset="UTF-8"`,
          `Content-Transfer-Encoding: base64`,
          '',
          Buffer.from(text, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n'),
          `--${boundary}`,
          `Content-Type: text/html; charset="UTF-8"`,
          `Content-Transfer-Encoding: base64`,
          '',
          Buffer.from(html, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n'),
          `--${boundary}--`,
          ''
        ].join('\r\n');

        const stuffed = mimeHeaders.replace(/\r?\n\./g, '\r\n..');
        socket.write(`${stuffed}\r\n.\r\n`);
        const dataResp = await readResponse();
        if (dataResp.code !== 250) {
          throw new Error(`SMTP DATA failed (${dataResp.code}): ${dataResp.message}`);
        }
        try { await cmd('QUIT', [221]); } catch {}
        clearTimeout(timeout);
        if (!settled) {
          settled = true;
          try { socket.end(); } catch {}
          resolve({ accepted: [to] });
        }
      } catch (err) {
        clearTimeout(timeout);
        fail(err);
      }
    });
  });
}

function formatResponsesRows(responses) {
  const labelMap = {
    companyName: 'Company / Brand Name',
    businessName: 'Business Name',
    websiteType: 'Website Type',
    designRequirements: 'Design Requirements',
    approxPages: 'Approximate Number of Pages',
    referenceUrls: 'Reference Website URLs',
    requiredFeatures: 'Required Features',
    existingDesign: 'Existing Design',
    currentWebsiteUrl: 'Current Website URL',
    requiredIntegrations: 'Required Integrations',
    businessIndustry: 'Business Industry',
    automationTargets: 'Areas to Automate',
    currentWorkflow: 'Current Workflow Description',
    preferredPlatform: 'Preferred Platform',
    existingTools: 'Existing Tools / Software',
    estimatedBudget: 'Estimated Budget',
    expectedTimeline: 'Expected Timeline'
  };

  return Object.entries(responses)
    .filter(([, val]) => {
      if (Array.isArray(val)) return val.length > 0;
      return Boolean(String(val || '').trim());
    })
    .map(([key, val]) => ({
      label: labelMap[key] || key,
      value: Array.isArray(val) ? val.join(', ') : String(val)
    }));
}

function buildEmails(record) {
  const rows = formatResponsesRows(record.responses);
  const rowsHtml = rows
    .map(
      (r) => `
      <tr>
        <td style="padding:10px 14px;border-bottom:1px solid #ECEAE4;color:#6E6E6A;font-size:13px;vertical-align:top;width:36%;font-weight:500;">${escapeHtml(r.label)}</td>
        <td style="padding:10px 14px;border-bottom:1px solid #ECEAE4;color:#141414;font-size:13px;vertical-align:top;white-space:pre-wrap;">${escapeHtml(r.value)}</td>
      </tr>`
    )
    .join('');

  const rowsText = rows.map((r) => `${r.label}: ${r.value}`).join('\n');

  const ownerSubject = `[Atelion Inquiry ${record.inquiryId}] ${record.service} — ${record.fullName}`;
  const ownerHtml = `
    <div style="background:#F4F3EF;padding:32px 16px;font-family:Inter,-apple-system,sans-serif;color:#141414;">
      <div style="max-width:620px;margin:0 auto;background:#FAF9F6;border:1px solid rgba(20,20,20,0.08);border-radius:16px;padding:28px;">
        <p style="margin:0 0 6px;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:#EA580C;font-weight:600;">New Project Inquiry</p>
        <h2 style="margin:0 0 14px;font-size:22px;letter-spacing:-0.02em;">${escapeHtml(record.service)}</h2>
        <p style="margin:0 0 20px;font-size:13px;color:#6E6E6A;">
          <strong>Inquiry ID:</strong> ${escapeHtml(record.inquiryId)} &nbsp;|&nbsp;
          <strong>Submitted:</strong> ${escapeHtml(record.createdAt)}
        </p>
        <table style="width:100%;border-collapse:collapse;background:#FFFFFF;border-radius:12px;overflow:hidden;border:1px solid #ECEAE4;">
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #ECEAE4;color:#6E6E6A;font-size:13px;font-weight:500;">Client Name</td>
            <td style="padding:10px 14px;border-bottom:1px solid #ECEAE4;color:#141414;font-size:13px;">${escapeHtml(record.fullName)}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #ECEAE4;color:#6E6E6A;font-size:13px;font-weight:500;">Email Address</td>
            <td style="padding:10px 14px;border-bottom:1px solid #ECEAE4;color:#141414;font-size:13px;">${escapeHtml(record.email)}</td>
          </tr>
          ${rowsHtml}
        </table>
      </div>
    </div>
  `;
  const ownerText = `New Atelion Project Inquiry\nID: ${record.inquiryId}\nService: ${record.service}\nSubmitted: ${record.createdAt}\nClient: ${record.fullName} <${record.email}>\n\n${rowsText}`;

  const clientSubject = `We received your ${record.service} inquiry (${record.inquiryId}) — Atelion`;
  const clientHtml = `
    <div style="background:#F4F3EF;padding:32px 16px;font-family:Inter,-apple-system,sans-serif;color:#141414;">
      <div style="max-width:620px;margin:0 auto;background:#FAF9F6;border:1px solid rgba(20,20,20,0.08);border-radius:16px;padding:28px;">
        <p style="margin:0 0 6px;font-size:11px;letter-spacing:0.08em;text-transform:uppercase;color:#EA580C;font-weight:600;">Atelion Studio</p>
        <h2 style="margin:0 0 12px;font-size:22px;letter-spacing:-0.02em;">Thank you, ${escapeHtml(record.fullName)}.</h2>
        <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#52524E;">
          We've received your <strong>${escapeHtml(record.service)}</strong> project inquiry and assigned it reference <strong>${escapeHtml(record.inquiryId)}</strong>. Our team will review your requirements and get back to you within 24–48 hours.
        </p>
        <table style="width:100%;border-collapse:collapse;background:#FFFFFF;border-radius:12px;overflow:hidden;border:1px solid #ECEAE4;margin-bottom:20px;">
          ${rowsHtml}
        </table>
        <p style="margin:0;font-size:12px;color:#8C8C88;">
          Atelion — Think. Plan. Create. &middot; Noida &middot; ${escapeHtml(OWNER_EMAIL)}
        </p>
      </div>
    </div>
  `;
  const clientText = `Hi ${record.fullName},\n\nThank you for contacting Atelion Studio! We received your ${record.service} inquiry (Reference: ${record.inquiryId}) on ${record.createdAt}.\n\nSummary:\n${rowsText}\n\nWe will reply within 24-48 hours.\nAtelion Studio (${OWNER_EMAIL})`;

  return {
    owner: { to: OWNER_EMAIL, subject: ownerSubject, html: ownerHtml, text: ownerText, replyTo: record.email },
    client: { to: record.email, subject: clientSubject, html: clientHtml, text: clientText, replyTo: OWNER_EMAIL }
  };
}

async function dispatchEmailNotifications(record, dbStore) {
  const activeStore = dbStore || (await getStore());
  const provider = isResendConfigured() ? 'resend' : (isSmtpConfigured() ? 'smtp' : 'none');
  const emails = buildEmails(record);
  const now = new Date().toISOString();

  if (provider === 'none') {
    const msg = 'No SMTP or Resend API credentials configured in server environment.';
    await activeStore.logEmail({
      inquiryId: record.inquiryId,
      recipientRole: 'owner',
      recipientEmail: emails.owner.to,
      subject: emails.owner.subject,
      provider: 'none',
      status: 'not_configured',
      errorMessage: msg,
      createdAt: now
    });
    await activeStore.logEmail({
      inquiryId: record.inquiryId,
      recipientRole: 'client',
      recipientEmail: emails.client.to,
      subject: emails.client.subject,
      provider: 'none',
      status: 'not_configured',
      errorMessage: msg,
      createdAt: now
    });
    return {
      provider: 'none',
      ownerStatus: 'not_configured',
      clientStatus: 'not_configured',
      error: msg
    };
  }

  const sendFn = provider === 'resend' ? sendViaResend : sendViaSmtp;
  let ownerStatus = 'failed';
  let clientStatus = 'failed';
  const errors = [];

  try {
    await sendFn(emails.owner);
    ownerStatus = 'sent';
    await activeStore.logEmail({
      inquiryId: record.inquiryId,
      recipientRole: 'owner',
      recipientEmail: emails.owner.to,
      subject: emails.owner.subject,
      provider,
      status: 'sent',
      errorMessage: '',
      createdAt: now
    });
  } catch (err) {
    const errMsg = err?.message || 'Owner notification email failed';
    errors.push(`Owner: ${errMsg}`);
    await activeStore.logEmail({
      inquiryId: record.inquiryId,
      recipientRole: 'owner',
      recipientEmail: emails.owner.to,
      subject: emails.owner.subject,
      provider,
      status: 'failed',
      errorMessage: errMsg,
      createdAt: now
    });
  }

  try {
    await sendFn(emails.client);
    clientStatus = 'sent';
    await activeStore.logEmail({
      inquiryId: record.inquiryId,
      recipientRole: 'client',
      recipientEmail: emails.client.to,
      subject: emails.client.subject,
      provider,
      status: 'sent',
      errorMessage: '',
      createdAt: now
    });
  } catch (err) {
    const errMsg = err?.message || 'Client confirmation email failed';
    errors.push(`Client: ${errMsg}`);
    await activeStore.logEmail({
      inquiryId: record.inquiryId,
      recipientRole: 'client',
      recipientEmail: emails.client.to,
      subject: emails.client.subject,
      provider,
      status: 'failed',
      errorMessage: errMsg,
      createdAt: now
    });
  }

  return {
    provider,
    ownerStatus,
    clientStatus,
    error: errors.join(' | ')
  };
}

/* =========================================================
   6. AUTHENTICATION, COOKIES & RATE LIMITING
   ========================================================= */
const COOKIE_NAME = 'atelion_admin_session';
const loginAttempts = new Map(); // ip -> { count, resetAt }
const inquiryRateLimits = new Map(); // ip -> { count, resetAt }

function checkInquiryRateLimit(ip) {
  const now = Date.now();
  if (inquiryRateLimits.size > 5000) {
    for (const [k, v] of inquiryRateLimits.entries()) {
      if (now > v.resetAt) inquiryRateLimits.delete(k);
    }
  }
  const entry = inquiryRateLimits.get(ip);
  if (!entry || now > entry.resetAt) {
    inquiryRateLimits.set(ip, { count: 1, resetAt: now + 5 * 60 * 1000 });
    return true;
  }
  if (entry.count >= 15) return false;
  entry.count += 1;
  return true;
}

function isHttpsRequest(req) {
  return String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https' || Boolean(req.socket?.encrypted);
}

function checkLoginRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 0, resetAt: now + 15 * 60 * 1000 });
    return true;
  }
  return entry.count < 10;
}

function recordFailedLogin(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  entry.count += 1;
  loginAttempts.set(ip, entry);
}

function safeEqualString(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function createSessionToken(username) {
  const payload = {
    sub: username,
    iat: Date.now(),
    exp: Date.now() + 12 * 60 * 60 * 1000 // 12 hours
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [encoded, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  if (!safeEqualString(sig, expectedSig)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = decodeURIComponent(part.slice(idx + 1).trim());
    out[k] = v;
  }
  return out;
}

function requireAdmin(req) {
  if (!ADMIN_PASSWORD) return null;
  const cookies = parseCookies(req);
  return verifySessionToken(cookies[COOKIE_NAME]);
}

/* =========================================================
   7. HTTP HELPERS & STATIC FILE ROUTING
   ========================================================= */
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp'
};

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 128 * 1024) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg']);

function cacheStaticEntry(cache, route, fullPath) {
  if (!fs.existsSync(fullPath)) return;
  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) return;
  const ext = path.extname(fullPath).toLowerCase();
  const raw = fs.readFileSync(fullPath);
  const gzip = COMPRESSIBLE_EXTS.has(ext) ? zlib.gzipSync(raw, { level: 6 }) : null;
  const etag = `"${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`;
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl = route.startsWith('/assets/') ? 'public, max-age=86400' : 'public, max-age=60';
  cache.set(route, { raw, gzip, etag, contentType, cacheControl });
}

function buildStaticCache(dir, baseRoute = '', cache = new Map()) {
  if (!fs.existsSync(dir)) return cache;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    const route = `${baseRoute}/${entry.name}`;
    if (entry.isDirectory()) {
      buildStaticCache(fullPath, route, cache);
    } else if (entry.isFile()) {
      cacheStaticEntry(cache, route, fullPath);
    }
  }
  return cache;
}

function loadStaticCache() {
  const candidates = [PUBLIC_DIR, path.join(process.cwd(), 'public')];
  const cache = new Map();
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      buildStaticCache(dir, '', cache);
      if (cache.size > 0) break;
    }
  }

  // Explicit literal paths ensure serverless file tracers bundle all static assets.
  const literalAssets = [
    ['/index.html', path.join(ROOT_DIR, 'public/index.html')],
    ['/admin.html', path.join(ROOT_DIR, 'public/admin.html')],
    ['/assets/about-studio.jpg', path.join(ROOT_DIR, 'public/assets/about-studio.jpg')],
    ['/assets/atelion-logo.png', path.join(ROOT_DIR, 'public/assets/atelion-logo.png')],
    ['/assets/service-ai-automation.jpg', path.join(ROOT_DIR, 'public/assets/service-ai-automation.jpg')],
    ['/assets/service-website-design.jpg', path.join(ROOT_DIR, 'public/assets/service-website-design.jpg')],
    ['/assets/service-website-dev.jpg', path.join(ROOT_DIR, 'public/assets/service-website-dev.jpg')]
  ];
  for (const [route, fullPath] of literalAssets) {
    if (!cache.has(route)) {
      cacheStaticEntry(cache, route, fullPath);
    }
  }
  return cache;
}

const STATIC_CACHE = loadStaticCache();

function generateInquiryId() {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `ATL-${datePart}-${randPart}`;
}

/* =========================================================
   8. HTTP SERVER ROUTES
   ========================================================= */
async function handleRequest(req, res) {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;
  const method = (req.method || 'GET').toUpperCase();
  const clientIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').toString().split(',')[0].trim();

  try {
    /* ---------- HEALTH CHECK ---------- */
    if ((method === 'GET' || method === 'HEAD') && pathname === '/health') {
      const dbStore = await getStore();
      return sendJson(res, 200, {
        ok: true,
        storageBackend: dbStore.backend,
        uptimeSeconds: Math.round(process.uptime())
      });
    }

    /* ---------- PUBLIC CONFIG ---------- */
    if (method === 'GET' && pathname === '/api/config') {
      const currencyCfg = getCurrencyConfig(urlObj.searchParams.get('currency'));
      const storageBackend = await getStore().then((s) => s.backend).catch(() => 'unconfigured');
      return sendJson(res, 200, {
        currency: currencyCfg.code,
        currencySymbol: currencyCfg.symbol,
        supportedCurrencies: Object.keys(CURRENCY_CONFIGS),
        budgetOptionsByCurrency: Object.fromEntries(
          Object.entries(CURRENCY_CONFIGS).map(([k, v]) => [k, v.options])
        ),
        budgetOptions: currencyCfg.options,
        services: VALID_SERVICES,
        storageBackend,
        emailTransportConfigured: isResendConfigured() || isSmtpConfigured()
      });
    }

    /* ---------- SUBMIT PROJECT INQUIRY ---------- */
    if (method === 'POST' && pathname === '/api/inquiries') {
      if (!checkInquiryRateLimit(clientIp)) {
        return sendJson(res, 429, {
          ok: false,
          error: 'Too many submissions from your connection. Please wait a few minutes and try again.'
        });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }

      const validation = validateInquiryPayload(body);
      if (!validation.ok) {
        return sendJson(res, validation.status, { ok: false, error: validation.error });
      }

      const dbStore = await getStore();
      const data = validation.data;
      const payloadHash = crypto
        .createHash('sha256')
        .update(JSON.stringify({ service: data.service, email: data.email, responses: data.responses }))
        .digest('hex');

      // Duplicate submission protection: idempotency key
      if (data.idempotencyKey) {
        const existingByKey = await dbStore.findByIdempotencyKey(data.idempotencyKey);
        if (existingByKey) {
          return sendJson(res, 409, {
            ok: false,
            duplicate: true,
            inquiryId: existingByKey.inquiryId,
            error: `This inquiry has already been submitted (Reference: ${existingByKey.inquiryId}).`
          });
        }
      }

      // Duplicate submission protection: identical payload within last 60 seconds
      const cutoffIso = new Date(Date.now() - 60 * 1000).toISOString();
      const recentDuplicate = await dbStore.findRecentDuplicate(data.email, payloadHash, cutoffIso);
      if (recentDuplicate) {
        return sendJson(res, 409, {
          ok: false,
          duplicate: true,
          inquiryId: recentDuplicate.inquiryId,
          error: `A duplicate submission was detected. Your inquiry (${recentDuplicate.inquiryId}) is already saved.`
        });
      }

      const inquiryId = generateInquiryId();
      const now = new Date().toISOString();
      const userAgent = cleanStr(req.headers['user-agent'] || '', 300);

      await dbStore.createInquiry({
        inquiryId,
        idempotencyKey: data.idempotencyKey,
        payloadHash,
        service: data.service,
        fullName: data.fullName,
        email: data.email,
        companyName: data.companyName,
        estimatedBudget: data.estimatedBudget,
        expectedTimeline: data.expectedTimeline,
        currency: data.currency,
        responses: data.responses,
        status: 'new',
        ipAddress: clientIp,
        userAgent,
        createdAt: now,
        updatedAt: now
      });

      const record = {
        inquiryId,
        service: data.service,
        fullName: data.fullName,
        email: data.email,
        companyName: data.companyName,
        estimatedBudget: data.estimatedBudget,
        expectedTimeline: data.expectedTimeline,
        currency: data.currency,
        responses: data.responses,
        createdAt: now
      };

      const emailResult = await dispatchEmailNotifications(record, dbStore);
      await dbStore.updateEmailStatus(inquiryId, emailResult, new Date().toISOString());

      return sendJson(res, 201, {
        ok: true,
        inquiryId,
        service: data.service,
        storageBackend: dbStore.backend,
        createdAt: now,
        emailDelivery: {
          provider: emailResult.provider,
          owner: emailResult.ownerStatus,
          client: emailResult.clientStatus,
          error: emailResult.error || undefined
        }
      });
    }

    /* ---------- ADMIN AUTH ---------- */
    if (method === 'POST' && pathname === '/api/admin/login') {
      if (!ADMIN_PASSWORD) {
        return sendJson(res, 500, { ok: false, error: 'ADMIN_PASSWORD is not configured on the server.' });
      }
      if (!checkLoginRateLimit(clientIp)) {
        return sendJson(res, 429, { ok: false, error: 'Too many login attempts. Please wait 15 minutes.' });
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
      const username = cleanStr(body.username, 80);
      const password = String(body.password || '');

      if (!safeEqualString(username, ADMIN_USERNAME) || !safeEqualString(password, ADMIN_PASSWORD)) {
        recordFailedLogin(clientIp);
        return sendJson(res, 401, { ok: false, error: 'Invalid username or password.' });
      }

      loginAttempts.delete(clientIp);
      const token = createSessionToken(username);
      const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
      const cookie = `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secureFlag}`;
      return sendJson(res, 200, { ok: true, username }, { 'Set-Cookie': cookie });
    }

    if (method === 'POST' && pathname === '/api/admin/logout') {
      const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
      const clearCookie = `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureFlag}`;
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie });
    }

    if (method === 'GET' && pathname === '/api/admin/me') {
      const session = requireAdmin(req);
      if (!session) return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return sendJson(res, 200, { ok: true, username: session.sub });
    }

    /* ---------- ADMIN INQUIRIES MANAGEMENT ---------- */
    if (pathname.startsWith('/api/admin/inquiries')) {
      const session = requireAdmin(req);
      if (!session) return sendJson(res, 401, { ok: false, error: 'Unauthorized' });

      const dbStore = await getStore();

      if (method === 'GET' && pathname === '/api/admin/inquiries') {
        const serviceFilter = cleanStr(urlObj.searchParams.get('service'), 80);
        const statusFilter = cleanStr(urlObj.searchParams.get('status'), 40);
        const queryFilter = cleanStr(urlObj.searchParams.get('q'), 120);

        const result = await dbStore.listInquiries({
          service: VALID_SERVICES.includes(serviceFilter) ? serviceFilter : '',
          status: VALID_STATUSES.includes(statusFilter) ? statusFilter : '',
          q: queryFilter
        });

        return sendJson(res, 200, {
          ok: true,
          summary: result.summary,
          storageBackend: dbStore.backend,
          emailTransportConfigured: isResendConfigured() || isSmtpConfigured(),
          inquiries: result.inquiries
        });
      }

      const idMatch = pathname.match(/^\/api\/admin\/inquiries\/([A-Za-z0-9-]+)(?:\/(resend-emails))?$/);
      if (idMatch) {
        const inquiryId = idMatch[1];
        const action = idMatch[2];
        const existing = await dbStore.getInquiryById(inquiryId);
        if (!existing) {
          return sendJson(res, 404, { ok: false, error: 'Inquiry not found.' });
        }

        if (method === 'POST' && action === 'resend-emails') {
          const emailResult = await dispatchEmailNotifications(existing, dbStore);
          await dbStore.updateEmailStatus(inquiryId, emailResult, new Date().toISOString());
          return sendJson(res, 200, { ok: true, emailDelivery: emailResult });
        }

        if (method === 'PATCH' && !action) {
          const body = await readJsonBody(req);
          const nextStatus = cleanStr(body.status, 40);
          if (!VALID_STATUSES.includes(nextStatus)) {
            return sendJson(res, 400, { ok: false, error: `Status must be one of: ${VALID_STATUSES.join(', ')}` });
          }
          const updatedAt = new Date().toISOString();
          await dbStore.updateInquiryStatus(inquiryId, nextStatus, updatedAt);
          return sendJson(res, 200, { ok: true, inquiryId, status: nextStatus, updatedAt });
        }

        if (method === 'DELETE' && !action) {
          await dbStore.deleteInquiry(inquiryId);
          return sendJson(res, 200, { ok: true, deleted: inquiryId });
        }
      }
    }

    /* ---------- STATIC FILE SERVING (WITH SENSITIVE PATH BLOCKING) ---------- */
    if (method !== 'GET' && method !== 'HEAD') {
      return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    }

    let reqPath = decodeURIComponent(pathname);
    if (reqPath === '/' || reqPath === '/index.html' || reqPath === '/yohaku_brand_editorial_studio.html') {
      reqPath = '/index.html';
    } else if (reqPath === '/admin' || reqPath === '/admin/') {
      reqPath = '/admin.html';
    }

    // Never expose server code, env files, database, or dotfiles
    const normalized = path.posix.normalize(reqPath);
    const segments = normalized.split('/').filter(Boolean);
    const blockedNames = new Set(['src', 'server.mjs', 'db.mjs', 'package.json', 'package-lock.json', 'data', 'node_modules']);
    if (
      segments.some((s) => s.startsWith('.') || blockedNames.has(s)) ||
      normalized.includes('..')
    ) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Forbidden');
    }

    const cached = STATIC_CACHE.get(normalized);
    if (!cached) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }

    if (req.headers['if-none-match'] === cached.etag) {
      res.writeHead(304, {
        ETag: cached.etag,
        'Cache-Control': cached.cacheControl
      });
      return res.end();
    }

    const acceptsGzip = cached.gzip && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    const bodyBuf = acceptsGzip ? cached.gzip : cached.raw;
    res.writeHead(200, {
      'Content-Type': cached.contentType,
      'Content-Length': bodyBuf.length,
      'Cache-Control': cached.cacheControl,
      ETag: cached.etag,
      ...(acceptsGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin'
    });
    if (method === 'HEAD') return res.end();
    res.end(bodyBuf);
  } catch (err) {
    console.error('[Atelion Server Error]', err);
    return sendJson(res, 500, { ok: false, error: err?.message || 'Internal server error' });
  }
}

const server = http.createServer(handleRequest);

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const store = await getStore();
  server.listen(PORT, HOST, () => {
    console.log(`[Atelion] Server listening on http://${HOST}:${PORT} (storage: ${store.backend})`);
    console.log(`[Atelion] Main site: http://localhost:${PORT}/`);
    console.log(`[Atelion] Admin dashboard: http://localhost:${PORT}/admin`);
  });

  const shutdown = async () => {
    server.close(async () => {
      try { await store.close(); } catch {}
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export { server, handleRequest, getStore, validateInquiryPayload, getCurrencyConfig };
export default handleRequest;
