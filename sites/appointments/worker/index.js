/**
 * Appointments API — a Cloudflare Worker (free plan is plenty).
 *
 * It exists because a static GitHub Pages site cannot send SMS: Twilio's API
 * needs your credentials, and anything in a page's JavaScript is public.
 *
 * Routes
 *   POST /request-code  { phone, slotStart (ISO), tz, org }
 *     -> { ok, windowStart, windowEnd, message }
 *   POST /verify        { phone, slotStart (ISO), tz, code }
 *     -> { ok, expiresAt, area } | { ok:false, code, error }
 *
 * There is no verification step: the code is just texted to the number, which
 * is enough for a single-person test. Nothing is stored, so no database or KV
 * namespace is needed.
 *
 * Secrets (wrangler secret put ...)
 *   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN       (twilio / twilio-verify)
 *   TWILIO_FROM                                 (twilio, E.164 sender)
 *   TWILIO_VERIFY_SERVICE_SID                   (twilio-verify, starts with VA)
 *   TEXTBEE_API_KEY, TEXTBEE_DEVICE_ID          (textbee; device id is optional)
 *   TEXTBELT_KEY                                (textbelt)
 *   OTP_SECRET                                  (required for POST /verify)
 *
 * Variables (wrangler.toml [vars])
 *   ORG_NAME, ALLOWED_ORIGINS (comma separated),
 *   PROVIDER ("twilio" | "twilio-verify" | "textbee" | "textbelt")
 */

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store'
};

const WINDOW_MIN = 10;
const MAX_DAYS_AHEAD = 120;
const MAX_PER_PHONE_PER_MIN = 1; // guards against a double-click costing you a second SMS

// Per-isolate only: Cloudflare may serve this from a fresh isolate at any time,
// so treat it as a courtesy limit rather than a security control.
const recentSends = new Map();

