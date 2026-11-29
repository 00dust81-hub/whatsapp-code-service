-- ══════════════════════════════════════════════════════════════════════
-- WhatsApp-code phone login — Supabase SQL
-- متجر د. صلاح زعرب — الدخول برقم الهاتف (كود واتساب)
-- ══════════════════════════════════════════════════════════════════════
-- HOW TO RUN: Supabase Dashboard → SQL Editor → paste this whole file →
-- Run. Run it once; it is safe to run again (IF NOT EXISTS / OR REPLACE).
--
-- WHAT IT CREATES:
--   • table public.phone_codes — one row per code sent (phone, SHA-256 hash
--     of the code, expiry, attempt counter, used flag). The PLAIN code is
--     NEVER stored anywhere — only its SHA-256 hash.
--   • function public.request_phone_code(p_phone, p_code_hash) — SECURITY
--     DEFINER, callable by anon. Enforces max 3 codes per phone per hour,
--     inserts the row with a 10-minute expiry. Returns 'ok' or
--     'rate_limited' / 'invalid'.
--   • function public.verify_phone_code(p_phone, p_code_hash) — SECURITY
--     DEFINER, callable by anon. Finds the latest unused row for the phone,
--     fails after 5 wrong attempts, marks the row used on success.
--     Returns 'ok' / 'wrong_code' / 'expired' / 'not_found' /
--     'too_many_attempts' / 'invalid'.
--
-- SECURITY:
--   • RLS is ENABLED on the table and there are NO policies on it at all —
--     the anon key cannot SELECT, INSERT, UPDATE or DELETE any row directly.
--     The only way in is through the two SECURITY DEFINER functions, which
--     run as the table owner (postgres) and expose only what the login flow
--     needs. The functions never return a code or a hash.
--   • The Render service (whatsapp-code-service) is the only caller, and it
--     sends only hashes. The store never sees a code except the one the
--     customer types in.
-- ══════════════════════════════════════════════════════════════════════

-- ── Table ──────────────────────────────────────────────────────────────
create table if not exists public.phone_codes (
  id bigint generated always as identity primary key,
  phone text not null,
  code_hash text not null,
  expires_at timestamptz not null,
  attempts int not null default 0,
  used boolean not null default false,
  created_at timestamptz not null default now()
);

-- Latest code per phone is the hot lookup; keep it indexed.
create index if not exists phone_codes_phone_created_idx
  on public.phone_codes (phone, created_at desc);

-- RLS on, NO policies: anon cannot touch the table directly, ever.
alter table public.phone_codes enable row level security;

-- ── request_phone_code ─────────────────────────────────────────────────
-- One code per call. Max 3 codes per phone per rolling hour (including
-- codes already used or expired — they were still sent).
create or replace function public.request_phone_code(p_phone text, p_code_hash text)
returns text
language plpgsql
security definer
as $$
declare
  v_count int;
begin
  if p_phone is null or btrim(p_phone) = ''
     or p_code_hash is null or btrim(p_code_hash) = '' then
    return 'invalid';
  end if;

  select count(*) into v_count
    from public.phone_codes
    where phone = p_phone
      and created_at > now() - interval '1 hour';

  if v_count >= 3 then
    return 'rate_limited';
  end if;

  insert into public.phone_codes (phone, code_hash, expires_at)
    values (p_phone, p_code_hash, now() + interval '10 minutes');

  return 'ok';
end;
$$;

-- ── verify_phone_code ──────────────────────────────────────────────────
-- Checks the latest unused code for the phone. A wrong code increments
-- attempts; after 5 wrong attempts the code is dead ('too_many_attempts').
-- On success the code (and any other unused codes for this phone) is
-- marked used so it can never be replayed.
create or replace function public.verify_phone_code(p_phone text, p_code_hash text)
returns text
language plpgsql
security definer
as $$
declare
  v_row public.phone_codes%rowtype;
  v_attempts int;
begin
  if p_phone is null or btrim(p_phone) = ''
     or p_code_hash is null or btrim(p_code_hash) = '' then
    return 'invalid';
  end if;

  select * into v_row
    from public.phone_codes
    where phone = p_phone
      and used = false
    order by created_at desc
    limit 1;

  if v_row.id is null then
    return 'not_found';
  end if;

  if v_row.expires_at < now() then
    return 'expired';
  end if;

  if v_row.attempts >= 5 then
    return 'too_many_attempts';
  end if;

  if v_row.code_hash = p_code_hash then
    update public.phone_codes
      set used = true
      where phone = p_phone and used = false;
    return 'ok';
  else
    -- Wrong code: count the attempt; the 5th wrong attempt locks the code.
    update public.phone_codes
      set attempts = attempts + 1
      where id = v_row.id
      returning attempts into v_attempts;
    if v_attempts >= 5 then
      return 'too_many_attempts';
    end if;
    return 'wrong_code';
  end if;
end;
$$;

-- ── Grants: anon (and logged-in users) may CALL the functions only ─────
grant execute on function public.request_phone_code(text, text) to anon, authenticated;
grant execute on function public.verify_phone_code(text, text) to anon, authenticated;

-- ── Sanity check (run after this file; expect: ok / ok) ────────────────
-- select public.request_phone_code('+970599000000', 'testhash-not-a-real-code');
-- select public.verify_phone_code('+970599000000', 'wronghash');
-- (cleanup of the test row: delete from public.phone_codes where phone = '+970599000000';)
