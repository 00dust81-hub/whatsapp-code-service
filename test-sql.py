#!/usr/bin/env python3
"""SQL tests for supabase-phone-codes.sql against a REAL PostgreSQL.

Run:  python3 test-sql.py
Spins up a throwaway local postgres via the `pgserver` package, creates the
anon/authenticated roles Supabase provides, runs the SQL file, then exercises
both functions exactly like the service would — including the RLS check that
anon cannot read the table directly.
"""
import hashlib
import subprocess
import sys
import tempfile

import pgserver

# Fresh data directory per run, so the 3-per-hour limit is measured cleanly
# (rows from a previous run would otherwise count against this run).
PG_DIR = tempfile.mkdtemp(prefix="pgtest-")
PSQL = "/usr/local/lib/python3.12/dist-packages/pgserver/pginstall/bin/psql"
SQL_FILE = "supabase-phone-codes.sql"

results = []


def check(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f" — {detail}" if detail else ""))


def sha(s):
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def main():
    srv = pgserver.get_server(PG_DIR)
    srv.ensure_postgres_running()
    uri = srv.get_uri()
    print("postgres up:", uri.split("@")[0] + "@...")

    def psql(sql):
        r = subprocess.run(
            [PSQL, uri, "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql],
            capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError(f"psql failed ({sql[:80]}…): {r.stderr.strip()}")
        return r.stdout.strip()

    def psql_file(path):
        r = subprocess.run(
            [PSQL, uri, "-v", "ON_ERROR_STOP=1", "-f", path],
            capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError(f"psql file failed: {r.stderr.strip()}")
        return r.stdout

    try:
        # Supabase provides these roles; create them locally first.
        psql("""DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        END $$;""")
        psql_file(SQL_FILE)
        check("SQL file runs cleanly (table + functions + grants)", True)

        phone = "+970591234567"
        code = "482917"
        code_hash = sha(code)

        # 1) request → ok, row stored with hash + ~10 min expiry
        out = psql(f"select public.request_phone_code('{phone}', '{code_hash}');")
        check("request_phone_code returns ok", out == "ok", out)
        row = psql(
            f"select code_hash, used, attempts, extract(epoch from (expires_at - now()))::int "
            f"from public.phone_codes where phone='{phone}' order by created_at desc limit 1;"
        ).split("|")
        check("row stored with the SHA-256 hash (not the code)",
              row[0] == code_hash and row[0] != code, (row[0] or "")[:16] + "…")
        check("row unused, 0 attempts, expires in ~600s",
              row[1] == "f" and row[2] == "0" and 540 < int(row[3]) <= 600,
              f"used={row[1]} attempts={row[2]} ttl={row[3]}s")

        # 2) wrong code → wrong_code, attempts increments
        out = psql(f"select public.verify_phone_code('{phone}', '{sha('000000')}');")
        check("wrong code → wrong_code", out == "wrong_code", out)
        attempts = psql(f"select attempts from public.phone_codes where phone='{phone}' order by created_at desc limit 1;")
        check("attempts incremented to 1", attempts == "1", attempts)

        # 3) correct code → ok, row marked used
        out = psql(f"select public.verify_phone_code('{phone}', '{code_hash}');")
        check("correct code → ok", out == "ok", out)
        used = psql(f"select used from public.phone_codes where phone='{phone}' order by created_at desc limit 1;")
        check("row marked used after success", used == "t", used)

        # 4) reuse → not_found (no unused row left)
        out = psql(f"select public.verify_phone_code('{phone}', '{code_hash}');")
        check("reused code → not_found", out == "not_found", out)

        # 5) expired code → expired
        phone_e = "+970595555555"
        psql(f"insert into public.phone_codes (phone, code_hash, expires_at) "
             f"values ('{phone_e}', '{sha('123456')}', now() - interval '1 minute');")
        out = psql(f"select public.verify_phone_code('{phone_e}', '{sha('123456')}');")
        check("expired code → expired", out == "expired", out)

        # 6) 3-per-hour limit: 3 requests ok, 4th → rate_limited
        phone_l = "+970596666666"
        r = [psql(f"select public.request_phone_code('{phone_l}', '{sha(c)}');")
             for c in ("111111", "222222", "333333", "444444")]
        check("3 requests in an hour succeed", r[:3] == ["ok", "ok", "ok"], ",".join(r[:3]))
        check("4th request in the hour → rate_limited", r[3] == "rate_limited", r[3])

        # 7) 5 wrong attempts → too_many_attempts, then even the right code fails
        phone_a = "+970597777777"
        right_hash = sha("777777")
        psql(f"select public.request_phone_code('{phone_a}', '{right_hash}');")
        last = ""
        for _ in range(5):
            last = psql(f"select public.verify_phone_code('{phone_a}', '{sha('000000')}');")
        check("5th wrong attempt → too_many_attempts", last == "too_many_attempts", last)
        out = psql(f"select public.verify_phone_code('{phone_a}', '{right_hash}');")
        check("correct code fails after the lock", out == "too_many_attempts", out)

        # 8) RLS: anon cannot read the table directly…
        anon_blocked = False
        try:
            psql("SET ROLE anon; SELECT count(*) FROM public.phone_codes;")
        except RuntimeError as e:
            anon_blocked = "permission denied" in str(e).lower()
        check("anon SELECT on the table is denied (RLS, no policies)", anon_blocked)
        # …but anon CAN call the functions (SECURITY DEFINER).
        # (psql prints "SET" for the SET ROLE line, so take the last line.)
        out = psql(f"SET ROLE anon; SELECT public.request_phone_code('+970598888888', '{sha('888888')}');").splitlines()[-1]
        check("anon can call request_phone_code (SECURITY DEFINER)", out == "ok", out)
        out = psql(f"SET ROLE anon; SELECT public.verify_phone_code('+970598888888', '{sha('888888')}');").splitlines()[-1]
        check("anon can call verify_phone_code (SECURITY DEFINER)", out == "ok", out)
    except Exception as e:  # noqa: BLE001
        print("TEST CRASH:", e)
        return 1
    finally:
        failed = [n for n, ok in results if not ok]
        print(f"\n{len(results) - len(failed)}/{len(results)} SQL checks passed.")
        for n in failed:
            print(f"  FAILED: {n}")
        try:
            srv.cleanup()
        except Exception:
            pass
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
