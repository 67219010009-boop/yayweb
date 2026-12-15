'use strict';

const crypto = require('node:crypto');

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const KEY_LEN = 64;
const USERNAME_RE = /^[a-z0-9._-]{3,40}$/;

function scryptAsync(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, KEY_LEN, SCRYPT_PARAMS, (err, buf) => {
      if (err) reject(err);
      else resolve(buf);
    });
  });
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, KEY_LEN, SCRYPT_PARAMS).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

async function hashPasswordAsync(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt)).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function parseStoredHash(storedHash) {
  if (typeof storedHash !== 'string') return null;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return null;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return null;
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (expectedBuf.length !== KEY_LEN) return null;
  return { salt, expectedBuf };
}

function verifyPassword(password, storedHash) {
  if (typeof password !== 'string') return false;
  const parsed = parseStoredHash(storedHash);
  if (!parsed) return false;
  const derivedBuf = crypto.scryptSync(password, parsed.salt, KEY_LEN, SCRYPT_PARAMS);
  return crypto.timingSafeEqual(derivedBuf, parsed.expectedBuf);
}

async function verifyPasswordAsync(password, storedHash) {
  if (typeof password !== 'string') return false;
  const parsed = parseStoredHash(storedHash);
  if (!parsed) return false;
  const derivedBuf = await scryptAsync(password, parsed.salt);
  return crypto.timingSafeEqual(derivedBuf, parsed.expectedBuf);
}

// Constant-time dummy check used when username does not exist to avoid timing enumeration.
const DUMMY_HASH = hashPassword('dummy-timing-guard-password');
async function dummyVerifyAsync(password) {
  await verifyPasswordAsync(typeof password === 'string' ? password : '', DUMMY_HASH);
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
  hashPasswordAsync,
  verifyPassword,
  verifyPasswordAsync,
  dummyVerifyAsync,
  validateUsername,
  validatePassword,
  generateSessionToken,
  hashSessionToken,
};
