'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const initSqlJs = require('sql.js');

const { hashPassword, verifyPassword, validateUsername, validatePassword, hashSessionToken } = require('../auth');
const { initDb } = require('../db');

function makeTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moji-auth-'));
  return { dir, dbPath: path.join(dir, 'library.db') };
}

test('scrypt password hashing verifies matching passwords and rejects wrong ones', () => {
  const h1 = hashPassword('S3curePass!');
  const h2 = hashPassword('S3curePass!');
  assert.ok(h1.startsWith('scrypt$'));
  assert.notEqual(h1, h2, 'Random salt must produce distinct hashes');
  assert.equal(verifyPassword('S3curePass!', h1), true);
  assert.equal(verifyPassword('WrongPass!', h1), false);
  assert.equal(verifyPassword('S3curePass!', 'invalid-hash'), false);
});

test('validateUsername and validatePassword enforce safe bounds', () => {
  assert.equal(validateUsername('Admin_01').ok, true);
  assert.equal(validateUsername('Admin_01').normalized, 'admin_01');
  assert.equal(validateUsername('ab').ok, false);
  assert.equal(validateUsername('bad user!').ok, false);

  assert.equal(validatePassword('12345678').ok, true);
  assert.equal(validatePassword('1234567').ok, false);
  assert.equal(validatePassword('a'.repeat(129)).ok, false);
});

test('initDb creates users/sessions tables and seeds default admin account', async () => {
  const { dir, dbPath } = makeTempDbPath();
  try {
    const db = await initDb(dbPath);
    const admin = db.get("SELECT username, role, password_hash FROM users WHERE role = 'admin'");
    assert.ok(admin);
    assert.equal(admin.username, 'admin');
    assert.equal(verifyPassword('admin1234', admin.password_hash), true);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreBuffer upgrades legacy 4-table backup with users/sessions and clears stale sessions', async () => {
  const { dir, dbPath } = makeTempDbPath();
  try {
    const db = await initDb(dbPath);
    const admin = db.get("SELECT id FROM users WHERE role = 'admin'");
    const tokHash = hashSessionToken('raw-secret-token');
    db.run(
      'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
      [tokHash, admin.id, '2099-01-01T00:00:00.000Z', '2026-12-15T00:00:00.000Z']
    );

    // Build a legacy 4-table backup (without users/sessions)
    const SQL = await initSqlJs();
    const legacy = new SQL.Database();
    legacy.run(`
      CREATE TABLE books (id INTEGER PRIMARY KEY AUTOINCREMENT, book_code TEXT UNIQUE NOT NULL, title TEXT NOT NULL, author TEXT NOT NULL DEFAULT '', isbn TEXT NOT NULL DEFAULT '', ddc_code TEXT NOT NULL, ddc_main TEXT NOT NULL, call_number TEXT NOT NULL, publisher TEXT NOT NULL DEFAULT '', publish_year TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'available', created_at TEXT NOT NULL);
      CREATE TABLE members (id INTEGER PRIMARY KEY AUTOINCREMENT, member_code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, department TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
      CREATE TABLE loans (id INTEGER PRIMARY KEY AUTOINCREMENT, book_id INTEGER NOT NULL, member_id INTEGER NOT NULL, borrowed_at TEXT NOT NULL, due_date TEXT NOT NULL, returned_at TEXT, fine_amount INTEGER NOT NULL DEFAULT 0, notes TEXT NOT NULL DEFAULT '');
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings (key, value) VALUES ('loan_days', '14');
      INSERT INTO settings (key, value) VALUES ('fine_per_day', '5');
    `);
    const legacyBuf = Buffer.from(legacy.export());
    legacy.close();

    await db.restoreBuffer(legacyBuf);
    assert.equal(db.get("SELECT value FROM settings WHERE key = 'loan_days'").value, '14');
    assert.equal(db.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").n, 1);
    assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions').n, 0);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreBuffer rejects malformed users table, SQLite triggers, and short ADMIN_PASSWORD env', async () => {
  const { dir, dbPath } = makeTempDbPath();
  const prevPass = process.env.ADMIN_PASSWORD;
  try {
    process.env.ADMIN_PASSWORD = 'short';
    await assert.rejects(() => initDb(path.join(dir, 'bad-env.db')), /8/);
    delete process.env.ADMIN_PASSWORD;

    const db = await initDb(dbPath);
    const SQL = await initSqlJs();

    // Case 1: users table present with wrong columns
    const badUsers = new SQL.Database();
    badUsers.run(`
      CREATE TABLE books (id INTEGER PRIMARY KEY, book_code TEXT, title TEXT, author TEXT, isbn TEXT, ddc_code TEXT, ddc_main TEXT, call_number TEXT, publisher TEXT, publish_year TEXT, status TEXT, created_at TEXT);
      CREATE TABLE members (id INTEGER PRIMARY KEY, member_code TEXT, name TEXT, department TEXT, phone TEXT, created_at TEXT);
      CREATE TABLE loans (id INTEGER PRIMARY KEY, book_id INTEGER, member_id INTEGER, borrowed_at TEXT, due_date TEXT, returned_at TEXT, fine_amount INTEGER, notes TEXT);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE users (id INTEGER PRIMARY KEY, role TEXT);
      INSERT INTO users (id, role) VALUES (1, 'admin');
    `);
    await assert.rejects(() => db.restoreBuffer(Buffer.from(badUsers.export())));
    badUsers.close();

    // Case 2: trigger present in uploaded DB
    const withTrigger = new SQL.Database();
    withTrigger.run(`
      CREATE TABLE books (id INTEGER PRIMARY KEY, book_code TEXT, title TEXT, author TEXT, isbn TEXT, ddc_code TEXT, ddc_main TEXT, call_number TEXT, publisher TEXT, publish_year TEXT, status TEXT, created_at TEXT);
      CREATE TABLE members (id INTEGER PRIMARY KEY, member_code TEXT, name TEXT, department TEXT, phone TEXT, created_at TEXT);
      CREATE TABLE loans (id INTEGER PRIMARY KEY, book_id INTEGER, member_id INTEGER, borrowed_at TEXT, due_date TEXT, returned_at TEXT, fine_amount INTEGER, notes TEXT);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
      CREATE TRIGGER evil AFTER INSERT ON settings BEGIN SELECT 1; END;
    `);
    await assert.rejects(() => db.restoreBuffer(Buffer.from(withTrigger.export())), /trigger/i);
    withTrigger.close();

    // Existing live DB still intact
    assert.equal(db.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").n, 1);
    db.close();
  } finally {
    if (prevPass === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevPass;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