export default {
  async fetch(request, env) {
    const corsHeaders = corsFor(request, env);
    if (corsHeaders === null) {
      return json({ ok: false, error: 'Origin not allowed.' }, 403, {});
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (request.method !== 'POST') {
      return json({ ok: false, error: 'Method not allowed.' }, 405, corsHeaders);
    }

    const { pathname } = new URL(request.url);
    const route = pathname.replace(/\/+$/, '');
    if (route !== '/request-code' && route !== '/verify') {
      return json({ ok: false, error: 'Not found.' }, 404, corsHeaders);
    }

    let body;
    try {
      body = await request.json();
    } catch (err) {
      return json({ ok: false, error: 'Expected a JSON body.' }, 400, corsHeaders);
    }

    try {
      if (route === '/verify') return await verify(env, body, corsHeaders);
      return await requestCode(request, env, body, corsHeaders);
    } catch (err) {
      console.log('unhandled', err && err.stack ? err.stack : String(err));
      return json({ ok: false, error: 'Server error.' }, 500, corsHeaders);
    }
  }
};

/* ---------------------------------------------------------------- sending */

async function requestCode(request, env, body, corsHeaders) {
  const phone = toE164(body && body.phone);
  if (!phone) {
    return json({ ok: false, error: 'That phone number does not look right.' }, 400, corsHeaders);
  }

  const slot = parseSlot(body && body.slotStart);
  if (!slot) {
    return json({ ok: false, error: 'That appointment time does not look right.' }, 400, corsHeaders);
  }

  const tz = safeTimeZone(body && body.tz);
  const org = String((body && body.org) || env.ORG_NAME || 'Appointments').slice(0, 40);

  const now = Date.now();
  const last = recentSends.get(phone) || 0;
  if (now - last < 60000 / MAX_PER_PHONE_PER_MIN) {
    return json({ ok: false, error: 'A code was just sent to that number. Give it a minute.' }, 429, corsHeaders);
  }

  const provider = providerOf(env);
  // Twilio Verify makes and owns the code, and it expires 10 minutes after it is
  // sent, so the window is "now + 10" rather than relative to the slot.
  const usesVerify = provider === 'twilio-verify' || provider === 'verify';
  const windowStart = usesVerify ? new Date(now) : new Date(slot.getTime() - WINDOW_MIN * 60000);
  const windowEnd = usesVerify ? new Date(now + 10 * 60000) : new Date(slot.getTime() + WINDOW_MIN * 60000);
  const code = usesVerify ? null : await makeCode(env, phone, slot);
  const message = usesVerify ? '' :
    'Your one time code is ' + code +
    '. It will work between ' + formatTime(windowStart, tz) +
    ' and ' + formatTime(windowEnd, tz) + '. - ' + org;

  try {
    await sendSms(env, phone, message);
  } catch (err) {
    console.log('send failed', err && err.message ? err.message : String(err));
    return json({ ok: false, error: 'The text could not be sent. ' + publicSendHint(env) }, 502, corsHeaders);
  }

  recentSends.set(phone, now);
  if (recentSends.size > 500) recentSends.clear();

  return json({
    ok: true,
    windowStart: windowStart.toISOString(),
    windowEnd: windowEnd.toISOString(),
    message
  }, 200, corsHeaders);
}

async function sendSms(env, to, text) {
  const provider = providerOf(env);

  if (provider === 'twilio-verify' || provider === 'verify') {
    const sid = env.TWILIO_ACCOUNT_SID;
    const token = env.TWILIO_AUTH_TOKEN;
    const service = env.TWILIO_VERIFY_SERVICE_SID;
    if (!sid || !token || !service) {
      throw new Error('Verify is not configured: set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_VERIFY_SERVICE_SID.');
    }
    const res = await fetch('https://verify.twilio.com/v2/Services/' + service + '/Verifications', {
      method: 'POST',
      headers: {
        authorization: 'Basic ' + btoa(sid + ':' + token),
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ To: to, Channel: 'sms' })
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error('Verify HTTP ' + res.status + ': ' + detail.slice(0, 300));
    }
    return;
  }

  if (provider === 'textbee') {
    const key = env.TEXTBEE_API_KEY;
    if (!key) {
      throw new Error('Textbee is not configured: set TEXTBEE_API_KEY.');
    }
    const payload = { recipients: [to], message: text };
    if (env.TEXTBEE_DEVICE_ID) payload.deviceId = env.TEXTBEE_DEVICE_ID;
    const res = await fetch('https://api.textbee.dev/api/v1/gateway/send-sms', {
      method: 'POST',
      headers: { 'x-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error('Textbee HTTP ' + res.status + ': ' + detail.slice(0, 300));
    }
    return;
  }

  if (provider === 'textbelt') {
    const form = new URLSearchParams({
      phone: to,
      message: text,
      key: env.TEXTBELT_KEY || 'textbelt',
      sender: env.ORG_NAME || 'Appointments'
    });
    const res = await fetch('https://textbelt.com/text', { method: 'POST', body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw new Error('Textbelt: ' + (data.error || 'HTTP ' + res.status));
    }
    return;
  }

  const sid = env.TWILIO_ACCOUNT_SID;
  const token = env.TWILIO_AUTH_TOKEN;
  const from = env.TWILIO_FROM;
  if (!sid || !token || !from) {
    throw new Error('Twilio is not configured: set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM.');
  }

  const form = new URLSearchParams({ To: to, From: from, Body: text });
  const res = await fetch('https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Messages.json', {
    method: 'POST',
    headers: {
      authorization: 'Basic ' + btoa(sid + ':' + token),
      'content-type': 'application/x-www-form-urlencoded'
    },
    body: form
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error('Twilio HTTP ' + res.status + ': ' + detail.slice(0, 300));
  }
}

/* --------------------------------------------------------------- verifying */

// Returned only after a code checks out, so it never ships inside the page.
const AREA = {
  heading: 'Private area',
  lines: [
    'You are inside because a code for this slot was just checked and it is still inside its twenty-minute window.',
    'This text comes from the Worker after /verify succeeds. The page itself ships without it, so viewing source gets you nothing.',
    'When the countdown reaches zero the code stops working and the page locks itself again.'
  ]
};

const verifyAttempts = new Map(); // phone -> { count, resetAt }

async function verify(env, body, corsHeaders) {
  if (!env.OTP_SECRET) {
    return json({ ok: false, error: 'Verification is not set up: add an OTP_SECRET secret.' }, 500, corsHeaders);
  }

  const phone = toE164(body && body.phone);
  const slot = parseSlot(body && body.slotStart);
  const code = String((body && body.code) || '').trim();
  const tz = safeTimeZone(body && body.tz);

  if (!phone) return json({ ok: false, error: 'That phone number does not look right.' }, 400, corsHeaders);
  if (!slot) return json({ ok: false, error: 'That appointment time does not look right.' }, 400, corsHeaders);
  if (!/^\d{6}$/.test(code)) {
    return json({ ok: false, error: 'Enter the six-digit code from the text.' }, 400, corsHeaders);
  }

  const now = Date.now();
  const guard = verifyAttempts.get(phone) || { count: 0, resetAt: now + 600000 };
  if (now > guard.resetAt) {
    guard.count = 0;
    guard.resetAt = now + 600000;
  }
  if (guard.count >= 10) {
    return json({ ok: false, error: 'Too many wrong tries for that number. Wait ten minutes.' }, 429, corsHeaders);
  }

  const windowStart = new Date(slot.getTime() - WINDOW_MIN * 60000);
  const windowEnd = new Date(slot.getTime() + WINDOW_MIN * 60000);
  const windows = { windowStart: windowStart.toISOString(), windowEnd: windowEnd.toISOString() };

  if (now < windowStart.getTime()) {
    return json(Object.assign({
      ok: false,
      code: 'not_yet',
      error: 'That code is not active yet. It starts at ' + formatTime(windowStart, tz) + '.'
    }, windows), 409, corsHeaders);
  }
  if (now > windowEnd.getTime()) {
    return json(Object.assign({
      ok: false,
      code: 'expired',
      error: 'That code expired at ' + formatTime(windowEnd, tz) + '.'
    }, windows), 410, corsHeaders);
  }

  const expected = await hmacCode(env.OTP_SECRET, phone + '|' + slot.toISOString());
  if (!timingSafeEqual(expected, code)) {
    guard.count += 1;
    verifyAttempts.set(phone, guard);
    return json({ ok: false, code: 'mismatch', error: 'That code does not match. Check the text again.' }, 401, corsHeaders);
  }

  verifyAttempts.delete(phone);
  return json(Object.assign({
    ok: true,
    expiresAt: windowEnd.toISOString(),
    area: AREA
  }, windows), 200, corsHeaders);
}

/* ----------------------------------------------------------------- helpers */

function providerOf(env) {
  return (env.PROVIDER || (env.TEXTBELT_KEY ? 'textbelt' : 'twilio')).toLowerCase();
}

function publicSendHint(env) {
  const provider = providerOf(env);
  if (provider === 'twilio-verify' || provider === 'verify') {
    return 'Verify only sends to numbers verified in the console during trial; check the service SID too.';
  }
  if (provider === 'textbee') {
    return 'Check that the Android device is connected and the API key is right.';
  }
  return provider === 'twilio'
    ? 'Twilio trial accounts reject custom message bodies (error 572006) and only send to verified numbers.'
    : 'Check the Textbelt key and remaining quota.';
}

/* ----------------------------------------------------------------- helpers */

function json(payload, status, corsHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: Object.assign({}, JSON_HEADERS, corsHeaders || {})
  });
}

function corsFor(request, env) {
  const origin = request.headers.get('Origin') || '';
  if (!origin) return {}; // curl, server-to-server; no browser policy to satisfy

  const allowed = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const isLocal = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (!allowed.includes(origin) && !(isLocal && allowed.length > 0)) return null;

  return {
    'access-control-allow-origin': origin,
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-max-age': '86400',
    vary: 'origin'
  };
}

function toE164(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;

  if (value.startsWith('+')) {
    const digits = value.replace(/[\s().-]/g, '');
    return /^\+[1-9]\d{7,14}$/.test(digits) ? digits : null;
  }

  const digits = value.replace(/\D/g, '');
  if (digits.length === 10) return '+1' + digits; // US default
  if (digits.length === 11 && digits.startsWith('1')) return '+' + digits;
  return null;
}

function parseSlot(raw) {
  if (!raw) return null;
  const slot = new Date(String(raw));
  if (Number.isNaN(slot.getTime())) return null;
  if (slot.getMinutes() !== 0 || slot.getSeconds() !== 0) return null;

  const now = Date.now();
  if (slot.getTime() < now - 2 * 86400000) return null;
  if (slot.getTime() > now + MAX_DAYS_AHEAD * 86400000) return null;
  return slot;
}

function safeTimeZone(raw) {
  const tz = String(raw || 'UTC');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return tz;
  } catch (err) {
    return 'UTC';
  }
}

function formatTime(date, tz) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: safeTimeZone(tz),
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  }).format(date);
}

// Deterministic when OTP_SECRET is set: the same phone and slot always derive the
// same code, so /verify can check it without storing anything. That makes the code
// forgettable by design and it stops working once the slot window passes.
async function makeCode(env, phone, slot) {
  if (!env.OTP_SECRET) return randomCode();
  return hmacCode(env.OTP_SECRET, phone + '|' + slot.toISOString());
}

async function hmacCode(secret, data) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(data)));
  const n = ((sig[0] << 24) | (sig[1] << 16) | (sig[2] << 8) | sig[3]) >>> 0;
  return String(n % 1000000).padStart(6, '0');
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function randomCode() {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1000000).padStart(6, '0');
}
