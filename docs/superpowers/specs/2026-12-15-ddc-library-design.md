# Design: Portable Dewey Decimal Library System (Node.js + Express + sql.js)

Date: 2026-12-15  
Status: Approved (with optional Docker support added per user request)

## 1. Intent & Why

Build a self-contained, easy-to-use library book borrow-and-return web application organized by the **Dewey Decimal Classification (DDC 000–999)** system. Everything—application code, dependencies, single-file SQLite database, launcher scripts, and Thai installation/usage instructions—lives inside one folder (`/home/arch-acer-aspirelite15/Documents/moji`) so the user can copy the folder to another computer and start using it immediately with minimal friction.

## 2. Approaches Considered

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| 1. Zero-dependency Node.js + JSON files | Built-in `http` server + JSON files in `data/` | Smallest footprint, zero `npm install`, cross-OS by default; weaker querying and less standard structure for larger catalogs | Not chosen |
| **2. Node.js + Express + Portable SQLite (`sql.js`)** | Standard Express REST API + single-file `data/library.db` via pure-JS/WASM `sql.js` | Real SQL database, clean standard Express architecture, cross-OS portable (no native C++ binary compile); includes `node_modules/` and requires initial `npm install` | **Chosen by user** |
| 3. Standalone Packaged Executable | Bundle Node runtime into OS binary (`.exe` / ELF) | Runs without Node installed on target PC; large OS-specific binaries (~50–100 MB) and must re-package after edits | Not chosen |

## 3. Goals, Non-Goals & Anti-Goals

### Goals
- **Portable all-in-one folder:** Copy folder -> run `start.bat` (Windows) or `start.sh` (Linux/macOS) or `npm start` -> open `http://localhost:3000`.
- **Dewey Decimal (DDC) first:** Built-in Thai DDC 000–900 reference using the exact 10 main-class definitions provided by the user (`000`–`900`), decimal DDC input (e.g., `005.133`, auto-mapped to main class by leading digit), full Call Number support (e.g., `005.133 ส42พ`), and browse/filter by DDC class.
- **Fast counter borrow & return:** Record loans with automatic due date, detect overdue books, calculate fines on return, and view loan history.
- **Safe single-file database:** Store all data in `data/library.db` with atomic writes and web-based Backup/Restore.
- **Complete in-folder setup docs:** Clear Thai `README.md` inside the folder explaining Node.js installation (Windows/macOS/Linux), copying the folder to another PC, launching, backing up, and troubleshooting.

### Non-Goals (Explicitly Skipped — Ponytail YAGNI)
- No user login, authentication, or multi-role permissions (single trusted librarian/desk tool bound to `127.0.0.1` localhost by default).
- No separate public OPAC portal or member self-checkout.
- No barcode scanner hardware driver integration (USB barcode scanners that act as keyboards work natively in text inputs).
- No email/LINE notifications, printing templates, or multi-branch sync.
- No frontend build pipeline (no React/Vite/Webpack/Tailwind CLI).

### Anti-Goals (What Would Make This Fail)
- Requiring an external database server (MySQL, PostgreSQL, MongoDB) or native C++ compilation (`better-sqlite3`, `sqlite3`) that breaks when copying the folder across OSes.
- Losing or corrupting `data/library.db` on concurrent writes or sudden process exit.
- Unclear startup/setup steps that leave a non-developer stuck on a new PC.

## 4. Constraints

