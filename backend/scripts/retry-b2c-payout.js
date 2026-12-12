/* eslint-env node */
/* global require, process, console, __dirname, Buffer */
// Operator tool: re-attempt the real Safaricom B2C payout for ONE withdrawal
// through POST /api/admin/withdrawals/:id/retry, so the question "does this
// Daraja app actually have a working B2C product" is answered by the provider
// rather than by reading .env comments.
//
// It MOVES MONEY if Daraja accepts the request, so it defaults to a dry run and
// only fires with RUN=1. Credentials are read from the operator's private
// memory file at runtime so they never appear in a command line or a log.
const fs = require('fs');
const http = require('http');

const API = 'http://127.0.0.1:4000';
const DOC_ID = process.env.WITHDRAWAL_DOC_ID || '6b159e2b96758d2851a3a866';
const MEMORY = '/home/elle_bryson/.qoder/projects/-home-elle-bryson-Documents-MarketplaceBlockchain-Mallchain/memory/reference-admin-credentials.md';

function readCreds() {
  const text = fs.readFileSync(MEMORY, 'utf8');
  // Only the two account bullets under "The two platform super admins" — the
  // file also names typo variants further down, and trying one of those would
  // burn a failed-login attempt against the 15-minute lockout.
  const head = text.split(/\n\*\*Role:/)[0];
  const emails = [...head.matchAll(/\*\*\s*\(?([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+)\)?\s*\*\*/g)].map((m) => m[1]);
  const pw = text.match(/Password[^:*]*:\*\*\s*`?([^`\s(]+)`?/) || text.match(/Password:\s*`([^`]+)`/);
  if (!pw) throw new Error('no Password line found in the credentials file');
  return { emails: [...new Set(emails)], password: pw[1] };
}

function req(url, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const r = http.request(
      { hostname: target.hostname, port: target.port, path: target.pathname + target.search, method, headers },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch { /* non-JSON body */ }
          resolve({ status: res.statusCode, headers: res.headers, body: data, json });
        });
      }
    );
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

(async () => {
  const { emails, password } = readCreds();
  const jar = new Map();
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const absorb = (res) => {
    for (const c of res.headers['set-cookie'] || []) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  };

  let login = null;
  for (const email of emails.slice(0, 2)) {
    const r = await req(`${API}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    absorb(r);
    if (r.status === 200) { login = { email, r }; break; }
    console.log('login attempt rejected:', email, '->', r.status);
  }
  if (!login) {
    console.log('LOGIN_FAILED — no admin session, nothing was retried.');
    return;
  }

  // csurf keeps its secret in the _csrf cookie and the header token must match
  // the cookie the server last issued, so the jar has to be carried through
  // this request rather than only re-sending what login set.
  const tokenRes = await req(`${API}/api/csrf-token`, { headers: { Cookie: cookieHeader() } });
  absorb(tokenRes);
  const csrf = tokenRes.json?.csrfToken || tokenRes.json?.token;
  if (!csrf) {
    console.log('NO_CSRF_TOKEN — could not read /api/csrf-token, nothing was retried.');
    return;
  }
  console.log('signed in as', login.email);

  const before = await req(`${API}/api/admin/withdrawals?status=failed,pending_review,queued_liquidity,resign_required`, {
    headers: { Cookie: cookieHeader() },
  });
  const rows = before.json?.withdrawals || [];
  const mine = rows.find((w) => w._id === DOC_ID);
  console.log('unpaid cash-outs now visible to treasury:', rows.length);
  if (!mine) {
    console.log('target withdrawal is not in the unpaid list — the widened filter did not take effect, aborting.');
    return;
  }
  console.log('target:', mine.withdrawalId, mine.status, `${mine.amountMlcns} MLCNS / KES ${mine.amountKes}`, 'sellTx', (mine.sellTxHash || 'none').slice(0, 12));

  if (process.env.RUN !== '1') {
    console.log('DRY RUN — /retry not called. Re-run with RUN=1 to send a real B2C request to Safaricom.');
    return;
  }
  const retry = await req(`${API}/api/admin/withdrawals/${DOC_ID}/retry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(), 'x-csrf-token': csrf },
    body: '{}',
  });
  console.log('RETRY_HTTP', retry.status);
  console.log('RETRY_BODY', JSON.stringify(retry.json ?? retry.body).slice(0, 700));
})().catch((e) => console.log('ERROR', e.message));
