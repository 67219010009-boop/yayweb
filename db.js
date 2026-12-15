'use strict';

const fs = require('node:fs');
const path = require('node:path');
const initSqlJs = require('sql.js');
const { hashPassword, validateUsername, validatePassword } = require('./auth');

const SQLITE_HEADER = 'SQLite format 3\0';
const REQUIRED_SCHEMA = {
  books: ['id', 'book_code', 'title', 'author', 'isbn', 'ddc_code', 'ddc_main', 'call_number', 'publisher', 'publish_year', 'status', 'created_at'],
  members: ['id', 'member_code', 'name', 'department', 'phone', 'created_at'],
  loans: ['id', 'book_id', 'member_id', 'borrowed_at', 'due_date', 'returned_at', 'fine_amount', 'notes'],
  settings: ['key', 'value'],
};
const OPTIONAL_AUTH_SCHEMA = {
  users: ['id', 'username', 'password_hash', 'role', 'member_id', 'created_at'],
  sessions: ['token_hash', 'user_id', 'expires_at', 'created_at'],
};

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_code TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    isbn TEXT NOT NULL DEFAULT '',
    ddc_code TEXT NOT NULL,
    ddc_main TEXT NOT NULL,
    call_number TEXT NOT NULL,
    publisher TEXT NOT NULL DEFAULT '',
    publish_year TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'borrowed', 'damaged', 'lost')),
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    member_code TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    department TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS loans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL REFERENCES books(id),
    member_id INTEGER NOT NULL REFERENCES members(id),
    borrowed_at TEXT NOT NULL,
    due_date TEXT NOT NULL,
    returned_at TEXT,
    fine_amount INTEGER NOT NULL DEFAULT 0,
    notes TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    member_id INTEGER UNIQUE REFERENCES members(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_books_ddc_main ON books(ddc_main);
  CREATE INDEX IF NOT EXISTS idx_books_status ON books(status);
  CREATE INDEX IF NOT EXISTS idx_loans_book_id ON loans(book_id);
  CREATE INDEX IF NOT EXISTS idx_loans_member_id ON loans(member_id);
  CREATE INDEX IF NOT EXISTS idx_loans_returned_at ON loans(returned_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
`;

let sqlPromise;
function getSql() {
  if (!sqlPromise) {
    sqlPromise = initSqlJs();
  }
  return sqlPromise;
}

async function initDb(dbPath = path.join(__dirname, 'data', 'library.db')) {
  const SQL = await getSql();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const exists = fs.existsSync(dbPath);
  let sqlite = exists ? new SQL.Database(fs.readFileSync(dbPath)) : new SQL.Database();
  let inTx = false;

  function persist() {
    const tmpPath = `${dbPath}.tmp`;
    fs.writeFileSync(tmpPath, Buffer.from(sqlite.export()));
    fs.renameSync(tmpPath, dbPath);
  }

  function ensureDefaultAdmin(target) {
    const stmt = target.prepare("SELECT COUNT(*) FROM users WHERE role = 'admin';");
    let count = 0;
    try {
      if (stmt.step()) count = Number(stmt.get()[0] || 0);
    } finally {
      stmt.free();
    }
    if (count === 0) {
      let adminUser = 'admin';
      if (process.env.ADMIN_USER !== undefined && process.env.ADMIN_USER !== '') {
        const uCheck = validateUsername(process.env.ADMIN_USER);
        if (!uCheck.ok) throw new Error(`ADMIN_USER ไม่ถูกต้อง: ${uCheck.error}`);
        adminUser = uCheck.normalized;
      }
      let adminPass = 'admin1234';
      if (process.env.ADMIN_PASSWORD !== undefined && process.env.ADMIN_PASSWORD !== '') {
        const pCheck = validatePassword(process.env.ADMIN_PASSWORD);
        if (!pCheck.ok) throw new Error(`ADMIN_PASSWORD ไม่ถูกต้อง: ${pCheck.error}`);
        adminPass = process.env.ADMIN_PASSWORD;
      }

      target.run(
        "INSERT OR IGNORE INTO users (username, password_hash, role, member_id, created_at) VALUES (?, ?, 'admin', NULL, ?);",
        [adminUser, hashPassword(adminPass), new Date().toISOString()]
      );

      // Verify an admin row actually exists (guards against username collision with a member row)
      const verifyStmt = target.prepare("SELECT COUNT(*) FROM users WHERE role = 'admin';");
      let finalCount = 0;
      try {
        if (verifyStmt.step()) finalCount = Number(verifyStmt.get()[0] || 0);
      } finally {
        verifyStmt.free();
      }
      if (finalCount === 0) {
        throw new Error(`ไม่สามารถสร้างบัญชีแอดมิน "${adminUser}" ได้ เนื่องจากชื่อผู้ใช้ซ้ำกับสมาชิกที่มีอยู่แล้ว`);
      }
      return true;
    }
    return false;
  }

  function ensureReady(saveNow) {
    sqlite.run('PRAGMA foreign_keys = ON;');
    sqlite.run(SCHEMA_SQL);
    sqlite.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('loan_days', '7');");
    sqlite.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('fine_per_day', '5');");
    const seededAdmin = ensureDefaultAdmin(sqlite);
    sqlite.run('DELETE FROM sessions WHERE expires_at <= ?;', [new Date().toISOString()]);
    if (saveNow || seededAdmin) persist();
  }

  ensureReady(!exists);

  function all(sql, params = []) {
    const stmt = sqlite.prepare(sql);
    try {
      stmt.bind(params);
      const rows = [];
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
      return rows;
    } finally {
      stmt.free();
    }
  }

  function get(sql, params = []) {
    const rows = all(sql, params);
    return rows.length > 0 ? rows[0] : null;
  }

  function run(sql, params = []) {
    sqlite.run(sql, params);
    const changes = sqlite.getRowsModified();
    const idRow = get('SELECT last_insert_rowid() AS id');
    if (!inTx) persist();
    return { lastInsertRowid: idRow ? idRow.id : 0, changes };
  }

  function transaction(fn) {
    if (inTx) return fn();
    sqlite.run('BEGIN TRANSACTION;');
    inTx = true;
    try {
      const result = fn();
      sqlite.run('COMMIT;');
      inTx = false;
      persist();
      return result;
    } catch (err) {
      inTx = false;
      try {
        sqlite.run('ROLLBACK;');
      } catch (_) {
        // SQLite already rolled back on constraint/fatal error
      }
      throw err;
    }
  }

  function exportBuffer() {
    return Buffer.from(sqlite.export());
  }

  async function restoreBuffer(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 16 || buf.subarray(0, 16).toString('utf8') !== SQLITE_HEADER) {
      throw new Error('ไฟล์ที่อัปโหลดไม่ใช่ฐานข้อมูล SQLite ที่ถูกต้อง');
    }

    let candidate;
    try {
      candidate = new SQL.Database(new Uint8Array(buf));
      const checkStmt = candidate.prepare('PRAGMA integrity_check;');
      let integrity = '';
      try {
        if (checkStmt.step()) integrity = String(checkStmt.get()[0] || '');
      } finally {
        checkStmt.free();
      }
      if (integrity.toLowerCase() !== 'ok') {
        throw new Error('ไฟล์ฐานข้อมูลเสียหาย (integrity check ไม่ผ่าน)');
      }

      // Reject SQLite triggers before running any DML on candidate DB
      const trigStmt = candidate.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger';");
      try {
        if (trigStmt.step()) {
          throw new Error('ไฟล์ฐานข้อมูลมี SQLite trigger ที่ไม่ได้รับอนุญาต');
        }
      } finally {
        trigStmt.free();
      }

      const tblStmt = candidate.prepare("SELECT name FROM sqlite_master WHERE type = 'table';");
      const tables = new Set();
      try {
        while (tblStmt.step()) tables.add(String(tblStmt.get()[0]));
      } finally {
        tblStmt.free();
      }
      for (const [tableName, requiredCols] of Object.entries(REQUIRED_SCHEMA)) {
        if (!tables.has(tableName)) {
          throw new Error(`ไฟล์ฐานข้อมูลไม่ครบตารางที่จำเป็น (ขาดตาราง ${tableName})`);
        }
        const colStmt = candidate.prepare(`PRAGMA table_info(${tableName});`);
        const cols = new Set();
        try {
          while (colStmt.step()) cols.add(String(colStmt.get()[1]));
        } finally {
          colStmt.free();
        }
        for (const col of requiredCols) {
          if (!cols.has(col)) {
            throw new Error(`โครงสร้างตาราง ${tableName} ไม่ตรงกับระบบ (ขาดคอลัมน์ ${col})`);
          }
        }
      }

      // If auth tables already exist in backup, validate their columns strictly too
      for (const [tableName, requiredCols] of Object.entries(OPTIONAL_AUTH_SCHEMA)) {
        if (!tables.has(tableName)) continue;
        const colStmt = candidate.prepare(`PRAGMA table_info(${tableName});`);
        const cols = new Set();
        try {
          while (colStmt.step()) cols.add(String(colStmt.get()[1]));
        } finally {
          colStmt.free();
        }
        for (const col of requiredCols) {
          if (!cols.has(col)) {
            throw new Error(`โครงสร้างตาราง ${tableName} ไม่ตรงกับระบบ (ขาดคอลัมน์ ${col})`);
          }
        }
      }

      // Verify foreign key integrity before accepting backup
      const fkStmt = candidate.prepare('PRAGMA foreign_key_check;');
      try {
        if (fkStmt.step()) {
          throw new Error('ไฟล์ฐานข้อมูลมีความสัมพันธ์ตาราง (foreign key) ไม่สมบูรณ์');
        }
      } finally {
        fkStmt.free();
      }

      // Validate candidate is usable, upgrade auth tables if restoring a legacy backup, and clear stale sessions
      candidate.run('PRAGMA foreign_keys = ON;');
      candidate.run(SCHEMA_SQL);
      candidate.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('loan_days', '7');");
      candidate.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('fine_per_day', '5');");
      ensureDefaultAdmin(candidate);
      candidate.run('DELETE FROM sessions;');
    } catch (err) {
      if (candidate) candidate.close();
      throw err;
    }

    // Back up current DB before swapping
    if (fs.existsSync(dbPath)) {
      fs.copyFileSync(dbPath, `${dbPath}.bak`);
    }
    sqlite.close();
    sqlite = candidate;
    persist();
  }

  function close() {
    sqlite.close();
  }

  return { dbPath, all, get, run, transaction, exportBuffer, restoreBuffer, close };
}

module.exports = { initDb };
