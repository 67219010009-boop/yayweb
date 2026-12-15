'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DDC_CLASSES, validateDdc, getDdcName } = require('../ddc');
const { initDb } = require('../db');
const { seed } = require('../seed');
const initSqlJs = require('sql.js');

function makeTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moji-core-'));
  return { dir, dbPath: path.join(dir, 'library.db') };
}

test('DDC_CLASSES contains exact 10 Thai Dewey categories 000-900', () => {
  assert.equal(DDC_CLASSES.length, 10);
  const expected = [
    ['000', 'คอมพิวเตอร์ ความรู้ทั่วไป และบรรณารักษศาสตร์'],
    ['100', 'ปรัชญา และจิตวิทยา (จริยธรรม, การคิด, โหราศาสตร์)'],
    ['200', 'ศาสนา (ศาสนาพุทธ, คริสต์, อิสลาม และประวัติศาสนา)'],
    ['300', 'สังคมศาสตร์, การเมือง, เศรษฐศาสตร์, กฎหมาย, การศึกษา, ประเพณี'],
    ['400', 'ภาษาศาสตร์ (ภาษาไทย, ภาษาอังกฤษ, พจนานุกรม, ไวยากรณ์)'],
    ['500', 'วิทยาศาสตร์ (คณิตศาสตร์, ฟิสิกส์, เคมี, ชีววิทยา, ดาราศาสตร์)'],
    ['600', 'เทคโนโลยี หรือวิทยาศาสตร์ประยุกต์ (แพทยศาสตร์, วิศวกรรม, เกษตร, อาหาร)'],
    ['700', 'ศิลปะ และนันทนาการ (ศิลปะการวาดภาพ, ดนตรี, การกีฬา, การถ่ายภาพ)'],
    ['800', 'วรรณคดี (นวนิยาย, เรื่องสั้น, บทกวีของชาติต่างๆ)'],
    ['900', 'ภูมิศาสตร์ และประวัติศาสตร์ (ประวัติศาสตร์ท้องถิ่น, ชีวประวัติ)'],
  ];
  assert.deepEqual(
    DDC_CLASSES.map((c) => [c.code, c.name]),
    expected
  );
  assert.equal(
    getDdcName('600'),
    'เทคโนโลยี หรือวิทยาศาสตร์ประยุกต์ (แพทยศาสตร์, วิศวกรรม, เกษตร, อาหาร)'
  );
});

test('validateDdc accepts valid 3-digit/decimal DDC codes and rejects invalid inputs', () => {
  assert.deepEqual(validateDdc('005.133'), { ok: true, normalized: '005.133', main: '000' });
  assert.deepEqual(validateDdc(' 895.913 '), { ok: true, normalized: '895.913', main: '800' });
  assert.deepEqual(validateDdc('500'), { ok: true, normalized: '500', main: '500' });

  for (const bad of ['', '   ', '99', '1000', 'abc', '005.', '005.1234567', null, undefined]) {
    const res = validateDdc(bad);
    assert.equal(res.ok, false, `Expected "${bad}" to fail validation`);
  }
});

test('initDb creates schema, default settings, and persists writes across reopen', async () => {
  const { dir, dbPath } = makeTempDbPath();
  try {
    const db = await initDb(dbPath);
    const loanDays = db.get('SELECT value FROM settings WHERE key = ?', ['loan_days']);
    const finePerDay = db.get('SELECT value FROM settings WHERE key = ?', ['fine_per_day']);
    assert.equal(loanDays.value, '7');
    assert.equal(finePerDay.value, '5');

    db.run(
      `INSERT INTO books (book_code, title, author, isbn, ddc_code, ddc_main, call_number, publisher, publish_year, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?)`,
      ['BK-001', 'เขียนโปรแกรมด้วย Node.js', 'สมชาย', '', '005.133', '000', '005.133 ส12ข', '', '2568', '2026-12-15T00:00:00Z']
    );
    db.close();

    const reopened = await initDb(dbPath);
    const book = reopened.get('SELECT book_code, title, ddc_main FROM books WHERE book_code = ?', ['BK-001']);
    assert.deepEqual(book, { book_code: 'BK-001', title: 'เขียนโปรแกรมด้วย Node.js', ddc_main: '000' });
    reopened.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('transaction rolls back on error without saving partial writes', async () => {
  const { dir, dbPath } = makeTempDbPath();
  try {
    const db = await initDb(dbPath);
    assert.throws(() => {
      db.transaction(() => {
        db.run(
          'INSERT INTO members (member_code, name, department, phone, created_at) VALUES (?, ?, ?, ?, ?)',
          ['M-001', 'สมหญิง', 'ม.5/1', '0800000000', '2026-12-15T00:00:00Z']
        );
        throw new Error('boom');
      });
    }, /boom/);

    const count = db.get('SELECT COUNT(*) AS n FROM members').n;
    assert.equal(count, 0);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreBuffer rejects invalid files while preserving existing data and accepts valid backup', async () => {
  const { dir, dbPath } = makeTempDbPath();
  try {
    const db = await initDb(dbPath);
    db.run(
      'INSERT INTO members (member_code, name, department, phone, created_at) VALUES (?, ?, ?, ?, ?)',
      ['M-001', 'สมาชิกเดิม', 'ม.4', '', '2026-12-15T00:00:00Z']
    );
    const backup = db.exportBuffer();

    await assert.rejects(() => db.restoreBuffer(Buffer.from('not a sqlite db')));

    // Existing DB still intact after failed restore
    assert.equal(db.get('SELECT name FROM members WHERE member_code = ?', ['M-001']).name, 'สมาชิกเดิม');

    // Mutate then restore from backup
    db.run('DELETE FROM members WHERE member_code = ?', ['M-001']);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM members').n, 0);

    await db.restoreBuffer(backup);
    assert.equal(db.get('SELECT name FROM members WHERE member_code = ?', ['M-001']).name, 'สมาชิกเดิม');
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreBuffer rejects DB with matching table names but wrong columns without breaking live handle', async () => {
  const { dir, dbPath } = makeTempDbPath();
  try {
    const db = await initDb(dbPath);
    db.run(
      'INSERT INTO members (member_code, name, department, phone, created_at) VALUES (?, ?, ?, ?, ?)',
      ['M-KEEP', 'อยู่ครบ', '', '', '2026-12-15T00:00:00Z']
    );

    const SQL = await initSqlJs();
    const bad = new SQL.Database();
    bad.run(`
      CREATE TABLE books (id INTEGER);
      CREATE TABLE members (id INTEGER);
      CREATE TABLE loans (id INTEGER);
      CREATE TABLE settings (wrong_col TEXT);
    `);
    const badBuf = Buffer.from(bad.export());
    bad.close();

    await assert.rejects(() => db.restoreBuffer(badBuf));

    // Live DB handle must still be open and retain original data
    assert.equal(db.get('SELECT name FROM members WHERE member_code = ?', ['M-KEEP']).name, 'อยู่ครบ');
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seed populates all 10 DDC classes idempotently', async () => {
  const { dir, dbPath } = makeTempDbPath();
  try {
    const first = await seed(dbPath);
    assert.equal(first.booksAdded, 10);
    assert.equal(first.membersAdded, 3);

    const second = await seed(dbPath);
    assert.equal(second.booksAdded, 0);
    assert.equal(second.membersAdded, 0);

    const db = await initDb(dbPath);
    const mains = db.all('SELECT DISTINCT ddc_main FROM books ORDER BY ddc_main ASC').map((r) => r.ddc_main);
    assert.deepEqual(mains, ['000', '100', '200', '300', '400', '500', '600', '700', '800', '900']);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
