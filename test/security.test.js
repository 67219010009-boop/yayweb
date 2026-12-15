'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { initDb } = require('../db');
const { createApp } = require('../server');

async function startTestApp(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moji-sec-'));
  const dbPath = path.join(dir, 'library.db');
  const db = await initDb(dbPath);
  const app = createApp(db, opts);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  function client() {
    let cookie = '';
    return {
      getCookie: () => cookie,
      async req(urlPath, options = {}) {
        const headers = { ...(options.headers || {}) };
        if (cookie && !headers.Cookie) headers.Cookie = cookie;
        let body = options.body;
        if (body && typeof body === 'object' && !Buffer.isBuffer(body)) {
          headers['Content-Type'] = 'application/json';
          body = JSON.stringify(body);
        }
        const res = await fetch(`${baseUrl}${urlPath}`, { ...options, headers, body });
        const setCookie = res.headers.get('set-cookie');
        if (setCookie) {
          const pair = setCookie.split(';')[0];
          cookie = pair.endsWith('=') ? '' : pair;
        }
        const ct = res.headers.get('content-type') || '';
        const data = ct.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
        return { status: res.status, data, headers: res.headers, setCookie };
      },
    };
  }

  async function cleanup() {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return { db, baseUrl, client, cleanup };
}

test('Security headers and strict CSP without unsafe-inline are set', async () => {
  const ctx = await startTestApp();
  try {
    const c = ctx.client();
    const res = await c.req('/api/auth/me');
    assert.equal(res.status, 200);
    assert.equal(res.data.user, null);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const csp = res.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("script-src 'self'"), 'CSP must lock scripts to self');
    assert.ok(!csp.includes('unsafe-inline'), 'CSP must not allow unsafe-inline');
  } finally {
    await ctx.cleanup();
  }
});

