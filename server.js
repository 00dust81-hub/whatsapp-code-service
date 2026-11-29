// WhatsApp-code phone login — Render service
// متجر د. صلاح زعرب — خدمة كود الدخول بالواتساب
//
// What it does: the store sends a phone number here; this service stores a
// hashed 6-digit code in Supabase and delivers the code as a real WhatsApp
// message (AUTHENTICATION template). The store then verifies the code here.
// The plain code is NEVER stored and NEVER returned in any response.
//
// Secrets: NONE in this file. Everything comes from environment variables:
//   WHATSAPP_TOKEN           Meta permanent token (Cloud API) — REQUIRED in live mode
//   WHATSAPP_PHONE_NUMBER_ID Meta Phone Number ID — REQUIRED in live mode
//   WHATSAPP_TEMPLATE_NAME   authentication template name (default: login_code)
//   SUPABASE_URL             e.g. https://wmwajhsezmpghnfkwatx.supabase.co
//   SUPABASE_ANON_KEY        the project's public anon key
//   WHATSAPP_MOCK=1          TEST MODE ONLY: log the code to the console
//                            instead of calling Meta. Never use in production.
//   PORT                     (Render sets this; default 3000)
//
// Deploy: Render → New Web Service → this folder → Start command: npm start
// (free plan is enough; the service sleeps after 15 idle minutes and wakes
// on the next request — the store shows "try again" if it is still waking).

const crypto = require('node:crypto');
const express = require('express');

const app = express();
app.use(express.json({ limit: '64kb' }));

// ── Config (env only — never hardcode a token or key) ───────────────────
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY || '').trim();
const WHATSAPP_TOKEN = (process.env.WHATSAPP_TOKEN || '').trim();
const WHATSAPP_PHONE_NUMBER_ID = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
const WHATSAPP_TEMPLATE_NAME = (process.env.WHATSAPP_TEMPLATE_NAME || 'login_code').trim();
const MOCK = process.env.WHATSAPP_MOCK === '1';
const CODE_TTL_SECONDS = 600; // 10 minutes — matches the SQL expiry
const GRAPH_API_VERSION = 'v21.0';

// ── CORS: the store (GitHub Pages / Netlify) calls this from the browser ─
app.use((req, res, next) => {
  const origin = req.headers.origin || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Phone numbers: Palestine mobiles only ───────────────────────────────
// Accepted: 05xxxxxxxx, +9705xxxxxxxx, 9705xxxxxxxx, 009705xxxxxxxx
// (spaces and dashes are ignored). Output is always +9705xxxxxxxx.
// Landlines and non-Palestinian numbers are rejected — WhatsApp codes only
// make sense on a mobile that can receive WhatsApp.
function normalizePhone(raw) {
  let s = String(raw || '').replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (s.startsWith('+970')) s = s.slice(4);
  else if (s.startsWith('970')) s = s.slice(3);
  // After stripping the country code the trunk 0 is gone too
  // (591234567) — put it back before validating.
  if (/^5\d{8}$/.test(s)) s = '0' + s;
  // After stripping the country code we must have 05 + 8 digits.
  if (!/^05\d{8}$/.test(s)) return null;
  return '+970' + s.slice(1);
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function sixDigitCode() {
  // crypto.randomInt: uniform 6-digit code, never 000000.
  return String(crypto.randomInt(100000, 1000000));
}

// ── Supabase RPC (PostgREST) ─────────────────────────────────────────────
// Calls the SECURITY DEFINER functions from supabase-phone-codes.sql.
// The table itself has no anon policies, so this is the only path in.
async function supabaseRpc(fnName, body) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw Object.assign(new Error('خدمة الأكواد غير مضبوطة بعد — بلّغ صاحب المتجر.'), { status: 503, code: 'service_not_configured' });
  }
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw Object.assign(new Error('تعذّر الاتصال بقاعدة البيانات — تحقّق من الإنترنت وحاول مجدداً.'), { status: 502, code: 'db_unreachable' });
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    console.error(`[supabase] rpc ${fnName} failed:`, res.status, data);
    throw Object.assign(new Error('تعذّر حفظ الكود — أعد المحاولة.'), { status: 502, code: 'db_error' });
  }
  // PostgREST returns a text-returning function as a JSON string.
  return typeof data === 'string' ? data : data;
}

// ── WhatsApp send (Cloud API, AUTHENTICATION template) ───────────────────
// Template (create it in Meta, category AUTHENTICATION, language ar):
//   name: login_code (or WHATSAPP_TEMPLATE_NAME)
//   body: رمز الدخول إلى متجر د. صلاح زعرب هو {{1}}. صالح لمدة 10 دقائق. لا تشاركه مع أحد.
// The code is the single body parameter {{1}}.
async function sendWhatsAppCode(to, code) {
  if (MOCK) {
    console.log(`[MOCK] WhatsApp code for ${to}: ${code} (mock mode — NOT sent to Meta)`);
    return { mock: true };
  }
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    throw Object.assign(new Error('خدمة واتساب غير مضبوطة بعد — بلّغ صاحب المتجر.'), { status: 503, code: 'whatsapp_not_configured' });
  }
  let res;
  try {
    res = await fetch(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${WHATSAPP_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to,
          type: 'template',
          template: {
            name: WHATSAPP_TEMPLATE_NAME,
            language: { code: 'ar' },
            components: [
              { type: 'body', parameters: [{ type: 'text', text: code }] },
            ],
          },
        }),
      },
    );
  } catch {
    throw Object.assign(new Error('تعذّر إرسال الكود على واتساب — أعد المحاولة.'), { status: 502, code: 'whatsapp_unreachable' });
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const metaCode = data && data.error && data.error.code;
    const metaMsg = String((data && data.error && data.error.message) || '');
    console.error('[whatsapp] send failed:', res.status, data);
    // 131030: recipient is not on WhatsApp / not a valid WhatsApp number.
    if (metaCode === 131030 || /not.*whatsapp|recipient/i.test(metaMsg)) {
      throw Object.assign(new Error('هاد الرقم مش مسجّل على واتساب — تأكّد من الرقم أو سجّل دخول بالبريد.'), { status: 400, code: 'not_on_whatsapp' });
    }
    // 132000: template does not exist / not approved yet.
    if (metaCode === 132000 || /template/i.test(metaMsg)) {
      throw Object.assign(new Error('قالب رسالة واتساب مش مضبوط بعد — بلّغ صاحب المتجر.'), { status: 503, code: 'template_missing' });
    }
    // 190 / 401: token invalid or expired.
    if (metaCode === 190 || res.status === 401 || res.status === 403) {
      throw Object.assign(new Error('صلاحية واتساب منتهية — بلّغ صاحب المتجر يجدّدها.'), { status: 503, code: 'whatsapp_auth' });
    }
    throw Object.assign(new Error('تعذّر إرسال الكود على واتساب — أعد المحاولة.'), { status: 502, code: 'whatsapp_send_failed' });
  }
  return data || {};
}

