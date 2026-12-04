/**
 * Appointments API — a Cloudflare Worker (free plan is plenty).
 *
 * It exists because a static GitHub Pages site cannot send SMS: Twilio's API
 * needs your credentials, and anything in a page's JavaScript is public.
 *
 * Routes
 *   POST /request-code  { phone, slotStart (ISO), tz, org }
 *     -> { ok, ticket, expiresAt, windowStart, windowEnd, message }
 *   POST /verify        { ticket, tz, code }
 *     -> { ok, expiresAt, area } | { ok:false, code, error }
 *
 * A code is good for CODE_TTL_MS after it is texted. The issue time travels back
 * to the page inside `ticket`, signed with OTP_SECRET, so /verify can trust it:
 * the page cannot extend its own deadline, and nothing has to be stored.
 *
 * Secrets (wrangler secret put ...)
 *   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN       (twilio / twilio-verify)
 *   TWILIO_FROM                                 (twilio, E.164 sender)
 *   TWILIO_VERIFY_SERVICE_SID                   (twilio-verify, starts with VA)
 *   TEXTBEE_API_KEY, TEXTBEE_DEVICE_ID          (textbee; device id is optional)
 *   TEXTBELT_KEY                                (textbelt)
 *   OTP_SECRET                                  (signs tickets and codes)
 *
 * Variables (wrangler.toml [vars])
 *   ORG_NAME, ALLOWED_ORIGINS (comma separated),
 *   PROVIDER ("twilio" | "twilio-verify" | "textbee" | "textbelt")
 */

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store'
};

const CODE_TTL_MS = 60 * 1000;
const MAX_DAYS_AHEAD = 120;
const MAX_PER_PHONE_PER_MIN = 1; // guards against a double-click costing you a second SMS
const MAX_VERIFY_TRIES = 10; // per phone per 10 minutes

// Per-isolate only: Cloudflare may serve this from a fresh isolate at any time,
// so treat it as a courtesy limit rather than a security control.
const recentSends = new Map();
const verifyAttempts = new Map();

// Returned only after a code checks out, so it never ships inside the page.
const AREA = {
  heading: 'Private area',
  lines: [
    'You are inside because a code was just checked against its one-minute deadline and it had not run out.',
    'This text comes from the Worker after /verify succeeds. The page itself ships without it, so viewing source gets you nothing.',
    'When the countdown reaches zero the code stops working and the page locks itself again.'
  ]
};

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
  const usesVerify = provider === 'twilio-verify' || provider === 'verify';
  const expiresAt = new Date(now + CODE_TTL_MS);

  // Twilio Verify makes and owns the code, so there is nothing for us to sign or
  // check. Every other provider sends a code we can verify ourselves.
  const code = usesVerify ? null : await makeCode(env, phone, slot, now);
  const ticket = usesVerify || !env.OTP_SECRET
    ? null
    : await makeTicket(env.OTP_SECRET, { p: phone, s: slot.toISOString(), i: now });

  const message = usesVerify ? '' :
    'Your one time code is ' + code +
    '. It works for one minute, until ' + formatClock(expiresAt, tz) + '. - ' + org;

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
    ticket,
    expiresAt: expiresAt.toISOString(),
    windowStart: new Date(now).toISOString(),
    windowEnd: expiresAt.toISOString(),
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

async function verify(env, body, corsHeaders) {
  if (!env.OTP_SECRET) {
    return json({ ok: false, error: 'Verification is not set up: add an OTP_SECRET secret.' }, 500, corsHeaders);
  }

  const code = String((body && body.code) || '').trim();
  const tz = safeTimeZone(body && body.tz);

  if (!/^\d{6}$/.test(code)) {
    return json({ ok: false, error: 'Enter the six-digit code from the text.' }, 400, corsHeaders);
  }

  const claim = await readTicket(env.OTP_SECRET, String((body && body.ticket) || ''));
  if (!claim) {
    return json({ ok: false, error: 'That booking could not be read. Book the slot again.' }, 400, corsHeaders);
  }

  const now = Date.now();
  const expiresAt = claim.i + CODE_TTL_MS;
  const deadline = { expiresAt: new Date(expiresAt).toISOString() };

  const guard = verifyAttempts.get(claim.p) || { count: 0, resetAt: now + 600000 };
  if (now > guard.resetAt) {
    guard.count = 0;
    guard.resetAt = now + 600000;
  }
  if (guard.count >= MAX_VERIFY_TRIES) {
    return json({ ok: false, error: 'Too many wrong tries for that number. Wait ten minutes.' }, 429, corsHeaders);
  }

  if (now > expiresAt) {
    return json(Object.assign({
      ok: false,
      code: 'expired',
      error: 'That code expired at ' + formatClock(new Date(expiresAt), tz) + '. Text yourself a new one.'
    }, deadline), 410, corsHeaders);
  }

  const expected = await hmacCode(env.OTP_SECRET, claimKey(claim.p, claim.s, claim.i));
  if (!timingSafeEqual(expected, code)) {
    guard.count += 1;
    verifyAttempts.set(claim.p, guard);
    return json({ ok: false, code: 'mismatch', error: 'That code does not match. Check the text again.' }, 401, corsHeaders);
  }

  verifyAttempts.delete(claim.p);
  return json(Object.assign({ ok: true, area: AREA }, deadline), 200, corsHeaders);
}

/* ----------------------------------------------------------------- helpers */

function claimKey(phone, slotIso, issuedAt) {
  return phone + '|' + slotIso + '|' + issuedAt;
}

async function makeCode(env, phone, slot, issuedAt) {
  if (!env.OTP_SECRET) return randomCode();
  return hmacCode(env.OTP_SECRET, claimKey(phone, slot.toISOString(), issuedAt));
}

async function makeTicket(secret, claim) {
  const payload = b64url(new TextEncoder().encode(JSON.stringify(claim)));
  return payload + '.' + b64url(await hmacBytes(secret, payload));
}

async function readTicket(secret, ticket) {
  const parts = String(ticket).split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;

  const expected = b64url(await hmacBytes(secret, parts[0]));
  if (!timingSafeEqual(expected, parts[1])) return null;

  try {
    const claim = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    if (!claim || typeof claim.p !== 'string' || typeof claim.s !== 'string' || typeof claim.i !== 'number') {
      return null;
    }
    return claim;
  } catch (err) {
    return null;
  }
}

async function hmacBytes(secret, data) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(data)));
}

async function hmacCode(secret, data) {
  const sig = await hmacBytes(secret, data);
  const n = ((sig[0] << 24) | (sig[1] << 16) | (sig[2] << 8) | sig[3]) >>> 0;
  return String(n % 1000000).padStart(6, '0');
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function b64url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
  const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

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

function formatClock(date, tz) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: safeTimeZone(tz),
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  }).format(date);
}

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

function randomCode() {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1000000).padStart(6, '0');
}
