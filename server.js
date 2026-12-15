'use strict';

const path = require('node:path');
const express = require('express');
const { DDC_CLASSES, validateDdc, getDdcName } = require('./ddc');
const { initDb } = require('./db');
const {
  hashPasswordAsync,
  verifyPasswordAsync,
  dummyVerifyAsync,
  validateUsername,
  validatePassword,
  generateSessionToken,
  hashSessionToken,
} = require('./auth');

const CREATE_BOOK_STATUSES = new Set(['available', 'damaged', 'lost']);
const RETURN_BOOK_STATUSES = new Set(['available', 'damaged', 'lost']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SESSION_COOKIE = 'moji_sid';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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
  const n = parseStrictInt(raw);
  return n !== null && n > 0 ? n : null;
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

function escapeLike(str) {
  return str.replace(/[\\%_]/g, '\\$&');
}

function isUniqueError(err) {
  return err && typeof err.message === 'string' && err.message.includes('UNIQUE constraint failed');
}

function parseCookie(cookieHeader, name) {
  if (typeof cookieHeader !== 'string' || !cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

function isHttpsRequest(req) {
  return Boolean(req.secure);
}

function setSessionCookie(res, req, token) {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isHttpsRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res, req) {
  const parts = [`${SESSION_COOKIE}=`, 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0'];
  if (isHttpsRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function getSettings(db) {
  const rows = db.all('SELECT key, value FROM settings');
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    loan_days: Math.max(1, Number.parseInt(map.loan_days, 10) || 7),
    fine_per_day: Math.max(0, Number.parseInt(map.fine_per_day, 10) || 0),
  };
}

function nextMemberCode(db) {
  const rows = db.all("SELECT member_code FROM members WHERE member_code LIKE 'M-%'");
  let maxNum = 0;
  for (const r of rows) {
    const m = /^M-(\d{1,9})$/i.exec(r.member_code);
    if (m) maxNum = Math.max(maxNum, Number.parseInt(m[1], 10));
  }
  let candidateNum = maxNum + 1;
  while (candidateNum <= 999999999) {
    const code = `M-${String(candidateNum).padStart(4, '0')}`;
    if (!db.get('SELECT id FROM members WHERE member_code = ?', [code])) return code;
    candidateNum += 1;
  }
  return `M-${Date.now()}`;
}

function loadUserById(db, userId) {
  const row = db.get(
    `SELECT u.id, u.username, u.role, u.member_id,
            m.member_code, m.name, m.department, m.phone
     FROM users u
     LEFT JOIN members m ON m.id = u.member_id
     WHERE u.id = ?`,
    [userId]
  );
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    member_id: row.member_id || null,
    member_code: row.member_code || null,
    name: row.role === 'admin' ? 'บรรณารักษ์ (แอดมิน)' : (row.name || row.username),
    department: row.department || '',
    phone: row.phone || '',
  };
}

function createRateLimiter(maxAttempts, windowMs, maxEntries = 2000) {
  const buckets = new Map();

  function evictIfNeeded(now) {
    if (buckets.size < maxEntries) return;
    for (const [key, entry] of buckets) {
      if (entry.resetAt <= now) buckets.delete(key);
    }
    while (buckets.size >= maxEntries) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  return {
    check(key) {
      const now = Date.now();
      const entry = buckets.get(key);
      if (!entry || entry.resetAt <= now) return { allowed: true, retryAfterSec: 0 };
      if (entry.count >= maxAttempts) {
        return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
      }
      return { allowed: true, retryAfterSec: 0 };
    },
    recordFailure(key) {
      const now = Date.now();
      evictIfNeeded(now);
      const entry = buckets.get(key);
      if (!entry || entry.resetAt <= now) {
        buckets.set(key, { count: 1, resetAt: now + windowMs });
      } else {
        entry.count += 1;
      }
    },
    clear(key) {
      buckets.delete(key);
    },
  };
}

function createApp(db, options = {}) {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true') {
    app.set('trust proxy', 1);
  }

  const maxLoginAttempts = options.rateLimitMax || 10;
  const windowMs = options.rateLimitWindowMs || 15 * 60 * 1000;
  const loginAccountLimiter = createRateLimiter(maxLoginAttempts, windowMs);
  const loginIpSprayLimiter = createRateLimiter(maxLoginAttempts * 3, windowMs);
  const registerLimiter = createRateLimiter(options.registerRateLimitMax || 15, windowMs);

  // Security headers on every response
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
    );
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });

  // Cross-origin CSRF guard for all mutating API requests
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return res.status(403).json({ error: 'ไม่อนุญาตให้ส่งคำขอข้ามแหล่งที่มา (CSRF blocked)' });
    }
    const origin = req.headers.origin;
    if (origin) {
      try {
        const parsed = new URL(origin);
        if (parsed.host !== req.headers.host) {
          return res.status(403).json({ error: 'แหล่งที่มาของคำขอไม่ตรงกับเซิร์ฟเวอร์ (CSRF blocked)' });
        }
      } catch (_) {
        return res.status(403).json({ error: 'Origin header ไม่ถูกต้อง' });
      }
    } else if (req.headers.referer) {
      try {
        const parsedRef = new URL(req.headers.referer);
        if (parsedRef.host !== req.headers.host) {
          return res.status(403).json({ error: 'Referer ไม่ตรงกับเซิร์ฟเวอร์ (CSRF blocked)' });
        }
      } catch (_) {
        return res.status(403).json({ error: 'Referer header ไม่ถูกต้อง' });
      }
    }
    return next();
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  // Attach authenticated user from HttpOnly session cookie (read-only; no sync disk write on GET)
  app.use('/api', (req, _res, next) => {
    req.user = null;
    req.sessionTokenHash = null;
    const rawToken = parseCookie(req.headers.cookie, SESSION_COOKIE);
    if (!rawToken) return next();

    const tokenHash = hashSessionToken(rawToken);
    const session = db.get('SELECT user_id, expires_at FROM sessions WHERE token_hash = ?', [tokenHash]);
    if (!session || session.expires_at <= new Date().toISOString()) {
      return next();
    }

    const user = loadUserById(db, session.user_id);
    if (user) {
      req.user = user;
      req.sessionTokenHash = tokenHash;
    }
    return next();
  });

  function requireAuth(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบก่อนใช้งาน' });
    }
    return next();
  }

  function requireAdmin(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบก่อนใช้งาน' });
    }
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'ไม่มีสิทธิ์เข้าถึง (เฉพาะแอดมิน/บรรณารักษ์เท่านั้น)' });
    }
    return next();
  }

  function issueSession(req, res, userId) {
    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    db.run(
      'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
      [tokenHash, userId, expiresAt, now.toISOString()]
    );
    setSessionCookie(res, req, token);
  }

  // --- Public Reference & Auth Routes ---
  app.get('/api/ddc', (_req, res) => {
    res.json(DDC_CLASSES);
  });

  app.get('/api/auth/me', (req, res) => {
    res.json({ user: req.user });
  });

  app.post('/api/auth/login', async (req, res, next) => {
    try {
      const ipKey = req.ip || req.socket?.remoteAddress || 'unknown';
      const username = cleanStr(req.body?.username, 60).toLowerCase();
      const accountKey = `${ipKey}:${username || '_'}`;

      const ipCheck = loginIpSprayLimiter.check(ipKey);
      const acctCheck = loginAccountLimiter.check(accountKey);
      if (!ipCheck.allowed || !acctCheck.allowed) {
        const retry = Math.max(ipCheck.retryAfterSec, acctCheck.retryAfterSec);
        res.setHeader('Retry-After', String(retry));
        return res.status(429).json({ error: 'ลองเข้าสู่ระบบผิดหลายครั้งเกินไป กรุณารอสักครู่แล้วลองใหม่' });
      }

      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!username || !password || password.length > 128) {
        loginAccountLimiter.recordFailure(accountKey);
        loginIpSprayLimiter.recordFailure(ipKey);
        return res.status(400).json({ error: 'กรุณากรอกชื่อผู้ใช้และรหัสผ่าน' });
      }

      const userRow = db.get('SELECT id, password_hash FROM users WHERE username = ?', [username]);
      if (!userRow) {
        await dummyVerifyAsync(password);
        loginAccountLimiter.recordFailure(accountKey);
        loginIpSprayLimiter.recordFailure(ipKey);
        return res.status(401).json({ error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' });
      }

      const valid = await verifyPasswordAsync(password, userRow.password_hash);
      if (!valid) {
        loginAccountLimiter.recordFailure(accountKey);
        loginIpSprayLimiter.recordFailure(ipKey);
        return res.status(401).json({ error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' });
      }

      // Only clear the specific account bucket — never clear the IP spray bucket
      loginAccountLimiter.clear(accountKey);
      db.transaction(() => {
        if (req.sessionTokenHash) {
          db.run('DELETE FROM sessions WHERE token_hash = ?', [req.sessionTokenHash]);
        }
        db.run('DELETE FROM sessions WHERE expires_at <= ?', [new Date().toISOString()]);
        issueSession(req, res, userRow.id);
      });
      return res.json({ user: loadUserById(db, userRow.id) });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/auth/register', async (req, res, next) => {
    try {
      const ipKey = req.ip || req.socket?.remoteAddress || 'unknown';
      const limitState = registerLimiter.check(ipKey);
      if (!limitState.allowed) {
        res.setHeader('Retry-After', String(limitState.retryAfterSec));
        return res.status(429).json({ error: 'มีการสมัครสมาชิกถี่เกินไป กรุณารอสักครู่แล้วลองใหม่' });
      }

      const uCheck = validateUsername(req.body?.username);
      if (!uCheck.ok) return res.status(400).json({ error: uCheck.error });

      const pCheck = validatePassword(req.body?.password);
      if (!pCheck.ok) return res.status(400).json({ error: pCheck.error });

      const name = cleanStr(req.body?.name, 200);
      const department = cleanStr(req.body?.department, 120);
      const phone = cleanStr(req.body?.phone, 40);
      if (!name) return res.status(400).json({ error: 'กรุณาระบุชื่อ-สกุล' });

      const passwordHash = await hashPasswordAsync(req.body.password);
      const nowIso = new Date().toISOString();

      let createdUserId;
      try {
        createdUserId = db.transaction(() => {
          if (db.get('SELECT id FROM users WHERE username = ?', [uCheck.normalized])) {
            const err = new Error(`ชื่อผู้ใช้ "${uCheck.normalized}" ถูกใช้งานแล้ว`);
            err.statusCode = 409;
            throw err;
          }
          const memberCode = nextMemberCode(db);
          const memberInfo = db.run(
            'INSERT INTO members (member_code, name, department, phone, created_at) VALUES (?, ?, ?, ?, ?)',
            [memberCode, name, department, phone, nowIso]
          );
          // Role is always hardcoded to 'member' — never accept role from request body.
          const userInfo = db.run(
            "INSERT INTO users (username, password_hash, role, member_id, created_at) VALUES (?, ?, 'member', ?, ?)",
            [uCheck.normalized, passwordHash, memberInfo.lastInsertRowid, nowIso]
          );
          return userInfo.lastInsertRowid;
        });
      } catch (err) {
        registerLimiter.recordFailure(ipKey);
        if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
        if (isUniqueError(err)) return res.status(409).json({ error: `ชื่อผู้ใช้ "${uCheck.normalized}" ถูกใช้งานแล้ว` });
        throw err;
      }

      registerLimiter.recordFailure(ipKey);
      db.transaction(() => {
        if (req.sessionTokenHash) {
          db.run('DELETE FROM sessions WHERE token_hash = ?', [req.sessionTokenHash]);
        }
        issueSession(req, res, createdUserId);
      });
      return res.status(201).json({ user: loadUserById(db, createdUserId) });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    if (req.sessionTokenHash) {
      db.run('DELETE FROM sessions WHERE token_hash = ?', [req.sessionTokenHash]);
    }
    clearSessionCookie(res, req);
    return res.json({ ok: true });
  });

  app.post('/api/auth/change-password', requireAuth, async (req, res, next) => {
    try {
      const ipKey = req.ip || req.socket?.remoteAddress || 'unknown';
      const accountKey = `${ipKey}:${req.user.username}`;
      const acctCheck = loginAccountLimiter.check(accountKey);
      if (!acctCheck.allowed) {
        res.setHeader('Retry-After', String(acctCheck.retryAfterSec));
        return res.status(429).json({ error: 'ลองยืนยันรหัสผ่านผิดหลายครั้งเกินไป กรุณารอสักครู่' });
      }

      const currentPassword = typeof req.body?.current_password === 'string' ? req.body.current_password : '';
      const newPassword = typeof req.body?.new_password === 'string' ? req.body.new_password : '';

      if (!currentPassword || currentPassword.length > 128) {
        return res.status(400).json({ error: 'กรุณากรอกรหัสผ่านปัจจุบัน' });
      }
      const pCheck = validatePassword(newPassword);
      if (!pCheck.ok) return res.status(400).json({ error: pCheck.error });

      const userRow = db.get('SELECT id, password_hash FROM users WHERE id = ?', [req.user.id]);
      if (!userRow || !(await verifyPasswordAsync(currentPassword, userRow.password_hash))) {
        loginAccountLimiter.recordFailure(accountKey);
        return res.status(401).json({ error: 'รหัสผ่านปัจจุบันไม่ถูกต้อง' });
      }

      loginAccountLimiter.clear(accountKey);
      const nextHash = await hashPasswordAsync(newPassword);
      db.transaction(() => {
        db.run('UPDATE users SET password_hash = ? WHERE id = ?', [nextHash, req.user.id]);
        db.run('DELETE FROM sessions WHERE user_id = ?', [req.user.id]);
        issueSession(req, res, req.user.id);
      });
      return res.json({ ok: true, message: 'เปลี่ยนรหัสผ่านเรียบร้อยแล้ว' });
    } catch (err) {
      return next(err);
    }
  });

  // --- Member Self-Service Read-Only Loans (Option 2) ---
  app.get('/api/my/loans', requireAuth, (req, res) => {
    const today = todayIso();
    const { fine_per_day } = getSettings(db);
    if (!req.user.member_id) {
      return res.json({
        summary: { active_loans: 0, overdue_loans: 0, returned_loans: 0, estimated_fine: 0 },
        loans: [],
      });
    }

    const loans = db
      .all(
        `SELECT l.*, b.book_code, b.title, b.author, b.call_number, b.ddc_code, b.ddc_main
         FROM loans l JOIN books b ON b.id = l.book_id
         WHERE l.member_id = ?
         ORDER BY l.returned_at IS NOT NULL ASC, l.due_date ASC, l.id DESC`,
        [req.user.member_id]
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

    const active = loans.filter((l) => !l.returned_at);
    const overdue = active.filter((l) => l.is_overdue);
    const returned = loans.filter((l) => Boolean(l.returned_at));
    const estimated_fine = active.reduce((sum, l) => sum + l.estimated_fine, 0);

    return res.json({
      summary: {
        active_loans: active.length,
        overdue_loans: overdue.length,
        returned_loans: returned.length,
        estimated_fine,
      },
      loans,
    });
  });

  // --- Settings (Admin only) ---
  app.get('/api/settings', requireAdmin, (_req, res) => {
    res.json(getSettings(db));
  });

  app.put('/api/settings', requireAdmin, (req, res) => {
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

  // --- Dashboard (Admin only) ---
  app.get('/api/dashboard', requireAdmin, (_req, res) => {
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

  // --- Books (Read: any logged-in user; Write: admin only) ---
  app.get('/api/books', requireAuth, (req, res) => {
    const clauses = [];
    const params = [];
    const q = cleanStr(req.query.q, 200);
    const ddcMain = cleanStr(req.query.ddc_main, 10);
    const ddcPrefix = cleanStr(req.query.ddc_prefix, 20);
    const status = cleanStr(req.query.status, 20);

    if (q) {
      const like = `%${escapeLike(q)}%`;
      clauses.push("(book_code LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR author LIKE ? ESCAPE '\\' OR isbn LIKE ? ESCAPE '\\' OR ddc_code LIKE ? ESCAPE '\\' OR call_number LIKE ? ESCAPE '\\')");
      params.push(like, like, like, like, like, like);
    }
    if (ddcMain) {
      clauses.push('ddc_main = ?');
      params.push(ddcMain);
    }
    if (ddcPrefix) {
      clauses.push("ddc_code LIKE ? ESCAPE '\\'");
      params.push(`${escapeLike(ddcPrefix)}%`);
    }
    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.all(`SELECT * FROM books ${where} ORDER BY ddc_code ASC, call_number ASC, book_code ASC`, params);
    res.json(rows.map((r) => ({ ...r, ddc_name: getDdcName(r.ddc_main) })));
  });

  app.post('/api/books', requireAdmin, (req, res) => {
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

  app.put('/api/books/:id', requireAdmin, (req, res) => {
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

  app.delete('/api/books/:id', requireAdmin, (req, res) => {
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

  // --- Members (Admin only) ---
  app.get('/api/members', requireAdmin, (req, res) => {
    const q = cleanStr(req.query.q, 200);
    const params = [];
    let where = '';
    if (q) {
      const like = `%${escapeLike(q)}%`;
      where = "WHERE m.member_code LIKE ? ESCAPE '\\' OR m.name LIKE ? ESCAPE '\\' OR m.department LIKE ? ESCAPE '\\' OR m.phone LIKE ? ESCAPE '\\'";
      params.push(like, like, like, like);
    }
    const rows = db.all(
      `SELECT m.*,
              u.username AS account_username,
              COUNT(CASE WHEN l.returned_at IS NULL AND l.id IS NOT NULL THEN 1 END) AS active_loans,
              COUNT(l.id) AS total_loans
       FROM members m
       LEFT JOIN users u ON u.member_id = m.id
       LEFT JOIN loans l ON l.member_id = m.id
       ${where}
       GROUP BY m.id
       ORDER BY m.member_code ASC`,
      params
    );
    res.json(rows);
  });

  app.post('/api/members', requireAdmin, (req, res) => {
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

  app.put('/api/members/:id', requireAdmin, (req, res) => {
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

  app.delete('/api/members/:id', requireAdmin, (req, res) => {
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

  app.get('/api/members/:id/loans', requireAdmin, (req, res) => {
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

  // --- Loans (Admin only) ---
  app.get('/api/loans', requireAdmin, (req, res) => {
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
      const like = `%${escapeLike(q)}%`;
      clauses.push("(b.book_code LIKE ? ESCAPE '\\' OR b.title LIKE ? ESCAPE '\\' OR b.call_number LIKE ? ESCAPE '\\' OR m.member_code LIKE ? ESCAPE '\\' OR m.name LIKE ? ESCAPE '\\')");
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

  app.post('/api/loans/borrow', requireAdmin, (req, res) => {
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

  app.post('/api/loans/:id/return', requireAdmin, (req, res) => {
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

  // --- Backup & Restore (Admin only) ---
  app.get('/api/backup', requireAdmin, (_req, res) => {
    const buf = db.exportBuffer();
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="library-backup-${todayIso()}.db"`);
    res.send(buf);
  });

  app.post('/api/restore', requireAdmin, express.raw({ type: 'application/octet-stream', limit: '20mb' }), async (req, res) => {
    try {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'ไม่พบข้อมูลไฟล์สำรองที่อัปโหลด' });
      }
      await db.restoreBuffer(req.body);
      // Re-issue session for the restoring admin if their username still exists; otherwise force clean login
      const restoredAdmin = db.get("SELECT id FROM users WHERE username = ? AND role = 'admin'", [req.user.username]);
      if (restoredAdmin) {
        issueSession(req, res, restoredAdmin.id);
        return res.json({ ok: true, message: 'กู้คืนฐานข้อมูลเรียบร้อยแล้ว' });
      }
      clearSessionCookie(res, req);
      return res.json({ ok: true, require_relogin: true, message: 'กู้คืนฐานข้อมูลเรียบร้อยแล้ว กรุณาเข้าสู่ระบบใหม่' });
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
