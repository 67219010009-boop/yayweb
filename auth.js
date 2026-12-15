'use strict';

const crypto = require('node:crypto');

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const KEY_LEN = 64;
const USERNAME_RE = /^[a-z0-9._-]{3,40}$/;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, KEY_LEN, SCRYPT_PARAMS).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (expectedBuf.length !== KEY_LEN) return false;
  const derivedBuf = crypto.scryptSync(password, salt, KEY_LEN, SCRYPT_PARAMS);
  return crypto.timingSafeEqual(derivedBuf, expectedBuf);
}

// Constant-time dummy check used when username does not exist to avoid timing enumeration.
const DUMMY_HASH = hashPassword('dummy-timing-guard-password');
function dummyVerify(password) {
  verifyPassword(typeof password === 'string' ? password : '', DUMMY_HASH);
}

function validateUsername(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'กรุณาระบุชื่อผู้ใช้ (ภาษาอังกฤษ/ตัวเลข 3–40 ตัวอักษร)' };
  }
  const normalized = raw.trim().toLowerCase();
  if (!USERNAME_RE.test(normalized)) {
    return { ok: false, error: 'ชื่อผู้ใช้ต้องใช้ตัวอักษรอังกฤษ ตัวเลข จุด ขีดกลาง หรือขีดล่าง ความยาว 3–40 ตัวอักษร' };
  }
  return { ok: true, normalized };
}

function validatePassword(raw) {
  if (typeof raw !== 'string' || raw.length < 8) {
    return { ok: false, error: 'รหัสผ่านต้องมีความยาวอย่างน้อย 8 ตัวอักษร' };
  }
  if (raw.length > 128) {
    return { ok: false, error: 'รหัสผ่านต้องไม่เกิน 128 ตัวอักษร' };
  }
  return { ok: true };
}

function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

module.exports = {
  hashPassword,
  verifyPassword,
  dummyVerify,
  validateUsername,
  validatePassword,
  generateSessionToken,
  hashSessionToken,
};
