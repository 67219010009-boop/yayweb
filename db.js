'use strict';

const fs = require('node:fs');
const path = require('node:path');
const initSqlJs = require('sql.js');

const SQLITE_HEADER = 'SQLite format 3\0';
const REQUIRED_SCHEMA = {
  books: ['id', 'book_code', 'title', 'author', 'isbn', 'ddc_code', 'ddc_main', 'call_number', 'publisher', 'publish_year', 'status', 'created_at'],
  members: ['id', 'member_code', 'name', 'department', 'phone', 'created_at'],
  loans: ['id', 'book_id', 'member_id', 'borrowed_at', 'due_date', 'returned_at', 'fine_amount', 'notes'],
  settings: ['key', 'value'],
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

  CREATE INDEX IF NOT EXISTS idx_books_ddc_main ON books(ddc_main);
  CREATE INDEX IF NOT EXISTS idx_books_status ON books(status);
  CREATE INDEX IF NOT EXISTS idx_loans_book_id ON loans(book_id);
  CREATE INDEX IF NOT EXISTS idx_loans_member_id ON loans(member_id);
  CREATE INDEX IF NOT EXISTS idx_loans_returned_at ON loans(returned_at);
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

  function ensureReady(saveNow) {
    sqlite.run('PRAGMA foreign_keys = ON;');
    sqlite.run(SCHEMA_SQL);
    sqlite.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('loan_days', '7');");
    sqlite.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('fine_per_day', '5');");
    if (saveNow) persist();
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

      // Validate candidate is usable before closing the live DB handle
      candidate.run('PRAGMA foreign_keys = ON;');
      candidate.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('loan_days', '7');");
      candidate.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('fine_per_day', '5');");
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
