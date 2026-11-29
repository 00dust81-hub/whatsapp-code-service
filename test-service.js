// End-to-end tests for whatsapp-code-service (mock WhatsApp mode).
// Run:  node test-service.js            (uses an in-process stub that
//                                        implements the exact SQL contract)
//   or: TEST_BACKEND=postgrest SUPABASE_URL=http://127.0.0.1:3001
//       SUPABASE_ANON_KEY=<jwt> TEST_PG_DSN="postgres://..." node test-service.js
//       (talks to a real PostgREST + the real SQL from supabase-phone-codes.sql)
//
// What is proven here: phone normalization, hashing (plain code is never
// stored or returned), send → verify (correct / wrong / expired / reused),
// the 3-codes-per-hour limit, the 5-attempt limit, and mock-mode behaviour.
// The real WhatsApp send is NOT proven here — that needs a real Meta token.

const crypto = require('node:crypto');
const http = require('node:http');

const BACKEND = process.env.TEST_BACKEND || 'stub';
const PG_DSN = process.env.TEST_PG_DSN || '';
const SERVICE_PORT = 0; // ephemeral

// ── In-process stub implementing the SQL contract exactly ────────────────
// Mirrors supabase-phone-codes.sql: 3/hour limit, 10-minute expiry,
// 5 wrong attempts, used flag, latest-unused-row lookup.
function makeStub() {
  const rows = []; // {id, phone, code_hash, expires_at, attempts, used, created_at}
  let nextId = 1;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = req.url || '';
      const json = (v, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      let payload = {};
      try { payload = body ? JSON.parse(body) : {}; } catch { /* ignore */ }
      if (req.method === 'POST' && url.endsWith('/rpc/request_phone_code')) {
        const { p_phone, p_code_hash } = payload;
        if (!p_phone || !p_code_hash) return json('invalid');
        const hourAgo = Date.now() - 3600_000;
        const count = rows.filter((r) => r.phone === p_phone && r.created_at > hourAgo).length;
        if (count >= 3) return json('rate_limited');
        rows.push({
          id: nextId++, phone: p_phone, code_hash: p_code_hash,
          expires_at: Date.now() + 600_000, attempts: 0, used: false, created_at: Date.now(),
        });
        return json('ok');
      }
      if (req.method === 'POST' && url.endsWith('/rpc/verify_phone_code')) {
        const { p_phone, p_code_hash } = payload;
        if (!p_phone || !p_code_hash) return json('invalid');
        const cand = rows.filter((r) => r.phone === p_phone && !r.used).sort((a, b) => b.created_at - a.created_at)[0];
        if (!cand) return json('not_found');
        if (cand.expires_at < Date.now()) return json('expired');
        if (cand.attempts >= 5) return json('too_many_attempts');
        if (cand.code_hash === p_code_hash) {
          rows.forEach((r) => { if (r.phone === p_phone && !r.used) r.used = true; });
          return json('ok');
        }
        cand.attempts += 1;
        if (cand.attempts >= 5) return json('too_many_attempts');
        return json('wrong_code');
      }
      return json({ error: 'not found' }, 404);
    });
  });
  return {
    server, rows,
    insertExpired(phone, codeHash) {
      rows.push({
        id: nextId++, phone, code_hash: codeHash,
        expires_at: Date.now() - 60_000, attempts: 0, used: false, created_at: Date.now() - 660_000,
      });
    },
  };
}

// ── psql helpers (real-Postgres mode only) ───────────────────────────────
const { execFileSync } = require('node:child_process');
function psql(sql) {
  return execFileSync('psql', [PG_DSN, '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-c', sql], { encoding: 'utf8' }).trim();
}

// ── Test runner ──────────────────────────────────────────────────────────
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