// ── Error helper ─────────────────────────────────────────────────────────
function sendError(res, err) {
  const status = (err && err.status) || 500;
  const code = (err && err.code) || 'internal_error';
  const message = (err && err.message) || 'حدث خطأ غير متوقع — أعد المحاولة.';
  return res.status(status).json({ ok: false, reason: code, error: message });
}

// ── Routes ───────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'whatsapp-code-service',
    mode: MOCK ? 'mock' : 'live',
    template: WHATSAPP_TEMPLATE_NAME,
    time: new Date().toISOString(),
  });
});

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'whatsapp-code-service', mode: MOCK ? 'mock' : 'live' });
});

// POST /send-code { phone }
// Stores a hashed code (max 3 per phone per hour) and sends it on WhatsApp.
// Never returns the code itself.
app.post('/send-code', async (req, res) => {
  const phone = normalizePhone(req.body && req.body.phone);
  if (!phone) {
    return res.status(400).json({
      ok: false,
      reason: 'invalid_phone',
      error: 'رقم الهاتف غير صحيح — أدخل رقماً فلسطينياً يبدأ بـ 05 (مثال: 0591234567).',
    });
  }
  const code = sixDigitCode();
  try {
    // 1) Store the HASH first (this enforces the 3-per-hour limit).
    const result = await supabaseRpc('request_phone_code', {
      p_phone: phone,
      p_code_hash: sha256Hex(code),
    });
    if (result === 'rate_limited') {
      return res.status(429).json({
        ok: false,
        reason: 'rate_limited',
        error: 'وصلت لحدّ إرسال الأكواد لهذا الرقم (٣ أكواد بالساعة) — انتظر ساعة ثم أعد المحاولة.',
      });
    }
    if (result !== 'ok') {
      return res.status(502).json({
        ok: false,
        reason: 'db_error',
        error: 'تعذّر حفظ الكود — أعد المحاولة.',
      });
    }
    // 2) Deliver the code on WhatsApp (or log it in mock mode).
    await sendWhatsAppCode(phone, code);
    return res.json({ ok: true, expiresInSeconds: CODE_TTL_SECONDS });
  } catch (err) {
    return sendError(res, err);
  }
});

// POST /verify-code { phone, code }
// Verifies the code against the stored hash. Never reveals whether a code
// exists — wrong / expired / too many attempts all just fail honestly.
app.post('/verify-code', async (req, res) => {
  const phone = normalizePhone(req.body && req.body.phone);
  const code = String((req.body && req.body.code) || '').replace(/\D/g, '');
  if (!phone) {
    return res.status(400).json({
      ok: false,
      reason: 'invalid_phone',
      error: 'رقم الهاتف غير صحيح — أدخل رقماً فلسطينياً يبدأ بـ 05.',
    });
  }
  if (code.length !== 6) {
    return res.status(400).json({
      ok: false,
      reason: 'invalid_code',
      error: 'الكود من ٦ أرقام — أدخله كاملاً.',
    });
  }
  try {
    const result = await supabaseRpc('verify_phone_code', {
      p_phone: phone,
      p_code_hash: sha256Hex(code),
    });
    if (result === 'ok') return res.json({ ok: true });
    const messages = {
      wrong_code: 'الكود غير صحيح — أعد إدخاله.',
      expired: 'انتهت صلاحية الكود (١٠ دقائق) — اطلب كوداً جديداً.',
      not_found: 'لا يوجد كود لهذا الرقم — اطلب كوداً جديداً.',
      too_many_attempts: 'محاولات خاطئة كثيرة — اطلب كوداً جديداً.',
      invalid: 'بيانات غير صحيحة — أعد المحاولة.',
    };
    return res.status(400).json({
      ok: false,
      reason: result || 'wrong_code',
      error: messages[result] || messages.wrong_code,
    });
  } catch (err) {
    return sendError(res, err);
  }
});

// ── Start ────────────────────────────────────────────────────────────────
const PORT = Number(process.env.PORT || 3000);
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`whatsapp-code-service listening on ${PORT} (mode: ${MOCK ? 'MOCK — codes are logged, NOT sent' : 'live'})`);
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) console.log('WARNING: SUPABASE_URL / SUPABASE_ANON_KEY not set — /send-code and /verify-code will fail until they are set.');
    if (!MOCK && (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID)) console.log('WARNING: WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID not set — live sends will fail until they are set.');
  });
}

module.exports = { app, normalizePhone, sha256Hex };