test('Unauthenticated requests get 401 and member RBAC enforces read-only catalog + own loans only (Option 2)', async () => {
  const ctx = await startTestApp();
  try {
    const anon = ctx.client();
    for (const [method, p] of [
      ['GET', '/api/books'],
      ['GET', '/api/my/loans'],
      ['GET', '/api/dashboard'],
      ['GET', '/api/members'],
      ['GET', '/api/loans'],
      ['GET', '/api/settings'],
      ['GET', '/api/backup'],
      ['POST', '/api/books'],
    ]) {
      const r = await anon.req(p, { method });
      assert.equal(r.status, 401, `Expected 401 for unauthenticated ${method} ${p}`);
    }

    // Member registration ignores attacker-supplied role: 'admin'
    const memberA = ctx.client();
    const regA = await memberA.req('/api/auth/register', {
      method: 'POST',
      body: { username: 'alice', password: 'Password123', name: 'อลิซ นักอ่าน', department: 'ม.5/1', role: 'admin' },
    });
    assert.equal(regA.status, 201);
    assert.equal(regA.data.user.role, 'member');
    assert.ok(regA.data.user.member_code.startsWith('M-'));
    assert.ok((regA.setCookie || '').includes('HttpOnly'));
    assert.ok((regA.setCookie || '').includes('SameSite=Lax'));

    // Member A can browse books & view own loans
    assert.equal((await memberA.req('/api/books')).status, 200);
    assert.equal((await memberA.req('/api/my/loans')).status, 200);

    // Member A is blocked (403) from ALL admin endpoints (Option 2)
    for (const [method, p, body] of [
      ['GET', '/api/dashboard'],
      ['POST', '/api/books', { book_code: 'BK-X', title: 'X', ddc_code: '000' }],
      ['PUT', '/api/books/1', { book_code: 'BK-X', title: 'X', ddc_code: '000' }],
      ['DELETE', '/api/books/1'],
      ['GET', '/api/members'],
      ['POST', '/api/members', { member_code: 'M-99', name: 'X' }],
      ['GET', '/api/loans'],
      ['POST', '/api/loans/borrow', { book_id: 1, member_id: 1 }],
      ['POST', '/api/loans/1/return', {}],
      ['GET', '/api/settings'],
      ['PUT', '/api/settings', { loan_days: 30, fine_per_day: 0 }],
      ['GET', '/api/backup'],
      ['POST', '/api/restore', Buffer.from('bad')],
    ]) {
      const r = await memberA.req(p, { method, body });
      assert.equal(r.status, 403, `Expected 403 for member on ${method} ${p}`);
    }

    // IDOR isolation: Member A only sees own loans, never Member B's
    const memberB = ctx.client();
    const regB = await memberB.req('/api/auth/register', {
      method: 'POST',
      body: { username: 'bob', password: 'Password123', name: 'บ็อบ นักเรียน' },
    });
    assert.equal(regB.status, 201);

    const admin = ctx.client();
    const loginAdmin = await admin.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: 'admin1234' },
    });
    assert.equal(loginAdmin.status, 200);
    assert.equal(loginAdmin.data.user.role, 'admin');

    const b1 = (await admin.req('/api/books', { method: 'POST', body: { book_code: 'BK-A', title: 'เล่มของอลิซ', ddc_code: '800' } })).data;
    const b2 = (await admin.req('/api/books', { method: 'POST', body: { book_code: 'BK-B', title: 'เล่มของบ็อบ', ddc_code: '500' } })).data;
    await admin.req('/api/loans/borrow', { method: 'POST', body: { book_id: b1.id, member_id: regA.data.user.member_id } });
    await admin.req('/api/loans/borrow', { method: 'POST', body: { book_id: b2.id, member_id: regB.data.user.member_id } });

    const loansA = await memberA.req('/api/my/loans');
    assert.equal(loansA.status, 200);
    assert.equal(loansA.data.loans.length, 1);
    assert.equal(loansA.data.loans[0].book_code, 'BK-A');

    // Member A cannot query Member B's loans endpoint
    assert.equal((await memberA.req(`/api/members/${regB.data.user.member_id}/loans`)).status, 403);

    // SQL LIKE wildcard '%' does not match unrelated books
    const pctSearch = await memberA.req('/api/books?q=%25');
    assert.equal(pctSearch.status, 200);
    assert.equal(pctSearch.data.length, 0);

    // Deleting a registered member with 0 loans succeeds cleanly (cascades user/session)
    const memberC = ctx.client();
    const regC = await memberC.req('/api/auth/register', {
      method: 'POST',
      body: { username: 'charlie', password: 'Password123', name: 'ชาลี' },
    });
    assert.equal((await admin.req(`/api/members/${regC.data.user.member_id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await memberC.req('/api/auth/me')).data.user, null);
  } finally {
    await ctx.cleanup();
  }
});

test('Cross-origin CSRF rejected, login rate-limited, and password change revokes other sessions', async () => {
  const ctx = await startTestApp({ rateLimitMax: 3 });
  try {
    const admin1 = ctx.client();
    const admin2 = ctx.client();
    assert.equal((await admin1.req('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin1234' } })).status, 200);
    assert.equal((await admin2.req('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin1234' } })).status, 200);

    // Cross-origin CSRF blocked with 403
    const csrfOrigin = await admin1.req('/api/books', {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
      body: { book_code: 'BK-CSRF', title: 'Bad', ddc_code: '000' },
    });
    assert.equal(csrfOrigin.status, 403);

    const csrfFetchSite = await admin1.req('/api/books', {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'cross-site' },
      body: { book_code: 'BK-CSRF2', title: 'Bad', ddc_code: '000' },
    });
    assert.equal(csrfFetchSite.status, 403);

    // same-site (e.g. sibling port/subdomain) and mismatched Referer also rejected
    const csrfSameSite = await admin1.req('/api/books', {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'same-site' },
      body: { book_code: 'BK-CSRF3', title: 'Bad', ddc_code: '000' },
    });
    assert.equal(csrfSameSite.status, 403);

    const csrfReferer = await admin1.req('/api/books', {
      method: 'POST',
      headers: { Referer: 'https://evil.example/attack' },
      body: { book_code: 'BK-CSRF4', title: 'Bad', ddc_code: '000' },
    });
    assert.equal(csrfReferer.status, 403);

    // Restore rejects text/plain simple-request MIME type
    const badMimeRestore = await admin1.req('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: Buffer.from('not-octet-stream'),
    });
    assert.equal(badMimeRestore.status, 400);

    // Change password revokes admin2's session while keeping admin1 valid
    const chg = await admin1.req('/api/auth/change-password', {
      method: 'POST',
      body: { current_password: 'admin1234', new_password: 'NewAdminPassword99' },
    });
    assert.equal(chg.status, 200);
    assert.equal((await admin1.req('/api/auth/me')).data.user.username, 'admin');
    assert.equal((await admin2.req('/api/auth/me')).data.user, null);

    // Self-registered member login MUST NOT clear failed login counter for admin (rate-limiter bypass fix)
    const attacker = ctx.client();
    assert.equal(
      (await attacker.req('/api/auth/register', { method: 'POST', body: { username: 'eve', password: 'Password123', name: 'Eve' } })).status,
      201
    );
    for (let i = 0; i < 3; i++) {
      const r = await attacker.req('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'wrongpassword' } });
      assert.equal(r.status, 401);
      // Attacker logs into their own account after each failed admin guess
      assert.equal(
        (await attacker.req('/api/auth/login', { method: 'POST', body: { username: 'eve', password: 'Password123' } })).status,
        200
      );
    }
    const blocked = await attacker.req('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'wrongpassword' } });
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers.get('retry-after'));

    // Login page HTML must NOT advertise hardcoded default admin password
    const html = (await (await fetch(`${ctx.baseUrl}/`)).text());
    assert.equal(html.includes('admin1234'), false, 'Default password must not be hardcoded in public HTML');
  } finally {
    await ctx.cleanup();
  }
});
