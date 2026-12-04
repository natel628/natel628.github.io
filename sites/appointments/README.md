# Appointments

A weekly appointment calendar with hourly slots from 10 AM to 5 PM. Picking a slot asks
for a mobile number and texts a six-digit one-time code that is good for **60 seconds**
after it is sent. `index.html` just books; `gate.html` uses the code to unlock a page.

- `index.html` — the page. Vanilla HTML/CSS/JS, no build step, works on GitHub Pages.
- `worker/` — optional Cloudflare Worker that actually sends the SMS, so no Twilio
  credentials ever reach the browser. It stores nothing: no database, no KV namespace.

## Demo mode (default)

`API_BASE` inside `index.html` is empty, so the page simulates the flow: it shows the
code on screen and books the slot in `localStorage`. No text is sent, no keys needed.

## Sending real texts

Deploy the worker — three commands, no storage to create first:

```bash
cd sites/appointments/worker

npx wrangler deploy                      # deploy the worker

npx wrangler secret put TWILIO_ACCOUNT_SID
npx wrangler secret put TWILIO_AUTH_TOKEN
npx wrangler secret put TWILIO_FROM      # your Twilio number, e.g. +15551234567
```

Rules from `wrangler.toml` are applied on the next `wrangler deploy`. Check
`ALLOWED_ORIGINS` matches the page's origin (`https://natel628.github.io` and
`http://localhost:3000` are already listed).

Then set `API_BASE = 'https://appointments-api.<subdomain>.workers.dev'` in `index.html`.

### Twilio trial limits (important)

- **Custom message bodies are blocked on a trial account.** The `Body` parameter has to
  be one of Twilio's predefined template names — `sms_2fa`,
  `sms_appointment_reminders`, `sms_order_confirmation`, `sms_delivery_updates` — and
  anything else fails with error `572006` "Invalid template name". Those templates carry
  fixed text, so a one-time code cannot be delivered from a trial account. Upgrading
  fixes it, and the upgrade includes another 100 free SMS; otherwise use Textbelt below.
- Trial accounts can only text numbers verified in the Twilio console, max 5 of them.
  Verify the phone you plan to test with under Phone Numbers → Verified Caller IDs.
- 100 free SMS for 30 days, then the trial expires.
- US A2P 10DLC registration requires a paid account, and a US long code needs it before
  carriers reliably deliver. A verified toll-free number avoids 10DLC but needs its own
  toll-free verification.

### Twilio Verify (works on a trial account, no card)

Verify is the one Twilio product that delivers a real code without upgrading: 40 free
verifications on trial, max 35 SMS per day, to verified numbers only. Set
`PROVIDER = "twilio-verify"`, create a Verify Service in the console
(Identity → Verify → Services, the SID starts with `VA`), and store it:

```bash
npx wrangler secret put TWILIO_VERIFY_SERVICE_SID
```

Trade-offs: the message text is Twilio's ("SAMPLE TEST: your verification code is
123456") rather than ours, and the code expires 10 minutes after sending instead of
running around the appointment slot. Upgrading the account is the only way to send the
custom body.

### Textbee (free, sends through your own Android phone)

Textbee turns an Android phone into an SMS gateway: your Worker posts the message, the
phone sends it from its own SIM. No account tier, no 10DLC, and the body is ours.

1. Create an account at textbee.dev, verify the email, install the APK (not on Play)
   and connect the phone (Connect this phone → Sign in with textbee → approve the code
   in the dashboard).
2. Dashboard → API Keys → Generate API Key.
3. `npx wrangler secret put TEXTBEE_API_KEY`, set `PROVIDER = "textbee"`, deploy.
   `TEXTBEE_DEVICE_ID` is optional and picks the phone when you have more than one.

Limits: the phone must be online with signal, and the message goes out on that SIM's
plan. The sender is the phone's own number, so texting that same phone may not arrive —
test with a second handset if you can.

### Free-ish alternative: Textbelt

Textbelt's public key claims one free text per day, but it currently refuses US numbers
("free SMS are disabled for this country due to abuse"), so it is not a working option
for a US test. Prepaid credit or an upgraded Twilio account is. Set
`PROVIDER = "textbelt"` and `TEXTBELT_KEY` (use `textbelt` for the free key) instead of
the Twilio secrets. Same worker, same page.

## Gate page (`gate.html`)

A second page that behaves like a members area: pick a slot, get a code by text, type it
in, and the content unlocks until that code's window closes. Booking is the same calendar
as `index.html` and shares its booked-slots store.

The gate is enforced by the Worker, not the page:

- `POST /verify` takes `{ ticket, code }`, checks the signed issue time is under 60 seconds
  old, and only then returns `area` — the text of the private section. That text is not in
  `gate.html`, so viewing source only ever shows the lock screen.
- `/request-code` returns a `ticket`: base64 payload `{ phone, slot, issuedAt }` plus an
  HMAC-SHA256 signature from `OTP_SECRET`. The page cannot edit its own deadline, and the
  worker needs no storage. The code itself is `HMAC(OTP_SECRET, phone|slot|issuedAt)`
  reduced to six digits, so it is bound to that phone and that send.
- Ten wrong tries per number per ten minutes, and the page locks itself when the countdown
  hits zero.

Add the secret and deploy:

```bash
npx wrangler secret put OTP_SECRET      # any long random string
npx wrangler deploy
```

Without `OTP_SECRET` the worker still sends codes (random ones), but `/verify` refuses with
a 500 instead of letting anyone through.

Caveat: this gates the *content*, not the site. Anything committed to the repo is public,
and a copied response body stays copied. Real access control needs sessions and
server-side routing.

## What this does not do

Bookings live in the browser's `localStorage`, so a slot taken on one device still looks
open on another, and the server does not reserve slots. That is fine for a one-person
test; add D1 or KV-backed slot records if two people must not collide.
