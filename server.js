'use strict';

const path = require('node:path');
const express = require('express');
const { DDC_CLASSES, validateDdc, getDdcName } = require('./ddc');
const { initDb } = require('./db');

const CREATE_BOOK_STATUSES = new Set(['available', 'damaged', 'lost']);
const RETURN_BOOK_STATUSES = new Set(['available', 'damaged', 'lost']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function todayIso() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseIsoUtcMs(iso) {
  if (typeof iso !== 'string' || !ISO_DATE_RE.test(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  const ms = Date.UTC(y, m - 1, d);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== m || check.getUTCDate() !== d) {
    return null;
  }
  return ms;
}

function addDays(iso, days) {
  const ms = parseIsoUtcMs(iso);
  const next = new Date(ms + days * 86400000);
  const y = next.getUTCFullYear();
  const m = String(next.getUTCMonth() + 1).padStart(2, '0');
  const d = String(next.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function diffDays(laterIso, earlierIso) {
  return Math.round((parseIsoUtcMs(laterIso) - parseIsoUtcMs(earlierIso)) / 86400000);
}

function parseId(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseStrictInt(raw) {
  if (typeof raw === 'number') return Number.isInteger(raw) ? raw : null;
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function cleanStr(val, maxLen = 300) {
  return typeof val === 'string' ? val.trim().slice(0, maxLen) : '';
}

function isUniqueError(err) {
  return err && typeof err.message === 'string' && err.message.includes('UNIQUE constraint failed');
}

function getSettings(db) {
  const rows = db.all('SELECT key, value FROM settings');
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    loan_days: Math.max(1, Number.parseInt(map.loan_days, 10) || 7),
    fine_per_day: Math.max(0, Number.parseInt(map.fine_per_day, 10) || 0),
  };
}

function createApp(db) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/api/ddc', (_req, res) => {
    res.json(DDC_CLASSES);
  });

  app.get('/api/settings', (_req, res) => {
    res.json(getSettings(db));
  });

  app.put('/api/settings', (req, res) => {
    const loanDays = parseStrictInt(req.body?.loan_days);
    const finePerDay = parseStrictInt(req.body?.fine_per_day);
    if (loanDays === null || loanDays < 1 || loanDays > 365) {
      return res.status(400).json({ error: 'จำนวนวันให้ยืมต้องเป็นเลขจำนวนเต็ม 1–365 วัน' });
    }
    if (finePerDay === null || finePerDay < 0 || finePerDay > 10000) {
      return res.status(400).json({ error: 'ค่าปรับต่อวันต้องเป็นเลขจำนวนเต็ม 0–10,000 บาท' });
    }
    db.transaction(() => {
      db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('loan_days', ?)", [String(loanDays)]);
      db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('fine_per_day', ?)", [String(finePerDay)]);
    });
    return res.json({ loan_days: loanDays, fine_per_day: finePerDay });
  });

  app.get('/api/dashboard', (_req, res) => {
    const today = todayIso();
    const { fine_per_day } = getSettings(db);

    const bookStats = db.get(`
      SELECT
        COUNT(*) AS total_books,
        SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) AS available_books,
        SUM(CASE WHEN status = 'borrowed' THEN 1 ELSE 0 END) AS borrowed_books,
        SUM(CASE WHEN status IN ('damaged', 'lost') THEN 1 ELSE 0 END) AS unavailable_books
      FROM books
    `);
    const totalMembers = db.get('SELECT COUNT(*) AS n FROM members').n;
    const loanStats = db.get(
      `SELECT
        COUNT(*) AS active_loans,
        SUM(CASE WHEN due_date < ? THEN 1 ELSE 0 END) AS overdue_loans
       FROM loans WHERE returned_at IS NULL`,
      [today]
    );

    const ddcBookRows = db.all(`
      SELECT ddc_main, COUNT(*) AS count,
             SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) AS available_count
      FROM books GROUP BY ddc_main
    `);
    const ddcLoanRows = db.all(`
      SELECT b.ddc_main, COUNT(*) AS borrow_count
      FROM loans l JOIN books b ON b.id = l.book_id
      GROUP BY b.ddc_main
    `);
    const bookByDdc = new Map(ddcBookRows.map((r) => [r.ddc_main, r]));
    const loanByDdc = new Map(ddcLoanRows.map((r) => [r.ddc_main, r.borrow_count]));

    const ddc_counts = DDC_CLASSES.map((c) => {
      const stats = bookByDdc.get(c.code);
      return {
        code: c.code,
        name: c.name,
        count: stats ? stats.count : 0,
        available_count: stats ? stats.available_count : 0,
        borrow_count: loanByDdc.get(c.code) || 0,
      };
    });

    const overdue_list = db
      .all(
        `SELECT l.id, l.borrowed_at, l.due_date, l.notes,
                b.id AS book_id, b.book_code, b.title, b.call_number, b.ddc_main,
                m.id AS member_id, m.member_code, m.name AS member_name, m.department, m.phone
         FROM loans l
         JOIN books b ON b.id = l.book_id
         JOIN members m ON m.id = l.member_id
         WHERE l.returned_at IS NULL AND l.due_date < ?
         ORDER BY l.due_date ASC`,
        [today]
      )
      .map((row) => {
        const overdue_days = Math.max(0, diffDays(today, row.due_date));
        return { ...row, overdue_days, estimated_fine: overdue_days * fine_per_day };
      });

    res.json({
      today,
      settings: getSettings(db),
      summary: {
        total_books: bookStats.total_books || 0,
        available_books: bookStats.available_books || 0,
        borrowed_books: bookStats.borrowed_books || 0,
        unavailable_books: bookStats.unavailable_books || 0,
        total_members: totalMembers || 0,
        active_loans: loanStats.active_loans || 0,
        overdue_loans: loanStats.overdue_loans || 0,
      },
      ddc_counts,
      overdue_list,
    });
  });

  // --- Books ---
  app.get('/api/books', (req, res) => {
    const clauses = [];
    const params = [];
    const q = cleanStr(req.query.q, 200);
    const ddcMain = cleanStr(req.query.ddc_main, 10);
    const ddcPrefix = cleanStr(req.query.ddc_prefix, 20);
    const status = cleanStr(req.query.status, 20);

    if (q) {
      const like = `%${q}%`;
      clauses.push('(book_code LIKE ? OR title LIKE ? OR author LIKE ? OR isbn LIKE ? OR ddc_code LIKE ? OR call_number LIKE ?)');
      params.push(like, like, like, like, like, like);
    }
    if (ddcMain) {
      clauses.push('ddc_main = ?');
      params.push(ddcMain);
    }
    if (ddcPrefix) {
      clauses.push('ddc_code LIKE ?');
      params.push(`${ddcPrefix}%`);
    }
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.all(`SELECT * FROM books ${where} ORDER BY ddc_code ASC, call_number ASC, book_code ASC`, params);
    res.json(rows.map((r) => ({ ...r, ddc_name: getDdcName(r.ddc_main) })));
  });

  app.post('/api/books', (req, res) => {
    const book_code = cleanStr(req.body?.book_code, 60);
    const title = cleanStr(req.body?.title, 300);
    const author = cleanStr(req.body?.author, 200);
    const isbn = cleanStr(req.body?.isbn, 40);
    const publisher = cleanStr(req.body?.publisher, 200);
    const publish_year = cleanStr(req.body?.publish_year, 20);
    const status = cleanStr(req.body?.status, 20) || 'available';

    if (!book_code) return res.status(400).json({ error: 'กรุณาระบุรหัสทะเบียนหนังสือ' });
    if (!title) return res.status(400).json({ error: 'กรุณาระบุชื่อหนังสือ' });
    if (!CREATE_BOOK_STATUSES.has(status)) {
      return res.status(400).json({ error: 'สถานะหนังสือไม่ถูกต้อง (ต้องเป็น available, damaged หรือ lost)' });
    }

    const ddc = validateDdc(req.body?.ddc_code);
    if (!ddc.ok) return res.status(400).json({ error: ddc.error });

    const call_number = cleanStr(req.body?.call_number, 100) || ddc.normalized;
    const created_at = new Date().toISOString();

    try {
      const info = db.run(
        `INSERT INTO books (book_code, title, author, isbn, ddc_code, ddc_main, call_number, publisher, publish_year, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [book_code, title, author, isbn, ddc.normalized, ddc.main, call_number, publisher, publish_year, status, created_at]
      );
      const book = db.get('SELECT * FROM books WHERE id = ?', [info.lastInsertRowid]);
      return res.status(201).json({ ...book, ddc_name: getDdcName(book.ddc_main) });
    } catch (err) {
      if (isUniqueError(err)) {
        return res.status(409).json({ error: `รหัสทะเบียนหนังสือ "${book_code}" มีอยู่แล้วในระบบ` });
      }
      throw err;
    }
  });

  app.put('/api/books/:id', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'รหัสหนังสือไม่ถูกต้อง' });
    const existing = db.get('SELECT * FROM books WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'ไม่พบหนังสือที่ต้องการแก้ไข' });

    const book_code = cleanStr(req.body?.book_code, 60);
    const title = cleanStr(req.body?.title, 300);
    const author = cleanStr(req.body?.author, 200);
    const isbn = cleanStr(req.body?.isbn, 40);
    const publisher = cleanStr(req.body?.publisher, 200);
    const publish_year = cleanStr(req.body?.publish_year, 20);
    const nextStatus = cleanStr(req.body?.status, 20) || existing.status;

    if (!book_code) return res.status(400).json({ error: 'กรุณาระบุรหัสทะเบียนหนังสือ' });
    if (!title) return res.status(400).json({ error: 'กรุณาระบุชื่อหนังสือ' });

    const ddc = validateDdc(req.body?.ddc_code);
    if (!ddc.ok) return res.status(400).json({ error: ddc.error });

    if (existing.status === 'borrowed' && nextStatus !== 'borrowed') {
      return res.status(409).json({ error: 'หนังสือกำลังถูกยืมอยู่ กรุณาทำรายการคืนหนังสือแทนการเปลี่ยนสถานะ' });
    }
    if (existing.status !== 'borrowed' && !CREATE_BOOK_STATUSES.has(nextStatus)) {
      return res.status(400).json({ error: 'ไม่สามารถตั้งสถานะเป็นถูกยืมโดยตรง กรุณาทำรายการผ่านหน้ายืม-คืน' });
    }

    const call_number = cleanStr(req.body?.call_number, 100) || ddc.normalized;

    try {
      db.run(
        `UPDATE books
         SET book_code = ?, title = ?, author = ?, isbn = ?, ddc_code = ?, ddc_main = ?, call_number = ?, publisher = ?, publish_year = ?, status = ?
         WHERE id = ?`,
        [book_code, title, author, isbn, ddc.normalized, ddc.main, call_number, publisher, publish_year, nextStatus, id]
      );
      const book = db.get('SELECT * FROM books WHERE id = ?', [id]);
      return res.json({ ...book, ddc_name: getDdcName(book.ddc_main) });
    } catch (err) {
      if (isUniqueError(err)) {
        return res.status(409).json({ error: `รหัสทะเบียนหนังสือ "${book_code}" ซ้ำกับเล่มอื่นในระบบ` });
      }
      throw err;
    }
  });

  app.delete('/api/books/:id', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'รหัสหนังสือไม่ถูกต้อง' });
    const existing = db.get('SELECT * FROM books WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'ไม่พบหนังสือที่ต้องการลบ' });

    if (existing.status === 'borrowed') {
      return res.status(409).json({ error: 'ไม่สามารถลบหนังสือที่กำลังถูกยืมได้ กรุณารับคืนก่อน' });
    }
    const loanCount = db.get('SELECT COUNT(*) AS n FROM loans WHERE book_id = ?', [id]).n;
    if (loanCount > 0) {
      return res.status(409).json({ error: 'หนังสือนี้มีประวัติการยืม-คืนในระบบ ไม่สามารถลบได้ (แนะนำให้เปลี่ยนสถานะเป็น ชำรุด หรือ สูญหาย แทน)' });
    }

    db.run('DELETE FROM books WHERE id = ?', [id]);
    return res.json({ ok: true });
  });

  // --- Members ---
  app.get('/api/members', (req, res) => {
    const q = cleanStr(req.query.q, 200);
    const params = [];
    let where = '';
    if (q) {
      const like = `%${q}%`;
      where = 'WHERE m.member_code LIKE ? OR m.name LIKE ? OR m.department LIKE ? OR m.phone LIKE ?';
      params.push(like, like, like, like);
    }
    const rows = db.all(
      `SELECT m.*,
              COUNT(CASE WHEN l.returned_at IS NULL AND l.id IS NOT NULL THEN 1 END) AS active_loans,
              COUNT(l.id) AS total_loans
       FROM members m
       LEFT JOIN loans l ON l.member_id = m.id
       ${where}
       GROUP BY m.id
       ORDER BY m.member_code ASC`,
      params
    );
    res.json(rows);
  });

  app.post('/api/members', (req, res) => {
    const member_code = cleanStr(req.body?.member_code, 60);
    const name = cleanStr(req.body?.name, 200);
    const department = cleanStr(req.body?.department, 120);
    const phone = cleanStr(req.body?.phone, 40);

    if (!member_code) return res.status(400).json({ error: 'กรุณาระบุรหัสสมาชิก' });
    if (!name) return res.status(400).json({ error: 'กรุณาระบุชื่อ-สกุลสมาชิก' });

    try {
      const info = db.run(
        'INSERT INTO members (member_code, name, department, phone, created_at) VALUES (?, ?, ?, ?, ?)',
        [member_code, name, department, phone, new Date().toISOString()]
      );
      return res.status(201).json(db.get('SELECT * FROM members WHERE id = ?', [info.lastInsertRowid]));
    } catch (err) {
      if (isUniqueError(err)) {
        return res.status(409).json({ error: `รหัสสมาชิก "${member_code}" มีอยู่แล้วในระบบ` });
      }
      throw err;
    }
  });

  app.put('/api/members/:id', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'รหัสสมาชิกไม่ถูกต้อง' });
    const existing = db.get('SELECT * FROM members WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'ไม่พบสมาชิกที่ต้องการแก้ไข' });

    const member_code = cleanStr(req.body?.member_code, 60);
    const name = cleanStr(req.body?.name, 200);
    const department = cleanStr(req.body?.department, 120);
    const phone = cleanStr(req.body?.phone, 40);

    if (!member_code) return res.status(400).json({ error: 'กรุณาระบุรหัสสมาชิก' });
    if (!name) return res.status(400).json({ error: 'กรุณาระบุชื่อ-สกุลสมาชิก' });

    try {
      db.run(
        'UPDATE members SET member_code = ?, name = ?, department = ?, phone = ? WHERE id = ?',
        [member_code, name, department, phone, id]
      );
      return res.json(db.get('SELECT * FROM members WHERE id = ?', [id]));
    } catch (err) {
      if (isUniqueError(err)) {
        return res.status(409).json({ error: `รหัสสมาชิก "${member_code}" ซ้ำกับสมาชิกคนอื่นในระบบ` });
      }
      throw err;
    }
  });

  app.delete('/api/members/:id', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'รหัสสมาชิกไม่ถูกต้อง' });
    const existing = db.get('SELECT * FROM members WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'ไม่พบสมาชิกที่ต้องการลบ' });

    const active = db.get('SELECT COUNT(*) AS n FROM loans WHERE member_id = ? AND returned_at IS NULL', [id]).n;
    if (active > 0) {
      return res.status(409).json({ error: 'สมาชิกนี้ยังมีหนังสือค้างส่ง ไม่สามารถลบได้' });
    }
    const total = db.get('SELECT COUNT(*) AS n FROM loans WHERE member_id = ?', [id]).n;
    if (total > 0) {
      return res.status(409).json({ error: 'สมาชิกนี้มีประวัติการยืม-คืนในระบบ ไม่สามารถลบได้เพื่อเก็บหลักฐานอ้างอิง' });
    }

    db.run('DELETE FROM members WHERE id = ?', [id]);
    return res.json({ ok: true });
  });

  app.get('/api/members/:id/loans', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'รหัสสมาชิกไม่ถูกต้อง' });
    if (!db.get('SELECT id FROM members WHERE id = ?', [id])) {
      return res.status(404).json({ error: 'ไม่พบสมาชิก' });
    }
    const today = todayIso();
    const { fine_per_day } = getSettings(db);
    const rows = db
      .all(
        `SELECT l.*, b.book_code, b.title, b.call_number, b.ddc_code, b.ddc_main
         FROM loans l JOIN books b ON b.id = l.book_id
         WHERE l.member_id = ?
         ORDER BY l.id DESC`,
        [id]
      )
      .map((row) => {
        const overdue_days = row.returned_at ? 0 : Math.max(0, diffDays(today, row.due_date));
        return { ...row, overdue_days, estimated_fine: row.returned_at ? row.fine_amount : overdue_days * fine_per_day };
      });
    return res.json(rows);
  });

  // --- Loans ---
  app.get('/api/loans', (req, res) => {
    const today = todayIso();
    const { fine_per_day } = getSettings(db);
    const status = cleanStr(req.query.status, 20) || 'active';
    const q = cleanStr(req.query.q, 200);
    const clauses = [];
    const params = [];

    if (status === 'active') {
      clauses.push('l.returned_at IS NULL');
    } else if (status === 'overdue') {
      clauses.push('l.returned_at IS NULL AND l.due_date < ?');
      params.push(today);
    } else if (status === 'returned') {
      clauses.push('l.returned_at IS NOT NULL');
    }

    if (q) {
      const like = `%${q}%`;
      clauses.push('(b.book_code LIKE ? OR b.title LIKE ? OR b.call_number LIKE ? OR m.member_code LIKE ? OR m.name LIKE ?)');
      params.push(like, like, like, like, like);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .all(
        `SELECT l.*,
                b.book_code, b.title, b.author, b.ddc_code, b.ddc_main, b.call_number,
                m.member_code, m.name AS member_name, m.department, m.phone
         FROM loans l
         JOIN books b ON b.id = l.book_id
         JOIN members m ON m.id = l.member_id
         ${where}
         ORDER BY l.returned_at IS NOT NULL ASC, l.due_date ASC, l.id DESC`,
        params
      )
      .map((row) => {
        const overdue_days = row.returned_at ? 0 : Math.max(0, diffDays(today, row.due_date));
        return {
          ...row,
          overdue_days,
          is_overdue: !row.returned_at && overdue_days > 0,
          estimated_fine: row.returned_at ? row.fine_amount : overdue_days * fine_per_day,
        };
      });

    res.json(rows);
  });

  app.post('/api/loans/borrow', (req, res) => {
    const { loan_days } = getSettings(db);
    const bookId = parseId(req.body?.book_id);
    const bookCode = cleanStr(req.body?.book_code, 60);
    const memberId = parseId(req.body?.member_id);
    const memberCode = cleanStr(req.body?.member_code, 60);
    const notes = cleanStr(req.body?.notes, 300);

    const book = bookId
      ? db.get('SELECT * FROM books WHERE id = ?', [bookId])
      : bookCode
        ? db.get('SELECT * FROM books WHERE book_code = ?', [bookCode])
        : null;
    if (!book) return res.status(404).json({ error: 'ไม่พบหนังสือที่ระบุ' });

    const member = memberId
      ? db.get('SELECT * FROM members WHERE id = ?', [memberId])
      : memberCode
        ? db.get('SELECT * FROM members WHERE member_code = ?', [memberCode])
        : null;
    if (!member) return res.status(404).json({ error: 'ไม่พบสมาชิกที่ระบุ' });

    if (book.status !== 'available') {
      return res.status(409).json({ error: `หนังสือ "${book.title}" ไม่พร้อมให้ยืม (สถานะปัจจุบัน: ${book.status})` });
    }

    const borrowed_at = cleanStr(req.body?.borrowed_at, 20) || todayIso();
    if (parseIsoUtcMs(borrowed_at) === null) {
      return res.status(400).json({ error: 'วันที่ยืมไม่ถูกต้อง (ใช้รูปแบบ YYYY-MM-DD)' });
    }

    const due_date = cleanStr(req.body?.due_date, 20) || addDays(borrowed_at, loan_days);
    if (parseIsoUtcMs(due_date) === null) {
      return res.status(400).json({ error: 'วันกำหนดคืนไม่ถูกต้อง (ใช้รูปแบบ YYYY-MM-DD)' });
    }
    if (diffDays(due_date, borrowed_at) < 0) {
      return res.status(400).json({ error: 'วันกำหนดคืนต้องไม่น้อยกว่าวันที่ยืม' });
    }

    const loanId = db.transaction(() => {
      const updated = db.run("UPDATE books SET status = 'borrowed' WHERE id = ? AND status = 'available'", [book.id]);
      if (updated.changes !== 1) {
        const err = new Error('หนังสือถูกยืมไปแล้ว');
        err.statusCode = 409;
        throw err;
      }
      const info = db.run(
        'INSERT INTO loans (book_id, member_id, borrowed_at, due_date, returned_at, fine_amount, notes) VALUES (?, ?, ?, ?, NULL, 0, ?)',
        [book.id, member.id, borrowed_at, due_date, notes]
      );
      return info.lastInsertRowid;
    });

    const created = db.get(
      `SELECT l.*, b.book_code, b.title, b.call_number, m.member_code, m.name AS member_name
       FROM loans l
       JOIN books b ON b.id = l.book_id
       JOIN members m ON m.id = l.member_id
       WHERE l.id = ?`,
      [loanId]
    );
    return res.status(201).json(created);
  });

  app.post('/api/loans/:id/return', (req, res) => {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'รหัสรายการยืมไม่ถูกต้อง' });

    const loan = db.get('SELECT * FROM loans WHERE id = ?', [id]);
    if (!loan) return res.status(404).json({ error: 'ไม่พบรายการยืม' });
    if (loan.returned_at) return res.status(409).json({ error: 'รายการนี้ถูกคืนไปแล้ว' });

    const returned_at = cleanStr(req.body?.returned_at, 20) || todayIso();
    if (parseIsoUtcMs(returned_at) === null) {
      return res.status(400).json({ error: 'วันที่คืนไม่ถูกต้อง (ใช้รูปแบบ YYYY-MM-DD)' });
    }
    if (diffDays(returned_at, loan.borrowed_at) < 0) {
      return res.status(400).json({ error: 'วันที่คืนต้องไม่น้อยกว่าวันที่ยืม' });
    }

    const { fine_per_day } = getSettings(db);
    const overdueDays = Math.max(0, diffDays(returned_at, loan.due_date));
    let fine_amount = overdueDays * fine_per_day;

    if (req.body?.fine_amount !== undefined && req.body?.fine_amount !== null && req.body?.fine_amount !== '') {
      const override = parseStrictInt(req.body.fine_amount);
      if (override === null || override < 0 || override > 1000000) {
        return res.status(400).json({ error: 'ค่าปรับต้องเป็นเลขจำนวนเต็มตั้งแต่ 0 ขึ้นไป' });
      }
      fine_amount = override;
    }

    const book_status = cleanStr(req.body?.book_status, 20) || 'available';
    if (!RETURN_BOOK_STATUSES.has(book_status)) {
      return res.status(400).json({ error: 'สถานะหนังสือหลังคืนต้องเป็น available, damaged หรือ lost' });
    }

    const notes = req.body?.notes !== undefined ? cleanStr(req.body.notes, 300) : loan.notes;

    db.transaction(() => {
      db.run('UPDATE loans SET returned_at = ?, fine_amount = ?, notes = ? WHERE id = ?', [returned_at, fine_amount, notes, id]);
      db.run('UPDATE books SET status = ? WHERE id = ?', [book_status, loan.book_id]);
    });

    return res.json(db.get('SELECT * FROM loans WHERE id = ?', [id]));
  });

  // --- Backup & Restore ---
  app.get('/api/backup', (_req, res) => {
    const buf = db.exportBuffer();
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="library-backup-${todayIso()}.db"`);
    res.send(buf);
  });

  app.post('/api/restore', express.raw({ type: '*/*', limit: '20mb' }), async (req, res, next) => {
    try {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'ไม่พบข้อมูลไฟล์สำรองที่อัปโหลด' });
      }
      await db.restoreBuffer(req.body);
      return res.json({ ok: true, message: 'กู้คืนฐานข้อมูลเรียบร้อยแล้ว' });
    } catch (err) {
      return res.status(400).json({ error: err.message || 'ไม่สามารถกู้คืนฐานข้อมูลได้' });
    }
  });

  // Error handler (malformed JSON, payload too large, domain statusCode)
  app.use((err, _req, res, _next) => {
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'ไฟล์มีขนาดใหญ่เกินกำหนด (สูงสุด 20 MB)' });
    }
    if (err instanceof SyntaxError && err.status === 400) {
      return res.status(400).json({ error: 'รูปแบบข้อมูล JSON ไม่ถูกต้อง' });
    }
    const status = err?.statusCode || 500;
    return res.status(status).json({ error: status === 500 ? 'เกิดข้อผิดพลาดภายในระบบ' : err.message });
  });

  return app;
}

async function startServer({
  port = Number(process.env.PORT) || 3000,
  host = process.env.HOST || '127.0.0.1',
  dbPath = process.env.DB_PATH || path.join(__dirname, 'data', 'library.db'),
} = {}) {
  const db = await initDb(dbPath);
  const app = createApp(db);
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(port, host, () => resolve(s));
    s.on('error', reject);
  });

  function shutdown() {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return { server, db };
}

if (require.main === module) {
  startServer()
    .then(({ server }) => {
      const addr = server.address();
      console.log(`ระบบห้องสมุดดิวอี้พร้อมใช้งานที่ http://${addr.address}:${addr.port}`);
    })
    .catch((err) => {
      console.error('ไม่สามารถเปิดเซิร์ฟเวอร์ได้:', err.message);
      process.exit(1);
    });
}

module.exports = { createApp, startServer };