- **Runtime:** Node.js LTS (v18+ / v20+ / v22+); `node:test` and `node:assert` available in Node 18+.
- **Current host note:** This development machine does not currently have `node` / `npm` installed; installing Node.js on this machine will be needed during implementation to install dependencies (`express`, `sql.js`) and run verification tests.
- **Cross-OS portability:** Must use pure-JS/WASM dependencies only (`express`, `sql.js`) so `node_modules` can travel with the folder without OS-specific native rebuilds.
- **Network binding (Agent's call):** Bind to `127.0.0.1` (localhost-only) by default so unauthenticated write/`/api/restore` endpoints are not exposed on shared Wi-Fi and Windows Firewall does not prompt on first launch. Allow overriding via `HOST` environment variable (e.g., `HOST=0.0.0.0`) with an explicit security warning in `README.md`.
- **Minimal dependencies:** Only `express` and `sql.js` in `dependencies` (zero devDependencies; use Node built-in `node:test` for tests).

## 5. System Design

### 5.1 Folder Structure
```text
moji/
├── server.js          # Express app, REST API routes, static file serving
├── db.js              # sql.js loader, schema init, atomic disk save, backup/restore
├── ddc.js             # Exact 10 Thai DDC main classes (000–900 from user PDF) & validator
├── seed.js            # Optional CLI script (npm run seed) to insert sample DDC books/members
├── test.js            # Automated tests via node:test + node:assert
├── package.json       # Minimal dependencies: express, sql.js
├── start.bat          # Windows 1-click launcher (auto npm install if needed + opens browser)
├── start.sh           # Linux/macOS launcher (auto npm install if needed + opens browser)
├── Dockerfile         # Optional Docker container build (Node LTS + persistent /app/data)
├── docker-compose.yml # Optional 1-command Docker launch (binds 127.0.0.1:3000:3000, mounts ./data)
├── .dockerignore      # Keep container build clean (excludes data/, docs/, .git/)
├── README.md          # Complete Thai installation (Node.js & Docker), migration & usage guide
├── data/
│   └── library.db     # Single-file SQLite DB (auto-created on first run)
└── public/
    ├── index.html     # Single-page Thai UI (4 tabs: ภาพรวม, ยืม-คืน, คลังหนังสือดิวอี้, สมาชิก)
    ├── style.css      # Clean, responsive CSS (no external CDN fonts/CSS required offline)
    └── app.js         # Vanilla JS UI + API client
```

### 5.2 Database Schema (`data/library.db`)

All queries use parameterized bindings (`?`) and `PRAGMA foreign_keys = ON`.

1. **`books`** (1 row = 1 physical copy; multiple copies of the same title share title/ISBN/DDC and have distinct `book_code`)
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `book_code` TEXT UNIQUE NOT NULL — Accession/registration code (e.g., `BK-0001`), trimmed, non-empty
   - `title` TEXT NOT NULL
   - `author` TEXT NOT NULL DEFAULT `''`
   - `isbn` TEXT NOT NULL DEFAULT `''`
   - `ddc_code` TEXT NOT NULL — Validated against `/^\d{3}(\.\d{1,6})?$/` (e.g., `005.133`, `895.913`)
   - `ddc_main` TEXT NOT NULL — Derived main class (`000`, `100`, ..., `900`) for fast grouping/filtering
   - `call_number` TEXT NOT NULL — Full shelf call number (e.g., `005.133 ส42พ`); defaults to `ddc_code` if omitted
   - `publisher` TEXT NOT NULL DEFAULT `''`
   - `publish_year` TEXT NOT NULL DEFAULT `''`
   - `status` TEXT NOT NULL DEFAULT `'available'` CHECK (`status IN ('available', 'borrowed', 'damaged', 'lost')`)
   - `created_at` TEXT NOT NULL (ISO timestamp)

2. **`members`**
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `member_code` TEXT UNIQUE NOT NULL (e.g., `M-001`)
   - `name` TEXT NOT NULL
   - `department` TEXT NOT NULL DEFAULT `''` (ชั้นเรียน / แผนก)
   - `phone` TEXT NOT NULL DEFAULT `''`
   - `created_at` TEXT NOT NULL

3. **`loans`**
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `book_id` INTEGER NOT NULL REFERENCES `books(id)`
   - `member_id` INTEGER NOT NULL REFERENCES `members(id)`
   - `borrowed_at` TEXT NOT NULL (`YYYY-MM-DD`, local date)
   - `due_date` TEXT NOT NULL (`YYYY-MM-DD`)
   - `returned_at` TEXT (NULL while active; `YYYY-MM-DD` when returned)
   - `fine_amount` INTEGER NOT NULL DEFAULT 0 (Baht, locked at return time)
   - `notes` TEXT NOT NULL DEFAULT `''`

4. **`settings`**
   - `key` TEXT PRIMARY KEY
   - `value` TEXT NOT NULL
   - Default seeded keys: `loan_days = '7'`, `fine_per_day = '5'`.

### 5.3 Business Rules & Data Integrity (Builder Calls — Marked Explicitly)

- **Atomic persistence (`db.js`):** Because `sql.js` operates in memory, every write operation runs inside a SQLite transaction, exports bytes via `db.export()`, writes to `data/library.db.tmp`, and atomically renames over `data/library.db`.
- **Borrow rules:**
  - Only books with `status = 'available'` can be borrowed.
  - Member must exist.
  - `due_date` defaults to `borrowed_at + loan_days` (can be overridden in request if valid `YYYY-MM-DD >= borrowed_at`).
  - Borrowing updates `books.status = 'borrowed'` and inserts a `loans` row in one transaction.
- **Return rules:**
  - Only an active loan (`returned_at IS NULL`) can be returned.
  - Overdue days = `max(0, diffDays(return_date, due_date))`.
  - Default `fine_amount = overdue_days * fine_per_day` (staff may override to `0` or another non-negative integer if waiving/adjusting fine at counter).
  - Returning sets `loans.returned_at`, `loans.fine_amount`, and sets `books.status = 'available'` (unless staff marks book `damaged`/`lost` on return) in one transaction.
- **Delete protection:**
  - Cannot delete a book while it has an active loan (`status = 'borrowed'` or `returned_at IS NULL`). If a book has past returned loan history, delete is blocked (recommend setting status to `lost`/`damaged` instead) so loan history stays intact.
  - Cannot delete a member who has any active loan. (Members with only past returned loans: also blocked to preserve audit trail, or return clear Thai message explaining why.)
- **Backup & Restore:**
  - `GET /api/backup` streams `data/library.db` as download `library-backup-YYYY-MM-DD.db`.
  - `POST /api/restore` accepts raw binary `.db` upload (max 20 MB), verifies SQLite header (`SQLite format 3\0`), opens it in a temporary `sql.js` instance to confirm all required tables (`books`, `members`, `loans`, `settings`) exist, backs up current DB to `data/library.db.bak`, then atomically replaces `data/library.db` and reloads in-memory instance.

### 5.4 REST API Endpoints

- `GET /api/ddc` — Exact 10 Thai DDC main classes (`000`–`900`) from user's table:
  - `000`: คอมพิวเตอร์ ความรู้ทั่วไป และบรรณารักษศาสตร์
  - `100`: ปรัชญา และจิตวิทยา (จริยธรรม, การคิด, โหราศาสตร์)
  - `200`: ศาสนา (ศาสนาพุทธ, คริสต์, อิสลาม และประวัติศาสนา)
  - `300`: สังคมศาสตร์, การเมือง, เศรษฐศาสตร์, กฎหมาย, การศึกษา, ประเพณี
  - `400`: ภาษาศาสตร์ (ภาษาไทย, ภาษาอังกฤษ, พจนานุกรม, ไวยากรณ์)
  - `500`: วิทยาศาสตร์ (คณิตศาสตร์, ฟิสิกส์, เคมี, ชีววิทยา, ดาราศาสตร์)
  - `600`: เทคโนโลยี หรือวิทยาศาสตร์ประยุกต์ (แพทยศาสตร์, วิศวกรรม, เกษตร, อาหาร)
  - `700`: ศิลปะ และนันทนาการ (ศิลปะการวาดภาพ, ดนตรี, การกีฬา, การถ่ายภาพ)
  - `800`: วรรณคดี (นวนิยาย, เรื่องสั้น, บทกวีของชาติต่างๆ)
  - `900`: ภูมิศาสตร์ และประวัติศาสตร์ (ประวัติศาสตร์ท้องถิ่น, ชีวประวัติ)
- `GET /api/dashboard` — Counts (total books, available, borrowed, overdue), DDC 000–900 book distribution, top borrowed DDC classes, active overdue list
- `GET /api/books` — Filter by `q` (title/author/book_code/isbn/call_number/ddc_code), `ddc_main` (`000`–`900`), `ddc_prefix`, `status`
- `POST /api/books` / `PUT /api/books/:id` / `DELETE /api/books/:id`
- `GET /api/members` — Filter by `q` (member_code/name/department/phone); includes active loan count
- `POST /api/members` / `PUT /api/members/:id` / `DELETE /api/members/:id`
- `GET /api/members/:id/loans` — Loan history for a member
- `GET /api/loans` — Filter by `status` (`active` | `overdue` | `returned` | `all`), `q`
- `POST /api/loans/borrow` — Borrow a book (`book_code` or `book_id`, `member_code` or `member_id`, optional `due_date`, `notes`)
- `POST /api/loans/:id/return` — Return a loan (optional `fine_amount`, `book_status`, `notes`)
- `GET /api/settings` / `PUT /api/settings` — Read/update `loan_days` and `fine_per_day`
- `GET /api/backup` / `POST /api/restore`

### 5.5 Frontend UX (`public/`)

- Works 100% offline (system Thai fonts stack, no CDN links).
- 4 top navigation tabs:
  1. **ภาพรวม (Dashboard):** 4 KPI cards, DDC 000–900 shelf breakdown, overdue table, Settings (`จำนวนวันให้ยืม`, `ค่าปรับ/วัน`), and Backup/Restore controls.
  2. **ยืม-คืน (Borrow/Return):** Fast top panel to pick/type Member + Book (only available books shown in quick-select, plus direct code lookup) -> "บันทึกการยืม". Below: Active Loans list with red highlight for overdue items, live estimated fine, and 1-click "คืนหนังสือ" (with optional fine edit / damaged status). Filter toggle for Returned history.
  3. **คลังหนังสือดิวอี้ (Books/DDC):** Clickable 10 DDC main-class pills (`000`–`900`, showing the exact Thai names from the user's PDF) with counts, search bar, status filter, "+ เพิ่มหนังสือ" modal with DDC main-class selector + custom decimal DDC code + call number, Edit/Delete buttons.
  4. **สมาชิก (Members):** Search bar, "+ เพิ่มสมาชิก" modal, member table with active loan count, click to view loan history, Edit/Delete.
- All user-provided strings rendered safely via `textContent` / DOM builders (no unescaped `innerHTML` XSS).

### 5.6 Portability & Setup Docs (`README.md`, `start.bat`, `start.sh`)

- `README.md` (Thai) includes:
  1. System requirements (Node.js LTS — link & simple steps for Windows, macOS, Linux).
  2. First-time run & copying the folder to another PC (explaining how `start.bat` / `start.sh` automatically skips `npm install` when `node_modules` is already present, or runs it automatically if missing).
  3. Changing port (`PORT=3000`, default bound to `127.0.0.1` localhost; optional `HOST=0.0.0.0` note with security warning for trusted LANs) and opening in browser.
  4. Optional sample data command (`npm run seed`).
  5. How to back up and move `data/library.db`.
  6. Troubleshooting (port in use, `node` not recognized, permission denied on `start.sh`).

## 6. What's Left to the Builder

- Exact CSS visual styling, spacing, and responsive breakpoints (clean, readable Thai typography, clear status badges).
- Exact wording of Thai error messages and toast notifications.
- Internal helper decomposition inside `server.js` / `db.js` / `public/app.js` (keeping code minimal per Ponytail rules).
- Test cases structure in `test.js` covering all core flows and edge cases.