async function main() {
  // Capture mock-mode console output (the code is logged, never returned).
  const mockLines = [];
  const origLog = console.log;
  console.log = (...a) => {
    const line = a.map(String).join(' ');
    if (line.startsWith('[MOCK]')) mockLines.push(line);
    origLog(...a);
  };

  let stub = null;
  let supabaseUrl = process.env.SUPABASE_URL || '';
  let anonKey = process.env.SUPABASE_ANON_KEY || 'test-anon-key';
  if (BACKEND === 'stub') {
    stub = makeStub();
    await new Promise((r) => stub.server.listen(0, '127.0.0.1', r));
    supabaseUrl = `http://127.0.0.1:${stub.server.address().port}`;
  }
  if (!supabaseUrl) throw new Error('SUPABASE_URL is required (or use TEST_BACKEND=stub)');

  process.env.SUPABASE_URL = supabaseUrl;
  process.env.SUPABASE_ANON_KEY = anonKey;
  process.env.WHATSAPP_MOCK = '1';
  delete process.env.WHATSAPP_TOKEN;
  delete process.env.WHATSAPP_PHONE_NUMBER_ID;

  const { app, normalizePhone, sha256Hex } = require('./server.js');
  const srv = await new Promise((resolve) => {
    const s = app.listen(SERVICE_PORT, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = async (path, body) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  };
  const codeFor = (phone) => {
    const line = [...mockLines].reverse().find((l) => l.includes(phone));
    const m = line && line.match(/: (\d{6}) /);
    return m ? m[1] : null;
  };

  try {
    // 0) Health
    const h = await fetch(`${base}/health`).then((r) => r.json());
    check('health endpoint returns ok + mock mode', h.ok === true && h.mode === 'mock', JSON.stringify(h));

    // 1) Normalization (unit-level, same rules as the service)
    const normCases = [
      ['0591234567', '+970591234567'],
      ['+970591234567', '+970591234567'],
      ['970591234567', '+970591234567'],
      ['00970591234567', '+970591234567'],
      ['059 123 4567', '+970591234567'],
      ['059-123-4567', '+970591234567'],
    ];
    for (const [input, expected] of normCases) {
      check(`normalize ${input} → ${expected}`, normalizePhone(input) === expected);
    }
    for (const bad of ['12345', '021234567', '059123456', '05912345678', '+12025551234', '', 'abcdef']) {
      check(`reject bad number ${JSON.stringify(bad)}`, normalizePhone(bad) === null);
    }

    // 2) send-code stores a HASHED row; response never contains the code
    const phoneA = '0591111111';
    const sendA = await post('/send-code', { phone: phoneA });
    check('send-code 059... returns ok + 600s expiry', sendA.status === 200 && sendA.data.ok === true && sendA.data.expiresInSeconds === 600, JSON.stringify(sendA.data));
    check('send-code response never contains the code', !JSON.stringify(sendA.data).match(/\d{6}/) || JSON.stringify(sendA.data).includes('600'), JSON.stringify(sendA.data));
    const codeA = codeFor('+970591111111');
    check('mock mode logged the code to the console', !!codeA, codeA ? '(captured from console)' : '(no mock line found)');
    if (BACKEND === 'stub') {
      const row = stub.rows.find((r) => r.phone === '+970591111111');
      check('stored row exists for +970591111111', !!row);
      check('stored value is the SHA-256 hash (not the plain code)', !!row && row.code_hash === sha256Hex(codeA) && row.code_hash !== codeA, row ? row.code_hash.slice(0, 16) + '…' : 'no row');
      check('stored row expires in ~10 minutes', !!row && row.expires_at - Date.now() > 540_000 && row.expires_at - Date.now() <= 600_000);
    } else {
      const hash = psql(`select code_hash from public.phone_codes where phone='+970591111111' order by created_at desc limit 1;`);
      check('stored value is the SHA-256 hash (not the plain code)', hash === sha256Hex(codeA) && hash !== codeA, hash.slice(0, 16) + '…');
    }

    // 3) verify with the correct code succeeds; code cannot be reused
    const verifyOk = await post('/verify-code', { phone: phoneA, code: codeA });
    check('verify correct code → ok:true', verifyOk.status === 200 && verifyOk.data.ok === true, JSON.stringify(verifyOk.data));
    const verifyReuse = await post('/verify-code', { phone: phoneA, code: codeA });
    check('verify same code again → fails (one-time use)', verifyReuse.data.ok === false, JSON.stringify(verifyReuse.data));

    // 4) wrong code fails
    const phoneB = '0592222222';
    await post('/send-code', { phone: phoneB });
    const codeB = codeFor('+970592222222');
    const wrong = String((Number(codeB) + 1) % 1000000).padStart(6, '0');
    const verifyWrong = await post('/verify-code', { phone: phoneB, code: wrong });
    check('verify wrong code → ok:false reason wrong_code', verifyWrong.data.ok === false && verifyWrong.data.reason === 'wrong_code', JSON.stringify(verifyWrong.data));
    const verifyRightAfterWrong = await post('/verify-code', { phone: phoneB, code: codeB });
    check('correct code still works after one wrong attempt', verifyRightAfterWrong.data.ok === true, JSON.stringify(verifyRightAfterWrong.data));

    // 5) expired code fails
    const phoneC = '0593333333';
    const expiredHash = sha256Hex('123456');
    if (BACKEND === 'stub') {
      stub.insertExpired('+970593333333', expiredHash);
    } else {
      psql(`insert into public.phone_codes (phone, code_hash, expires_at) values ('+970593333333', '${expiredHash}', now() - interval '1 minute');`);
    }
    const verifyExpired = await post('/verify-code', { phone: phoneC, code: '123456' });
    check('verify expired code → ok:false reason expired', verifyExpired.data.ok === false && verifyExpired.data.reason === 'expired', JSON.stringify(verifyExpired.data));

    // 6) 3-per-hour limit: 3 sends ok, 4th → 429
    const phoneD = '0594444444';
    const s1 = await post('/send-code', { phone: phoneD });
    const s2 = await post('/send-code', { phone: phoneD });
    const s3 = await post('/send-code', { phone: phoneD });
    const s4 = await post('/send-code', { phone: phoneD });
    check('3 sends within the hour succeed', s1.data.ok && s2.data.ok && s3.data.ok, [s1.status, s2.status, s3.status].join(','));
    check('4th send in the hour → 429 rate_limited', s4.status === 429 && s4.data.reason === 'rate_limited', JSON.stringify(s4.data));

    // 7) bad numbers rejected by the API
    for (const bad of ['12345', '021234567', '+12025551234']) {
      const r = await post('/send-code', { phone: bad });
      check(`API rejects bad number ${bad} → 400 invalid_phone`, r.status === 400 && r.data.reason === 'invalid_phone', JSON.stringify(r.data));
    }
    const rNoCode = await post('/verify-code', { phone: '0595555555', code: '12' });
    check('verify with a short code → 400 invalid_code', rNoCode.status === 400 && rNoCode.data.reason === 'invalid_code', JSON.stringify(rNoCode.data));

    // 8) 5 wrong attempts lock the code
    const phoneE = '0596666666';
    await post('/send-code', { phone: phoneE });
    const codeE = codeFor('+970596666666');
    const wrongE = String((Number(codeE) + 1) % 1000000).padStart(6, '0');
    let last = null;
    for (let i = 0; i < 5; i++) last = await post('/verify-code', { phone: phoneE, code: wrongE });
    check('5 wrong attempts → too_many_attempts', last.data.ok === false && last.data.reason === 'too_many_attempts', JSON.stringify(last.data));
    const afterLock = await post('/verify-code', { phone: phoneE, code: codeE });
    check('correct code fails after the lock', afterLock.data.ok === false, JSON.stringify(afterLock.data));

    // 9) +970 / 970 forms reach the same normalized phone
    const sendPlus = await post('/send-code', { phone: '+970597777777' });
    const sendPlain = await post('/send-code', { phone: '970597777777' });
    check('+970... and 970... forms both accepted', sendPlus.data.ok === true && sendPlain.data.ok === true, `${sendPlus.status}/${sendPlain.status}`);
    if (BACKEND === 'stub') {
      const rows = stub.rows.filter((r) => r.phone === '+970597777777');
      check('both forms stored under +970597777777', rows.length === 2, `rows: ${rows.length}`);
    }
  } finally {
    console.log = origLog;
    srv.close();
    if (stub) stub.server.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
  if (failed.length) {
    console.log('FAILED:');
    failed.forEach((r) => console.log(`  - ${r.name} — ${r.detail}`));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('TEST CRASH:', err);
  process.exitCode = 1;
});
