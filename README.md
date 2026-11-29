# WhatsApp-code phone login — service + deployment guide
# متجر د. صلاح زعرب — الدخول برقم الهاتف (كود واتساب)

## What this is
A customer enters their Palestinian mobile on the store (`#/account` →
«الدخول برقم الهاتف»), a real 6-digit code arrives as a WhatsApp message,
they enter it, they are logged in — same customer record and «مكتبتي» as
Google login (provider `phone`). No email, no password.

## Files in this folder
- `server.js` — the Render service (Node + Express). No secrets in this file.
- `package.json` — `npm start` runs it. `npm test` runs the test suite.
- `test-service.js` — end-to-end tests (mock WhatsApp mode).
- `supabase-phone-codes.sql` — the database half. Run it ONCE in the
  Supabase SQL editor (Dashboard → SQL Editor → paste → Run).

## 1) Supabase (do this FIRST — the service fails without it)
Run `supabase-phone-codes.sql` in the Supabase SQL editor (project
`wmwajhsezmpghnfkwatx`). It creates:
- table `public.phone_codes` (phone, SHA-256 `code_hash`, 10-min expiry,
  attempt counter, used flag) — RLS ON with NO policies (anon cannot read
  or write it directly, ever).
- `request_phone_code(phone, code_hash)` — max 3 codes per phone per hour.
- `verify_phone_code(phone, code_hash)` — latest unused code, 5 wrong
  attempts lock it, success marks it used. Returns ok / wrong_code /
  expired / not_found / too_many_attempts.
- The plain code is NEVER stored — only its SHA-256 hash.

## 2) Meta — WhatsApp authentication template (done by Muse in the browser — the user does nothing)
In Meta Business → WhatsApp Manager → Message templates, create:
- **Name:** `login_code` (must match `WHATSAPP_TEMPLATE_NAME`)
- **Category:** Authentication
- **Language:** Arabic (`ar`)
- **Body:** `رمز الدخول إلى متجر د. صلاح زعرب هو {{1}}. صالح لمدة 10 دقائق. لا تشاركه مع أحد.`
  (`{{1}}` is the 6-digit code — the only variable. Meta reviews the
  template; it usually takes minutes to a few hours to approve.)
- The store's WhatsApp number must be the one linked to the Meta app
  (Phone Number ID). The permanent token + Phone Number ID are placed
  directly into the Render env vars by Muse (browser session) — NEVER
  written in any file, repo, or chat, and never reported back as values.

## 3) Render — deploy the service
- Render Dashboard → New → Web Service → connect the repo/folder
  (or deploy this folder as the service root).
- Runtime: Node. Build command: `npm install`. Start command: `npm start`.
- Free plan is enough (the service sleeps after 15 idle minutes and wakes
  on the next request; the store shows "try again" if it is still waking).
- Environment variables (Render → Environment):
  - `WHATSAPP_TOKEN` — Meta permanent token (secret — paste in Render only)
  - `WHATSAPP_PHONE_NUMBER_ID` — Meta Phone Number ID
  - `WHATSAPP_TEMPLATE_NAME` — `login_code` (or leave unset for the default)
  - `SUPABASE_URL` — `https://wmwajhsezmpghnfkwatx.supabase.co`
  - `SUPABASE_ANON_KEY` — the project's public anon key (public by design)
  - `PORT` — set automatically by Render
- Expected service URL: `https://whatsapp-code-service.onrender.com`
  (the store already points at this URL — if Render gives a different
  name, update `PHONE_CODE_SERVICE_URL` in `src/lib/customerAuth.js`
  and rebuild + redeploy the store).
- Health check: `GET /health` returns
  `{ok:true, service:"whatsapp-code-service", mode:"live"|"mock"}`.
- Test mode (WITHOUT credentials): set `WHATSAPP_MOCK=1` — the service
  logs each code to the console instead of calling Meta. Clearly labeled
  mock; never use it in production.

## 4) Store (already done — live on GitHub Pages)
- `src/lib/customerAuth.js`: `normalizePhone` / `validPhone`,
  `requestPhoneCode` / `verifyPhoneCode` (call the service),
  `completeExternalSignIn` accepts provider `'phone'` (phone as identifier;
  internal record key `phone-<digits>@phone.local`, phone shown in the UI).
- `src/pages/Account.jsx`: «الدخول برقم الهاتف» section below Google —
  phone input (05xxxxxxxx) → «أرسل لي الكود واتساب» → 6 code boxes →
  «تحقق ودخول». Honest Arabic errors for every failure (not on WhatsApp,
  too many codes, wrong/expired code, service unreachable).
- Deployed: commit `e7c30678f10dd8a8171c29e20aad013aebb5f210` on
  `00dust81-hub.github.io` main. Until the service is deployed, the phone
  section shows "تعذّر الوصول لخدمة الأكواد" honestly — email + Google
  login keep working untouched.

## Test results (proven, 2026-11-29)
- **Service tests (`test-service.js`, WHATSAPP_MOCK=1, in-process stub): 35/35 PASS** — all normalization forms + rejections; send stores a hashed row; correct verifies; reuse fails; wrong fails then correct still works; expired fails; 3/hour ok + 4th → 429; 5 wrong → too_many_attempts.
- **SQL tests (`test-sql.py`, real PostgreSQL): 17/17 PASS** — SQL file runs cleanly; anon SELECT on the table denied (RLS); anon CAN call both functions (SECURITY DEFINER).
- **PostgREST end-to-end (`test-service.js`, TEST_BACKEND=postgrest, real PostgREST 16.6 + real PostgreSQL 16): 32/32 PASS** — the full path service → PostgREST → Postgres → real SQL functions. (Local PostgREST serves RPC at `/rpc/...` vs Supabase's `/rest/v1/rpc/...`; the run used a tiny test-only path-stripping proxy — not part of the service.)
- **Store build:** rebuilt with inline Supabase env; dist bundle contains «الدخول برقم الهاتف», `whatsapp-code-service.onrender.com`, `phone.local`, `wmwajhsezmpghnfkwatx`; **live-verified on GitHub Pages** (bundle fetched, phone strings found at line 6323).

## Limits (honest)
- 3 codes per phone per hour, 10-minute code expiry, 5 wrong attempts lock.
- The Render free plan sleeps when idle (first request after sleep is slow).
- WhatsApp template must be APPROVED by Meta before any code can be sent.
- The service never sees a password and never stores a plain code.
