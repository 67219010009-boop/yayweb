# Portable Dewey Decimal Library System Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a portable, all-in-one Node.js + Express + `sql.js` library book borrow-and-return web app organized by the user's exact 10 Thai Dewey Decimal Classification (`000`–`900`) categories, runnable via Node.js scripts or Docker with complete Thai installation docs in the folder.

**Architecture:** Single Express server (`server.js`) backed by an in-memory `sql.js` SQLite database persisted atomically to `data/library.db` (`db.js`), with a static Thai DDC reference/validator (`ddc.js`) and an offline vanilla HTML/CSS/JS frontend (`public/`). Everything lives in one self-contained folder with `start.bat`, `start.sh`, `Dockerfile`, `docker-compose.yml`, `seed.js`, and `README.md`.

**Tech Stack:** Node.js LTS (v18+), Express, `sql.js` (pure-JS/WASM SQLite), Vanilla HTML/CSS/JS, Node built-in `node:test` + `node:assert`, Docker.

**Spec:** `docs/superpowers/specs/2026-12-15-ddc-library-design.md`

## Global Constraints

- Runtime dependencies strictly limited to `express` and `sql.js` (zero devDependencies; pure JS/WASM only for cross-OS `node_modules` portability).
- Exact 10 Thai DDC main classes (`000`–`900`) copied verbatim from the user's PDF table; `ddc_code` validated with `/^\d{3}(\.\d{1,6})?$/`.
- Default server binding is `127.0.0.1` (`HOST` env override, `PORT` default `3000`).
- Every SQL query uses parameterized bindings (`?`) with `PRAGMA foreign_keys = ON`; every mutating write persists atomically (`tmp` + `rename`) to `data/library.db`.
- Frontend works 100% offline (no external CDN fonts/CSS/JS) and renders all user data safely via `textContent` (no unescaped `innerHTML`).

## Review Focus

1. **Persistence across restarts:** Mutating operations (book/member/loan/settings) must survive closing and reopening `data/library.db` from disk.
2. **Invalid borrow states:** Borrowing an already `borrowed`, `damaged`, or `lost` book must return HTTP 409 without mutating `books.status` or inserting a loan.
3. **Delete protection with history:** Deleting a book or member with active or historical loans must return HTTP 409 and leave data intact.
4. **Restore integrity:** Uploading a corrupt, non-SQLite, or wrong-schema file to `POST /api/restore` must return HTTP 400 and preserve the existing `data/library.db`.
5. **Date/fine & DDC boundaries:** Overdue fines across month/year boundaries, fine waiver (`fine_amount: 0`), `due_date < borrowed_at`, and malformed DDC codes (`"99"`, `"abc"`, `"005."`) must behave accurately.

---

### Task 1: Project Setup, DDC Reference (`ddc.js`), & Portable SQLite Layer (`db.js`)

**Files:**
- Create: `package.json`, `.gitignore`, `ddc.js`, `db.js`
- Test: `test/core.test.js`

**Interfaces:**
- Produces `ddc.js`:
  - `DDC_CLASSES`: readonly array of 10 `{ code, name }` objects (`"000"`..`"900"` verbatim Thai labels from spec)
  - `validateDdc(code: string) -> { ok: boolean, normalized?: string, main?: string, error?: string }`
  - `getDdcName(mainCode: string) -> string`
- Produces `db.js`:
  - `initDb(dbPath?: string) -> Promise<DbHandle>`
  - `DbHandle`: `{ dbPath, all(sql, params), get(sql, params), run(sql, params), transaction(fn), exportBuffer(), restoreBuffer(buf), close() }`

- [ ] **Step 1: Initialize `package.json`, `.gitignore`, and install `express` + `sql.js`**
- [ ] **Step 2: Write failing tests in `test/core.test.js`**
  - Verify `DDC_CLASSES` has 10 exact entries (`000`..`900`).
  - Verify `validateDdc("005.133")` -> `{ ok: true, normalized: "005.133", main: "000" }`, and rejects `"99"`, `"abc"`, `"005."`, `""`.
  - Verify `initDb(tempPath)` creates tables + default settings (`loan_days: "7"`, `fine_per_day: "5"`), persists writes across close+reopen, and `restoreBuffer` rejects non-SQLite/missing-table buffers while keeping existing DB intact.
