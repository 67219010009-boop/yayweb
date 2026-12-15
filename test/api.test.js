'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { initDb } = require('../db');
const { createApp } = require('../server');

async function createTestServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moji-api-'));
  const dbPath = path.join(dir, 'library.db');
  const db = await initDb(dbPath);
  const app = createApp(db);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  let cookie = '';
  async function api(urlPath, options = {}) {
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
    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, headers: res.headers };
  }

  // Authenticate as default admin for admin API integration tests
  const loginRes = await api('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin1234' },
  });
  assert.equal(loginRes.status, 200);

  async function cleanup() {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  return { db, dbPath, api, cleanup };
}

test('GET /api/ddc returns exact 10 Thai DDC categories', async () => {
  const ctx = await createTestServer();
  try {
    const res = await ctx.api('/api/ddc');
    assert.equal(res.status, 200);
    assert.equal(res.data.length, 10);
    assert.equal(res.data[0].code, '000');
    assert.equal(res.data[9].code, '900');
  } finally {
    await ctx.cleanup();
  }
});

test('Books CRUD, duplicate code 409, invalid DDC 400, and DDC/search filters', async () => {
  const ctx = await createTestServer();
  try {
    // Invalid DDC rejected
    const badDdc = await ctx.api('/api/books', {
      method: 'POST',
      body: { book_code: 'BK-1', title: 'Test', ddc_code: '005.' },
    });
    assert.equal(badDdc.status, 400);

    // Create book (call_number defaults to ddc_code when omitted)
    const created = await ctx.api('/api/books', {
      method: 'POST',
      body: { book_code: 'BK-001', title: 'Node.js คู่มือฉบับสมบูรณ์', author: 'สมชาย', ddc_code: '005.133' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.ddc_main, '000');
    assert.equal(created.data.call_number, '005.133');

    // Duplicate book_code rejected with 409
    const dup = await ctx.api('/api/books', {
      method: 'POST',
      body: { book_code: 'BK-001', title: 'ซ้ำ', ddc_code: '100' },
    });
    assert.equal(dup.status, 409);

    // Second book in 800
    const b2 = await ctx.api('/api/books', {
      method: 'POST',
      body: { book_code: 'BK-002', title: 'สี่แผ่นดิน', author: 'คึกฤทธิ์', ddc_code: '895.913', call_number: '895.913 ค71ส' },
    });
    assert.equal(b2.status, 201);

    // Filter by ddc_main=800
    const filtered = await ctx.api('/api/books?ddc_main=800');
    assert.equal(filtered.status, 200);
    assert.equal(filtered.data.length, 1);
    assert.equal(filtered.data[0].book_code, 'BK-002');

    // Update book
    const updated = await ctx.api(`/api/books/${created.data.id}`, {
      method: 'PUT',
      body: { book_code: 'BK-001', title: 'Node.js ฉบับปรับปรุง', author: 'สมชาย', ddc_code: '005.133', call_number: '005.133 ส12น', status: 'available' },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.call_number, '005.133 ส12น');

    // Delete unused book succeeds
    const del = await ctx.api(`/api/books/${b2.data.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
  } finally {
    await ctx.cleanup();
  }
});

test('Borrow/return lifecycle, double-borrow 409, overdue fines across year boundary, and delete protection', async () => {
  const ctx = await createTestServer();
  try {
    const book = (await ctx.api('/api/books', {
      method: 'POST',
      body: { book_code: 'BK-100', title: 'ฟิสิกส์พื้นฐาน', ddc_code: '530' },
    })).data;
    const damagedBook = (await ctx.api('/api/books', {
      method: 'POST',
      body: { book_code: 'BK-101', title: 'หนังสือชำรุด', ddc_code: '530', status: 'damaged' },
    })).data;
    const member = (await ctx.api('/api/members', {
      method: 'POST',
      body: { member_code: 'M-001', name: 'นักเรียน ก', department: 'ม.6/1', phone: '0812345678' },
    })).data;

    // Duplicate member code 409
    const dupMem = await ctx.api('/api/members', {
      method: 'POST',
      body: { member_code: 'M-001', name: 'ซ้ำ' },
    });
    assert.equal(dupMem.status, 409);

    // Borrowing damaged book fails with 409
    const borrowDamaged = await ctx.api('/api/loans/borrow', {
      method: 'POST',
      body: { book_id: damagedBook.id, member_id: member.id },
    });
    assert.equal(borrowDamaged.status, 409);

    // due_date < borrowed_at rejected with 400
    const badDates = await ctx.api('/api/loans/borrow', {
      method: 'POST',
      body: { book_id: book.id, member_id: member.id, borrowed_at: '2026-12-28', due_date: '2026-12-20' },
    });
    assert.equal(badDates.status, 400);

    // Valid borrow spanning year boundary
    const loanRes = await ctx.api('/api/loans/borrow', {
      method: 'POST',
      body: { book_code: 'BK-100', member_code: 'M-001', borrowed_at: '2026-12-28', due_date: '2026-12-30' },
    });
    assert.equal(loanRes.status, 201);
    const loanId = loanRes.data.id;

    // Double borrow returns 409 without creating another loan
    const doubleBorrow = await ctx.api('/api/loans/borrow', {
      method: 'POST',
      body: { book_id: book.id, member_id: member.id },
    });
    assert.equal(doubleBorrow.status, 409);

    // Cannot delete borrowed book or member with active loan
    assert.equal((await ctx.api(`/api/books/${book.id}`, { method: 'DELETE' })).status, 409);
    assert.equal((await ctx.api(`/api/members/${member.id}`, { method: 'DELETE' })).status, 409);

    // Return 3 days overdue across year boundary (2026-12-30 -> 2027-01-02 = 3 days * 5 = 15 baht)
    const ret = await ctx.api(`/api/loans/${loanId}/return`, {
      method: 'POST',
      body: { returned_at: '2027-01-02' },
    });
    assert.equal(ret.status, 200);
    assert.equal(ret.data.fine_amount, 15);
    assert.equal(ret.data.returned_at, '2027-01-02');

    // Book is available again, and historical delete is still protected (409)
    const bookAfter = (await ctx.api('/api/books?q=BK-100')).data[0];
    assert.equal(bookAfter.status, 'available');
    assert.equal((await ctx.api(`/api/books/${book.id}`, { method: 'DELETE' })).status, 409);
    assert.equal((await ctx.api(`/api/members/${member.id}`, { method: 'DELETE' })).status, 409);

    // Borrow again and test invalid fine_amount / returned_at < borrowed_at, then return with fine waived (0) and damaged status
    const loan2 = (await ctx.api('/api/loans/borrow', {
      method: 'POST',
      body: { book_id: book.id, member_id: member.id, borrowed_at: '2027-01-03', due_date: '2027-01-05' },
    })).data;
    assert.equal((await ctx.api(`/api/loans/${loan2.id}/return`, { method: 'POST', body: { returned_at: '2027-01-02' } })).status, 400);
    assert.equal((await ctx.api(`/api/loans/${loan2.id}/return`, { method: 'POST', body: { returned_at: '2027-01-10', fine_amount: false } })).status, 400);
    assert.equal((await ctx.api(`/api/loans/${loan2.id}/return`, { method: 'POST', body: { returned_at: '2027-01-10', fine_amount: '   ' } })).status, 400);

    const ret2 = await ctx.api(`/api/loans/${loan2.id}/return`, {
      method: 'POST',
      body: { returned_at: '2027-01-10', fine_amount: 0, book_status: 'damaged' },
    });
    assert.equal(ret2.status, 200);
    assert.equal(ret2.data.fine_amount, 0);
    assert.equal((await ctx.api('/api/books?q=BK-100')).data[0].status, 'damaged');

    // Borrowing a lost book returns 409 without adding a loan
    const lostBook = (await ctx.api('/api/books', {
      method: 'POST',
      body: { book_code: 'BK-102', title: 'หนังสือสูญหาย', ddc_code: '530', status: 'lost' },
    })).data;
    assert.equal((await ctx.api('/api/loans/borrow', { method: 'POST', body: { book_id: lostBook.id, member_id: member.id } })).status, 409);

    // Member loans endpoint shows both loans
    const history = await ctx.api(`/api/members/${member.id}/loans`);
    assert.equal(history.status, 200);
    assert.equal(history.data.length, 2);
  } finally {
    await ctx.cleanup();
  }
});

test('Dashboard, settings, backup download, and restore validation', async () => {
  const ctx = await createTestServer();
  try {
    await ctx.api('/api/books', { method: 'POST', body: { book_code: 'BK-900', title: 'ประวัติศาสตร์ไทย', ddc_code: '959.3' } });

    const dash = await ctx.api('/api/dashboard');
    assert.equal(dash.status, 200);
    assert.equal(dash.data.summary.total_books, 1);
    assert.equal(dash.data.summary.available_books, 1);
    const ddc900 = dash.data.ddc_counts.find((d) => d.code === '900');
    assert.equal(ddc900.count, 1);

    // Update settings
    const setRes = await ctx.api('/api/settings', {
      method: 'PUT',
      body: { loan_days: 14, fine_per_day: 10 },
    });
    assert.equal(setRes.status, 200);
    assert.equal(setRes.data.loan_days, 14);
    assert.equal(setRes.data.fine_per_day, 10);

    // Non-numeric falsy values must return 400 (never silently coerce to 0)
    for (const badVal of [null, '', '   ', false, []]) {
      const badSet = await ctx.api('/api/settings', {
        method: 'PUT',
        body: { loan_days: 7, fine_per_day: badVal },
      });
      assert.equal(badSet.status, 400, `Expected settings fine_per_day=${JSON.stringify(badVal)} to return 400`);
    }

    // Backup returns SQLite buffer
    const backup = await ctx.api('/api/backup');
    assert.equal(backup.status, 200);
    assert.equal(backup.data.subarray(0, 16).toString('utf8'), 'SQLite format 3\0');

    // Corrupt restore returns 400 and preserves existing book
    const badRestore = await ctx.api('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('corrupt-bytes'),
    });
    assert.equal(badRestore.status, 400);
    assert.equal((await ctx.api('/api/books')).data.length, 1);

    // Valid restore succeeds
    await ctx.api('/api/books', { method: 'POST', body: { book_code: 'BK-901', title: 'เพิ่มชั่วคราว', ddc_code: '900' } });
    assert.equal((await ctx.api('/api/books')).data.length, 2);

    const okRestore = await ctx.api('/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: backup.data,
    });
    assert.equal(okRestore.status, 200);
    assert.equal((await ctx.api('/api/books')).data.length, 1);
  } finally {
    await ctx.cleanup();
  }
});