- [ ] **Step 3: Run `node --test test/core.test.js` and verify RED**
- [ ] **Step 4: Implement `ddc.js` and `db.js` minimally**
- [ ] **Step 5: Run `node --test test/core.test.js` and verify GREEN**
- [ ] **Step 6: Commit Task 1**

---

### Task 2: Express REST API (`server.js`)

**Files:**
- Create: `server.js`
- Test: `test/api.test.js`

**Interfaces:**
- Consumes: `ddc.js` (`DDC_CLASSES`, `validateDdc`), `db.js` (`initDb`)
- Produces `server.js`:
  - `createApp(dbHandle) -> Express.Application`
  - `startServer({ port, host, dbPath }) -> Promise<{ server, db }>`
  - Endpoints: `/api/ddc`, `/api/dashboard`, `/api/books` (GET/POST/PUT/DELETE), `/api/members` (GET/POST/PUT/DELETE + `/:id/loans`), `/api/loans` (GET + `/borrow` + `/:id/return`), `/api/settings` (GET/PUT), `/api/backup` (GET), `/api/restore` (POST raw octet-stream max 20 MB)

- [ ] **Step 1: Write failing API integration tests in `test/api.test.js`**
  - Books CRUD + duplicate `book_code` 409 + invalid `ddc_code` 400 + filter by `ddc_main`, `status`, `q`.
  - Members CRUD + duplicate `member_code` 409 + member loan history.
  - Borrow/return lifecycle: borrow flips book to `borrowed`, double-borrow returns 409, borrowing `damaged`/`lost` returns 409, `due_date < borrowed_at` returns 400, overdue fine calculation across month/year boundary, fine override `0`, returning with `book_status: "damaged"`.
  - Delete protection: deleting book/member with active or past loan returns 409.
  - Dashboard counts + DDC distribution + Settings update + Backup download + Restore valid/invalid `.db`.
- [ ] **Step 2: Run `node --test test/api.test.js` and verify RED**
- [ ] **Step 3: Implement `server.js`**
- [ ] **Step 4: Run `node --test` (full suite) and verify GREEN**
- [ ] **Step 5: Commit Task 2**

---

### Task 3: Offline Thai Single-Page UI (`public/`)

**Files:**
- Create: `public/index.html`, `public/style.css`, `public/app.js`

**Interfaces:**
- Consumes: all `/api/*` routes from `server.js`

- [ ] **Step 1: Apply Modern Web Guidance patterns** (native `<dialog>` for modals, semantic accessible forms/tables, responsive layout, zero CDN).
- [ ] **Step 2: Implement `public/index.html`, `public/style.css`, `public/app.js`**
  - 4 tabs: ภาพรวม (KPIs, DDC 000–900 summary, overdue list, settings, backup/restore), ยืม-คืน (quick borrow form + active/overdue/returned table + return modal), คลังหนังสือดิวอี้ (10 DDC class pills + search + status filter + add/edit book dialog), สมาชิก (search + add/edit dialog + loan history dialog).
  - Safe DOM construction (`textContent`, never unescaped `innerHTML`).
- [ ] **Step 3: Verify JS syntax (`node --check public/app.js`) and static serving via live HTTP check + full `node --test`**
- [ ] **Step 4: Commit Task 3**

---

### Task 4: Seeder, Launchers, Docker Support & Complete Thai Setup Guide

**Files:**
- Create: `seed.js`, `start.bat`, `start.sh`, `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `README.md`

**Interfaces:**
- Consumes: `db.js`, `server.js`

- [ ] **Step 1: Implement `seed.js`** (idempotent `INSERT OR IGNORE` sample Thai DDC books across `000`–`900` + sample members) and test against a temp DB path.
- [ ] **Step 2: Implement `start.bat`, `start.sh` (chmod +x), `Dockerfile`, `docker-compose.yml`, `.dockerignore`**
  - `docker-compose.yml` maps `127.0.0.1:3000:3000`, sets `HOST=0.0.0.0`, mounts `./data:/app/data`.
- [ ] **Step 3: Write comprehensive Thai `README.md`** covering: Node.js install (Windows/macOS/Linux), copying folder to another PC, 1-click launch (`start.bat` / `start.sh` / `npm start`), Docker launch (`docker compose up -d`), sample data (`npm run seed`), backup/restore, optional LAN `HOST=0.0.0.0` with security warning, and troubleshooting.
- [ ] **Step 4: Verify `bash -n start.sh`, `seed.js` on temp DB, `npm test` (full suite), and Docker check if installed**
- [ ] **Step 5: Commit Task 4**
