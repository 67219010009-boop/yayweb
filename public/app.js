'use strict';

const state = {
  user: null,
  ddc: [],
  ddcCounts: [],
  settings: { loan_days: 7, fine_per_day: 5 },
  activeTab: 'dashboard',
  selectedDdc: '',
  loanStatus: 'active',
  books: [],
  members: [],
  loans: [],
  cachedMembers: [],
  cachedAvailableBooks: [],
};

function isAdmin() {
  return state.user?.role === 'admin';
}

const STATUS_LABELS = {
  available: 'ว่าง',
  borrowed: 'ถูกยืม',
  damaged: 'ชำรุด',
  lost: 'สูญหาย',
};

const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'hidden') node.hidden = Boolean(v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function shortDdcLabel(name) {
  return String(name || '').split(/[\s,]+/)[0];
}

let toastTimer;
function showToast(msg, isError = false) {
  const toast = $('toast');
  toast.textContent = msg;
  toast.classList.toggle('is-error', isError);
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 4000);
}

function setDialogError(prefix, msg = '') {
  const box = $(`${prefix}-dialog-error`);
  if (!box) return;
  box.textContent = msg;
  box.hidden = !msg;
}

async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  let body = options.body;
  if (body && !(body instanceof ArrayBuffer) && !(body instanceof Blob) && typeof body === 'object') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(url, { ...options, headers, body, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.user && !url.startsWith('/api/auth/')) {
    state.user = null;
    applyAuthView(null);
    showToast('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่', true);
  }
  if (!res.ok) throw new Error(data.error || `เกิดข้อผิดพลาด (${res.status})`);
  return data;
}

function todayLocalIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function addLocalDays(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function diffLocalDays(laterIso, earlierIso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(laterIso) || !/^\d{4}-\d{2}-\d{2}$/.test(earlierIso)) return 0;
  const [y1, m1, d1] = laterIso.split('-').map(Number);
  const [y2, m2, d2] = earlierIso.split('-').map(Number);
  return Math.round((Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2)) / 86400000);
}

function makeBadge(status, label) {
  return el('span', { className: `badge badge-${status}`, text: label });
}

function makeSvgIcon(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const paths = {
    check: ['M20 6 9 17l-5-5'],
    book: ['M4 19.5A2.5 2.5 0 0 1 6.5 17H20', 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z'],
    inbox: ['M22 12h-6l-2 3h-4l-2-3H2', 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z'],
  }[kind] || ['M12 5v14M5 12h14'];
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

function makeEmptyRow(colspan, { title, sub = '', icon = 'inbox', positive = false, actionLabel = '', onAction = null }) {
  const box = el(
    'div',
    { className: 'empty-state' },
    el('span', { className: `empty-state-icon${positive ? ' is-ok' : ''}` }, makeSvgIcon(icon)),
    el('p', { className: 'empty-state-title', text: title }),
    sub ? el('p', { className: 'empty-state-sub', text: sub }) : null,
    actionLabel && onAction
      ? el('button', { type: 'button', className: 'btn btn-outline btn-sm', text: actionLabel, onClick: onAction })
      : null
  );
  return el('tr', {}, el('td', { colspan: String(colspan), className: 'empty-cell' }, box));
}

function updateBookSpinePreview() {
  const preview = $('book-spine-preview');
  if (!preview) return;
  const ddcVal = $('book-ddc-code').value.trim();
  const main = /^\d/.test(ddcVal) ? `${ddcVal[0]}00` : ($('book-ddc-select').value || '000');
  const ddcInfo = state.ddc.find((c) => c.code === main);
  const callVal = $('book-call-number').value.trim() || ddcVal || main;
  const titleVal = $('book-title').value.trim() || 'ตัวอย่างป้ายสันหนังสือ';
  preview.setAttribute('data-ddc', ddcInfo ? main : '000');
  $('spine-preview-call').textContent = callVal;
  $('spine-preview-title').textContent = titleVal;
  $('spine-preview-class').textContent = ddcInfo ? `${ddcInfo.code} — ${ddcInfo.name}` : 'ระบุเลขหมู่ดิวอี้ 3 หลัก (000–999)';
}

function updatePolicyLabels() {
  const policyText = `ยืม ${state.settings.loan_days} วัน · ปรับ ${state.settings.fine_per_day} บ./วัน`;
  $('rail-policy-note').textContent = policyText;
  $('loans-policy-note').textContent = policyText;
}

function switchTab(tabName) {
  if (!state.user) return;
  if (!isAdmin() && (tabName === 'dashboard' || tabName === 'loans' || tabName === 'members')) {
    tabName = 'books';
  }
  state.activeTab = tabName;
  for (const btn of document.querySelectorAll('.tab')) {
    const active = !btn.hidden && btn.dataset.tab === tabName;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.setAttribute('tabindex', active ? '0' : '-1');
  }
  for (const panel of document.querySelectorAll('.panel')) {
    panel.hidden = panel.id !== `panel-${tabName}`;
  }
  if (tabName === 'dashboard') loadDashboard();
  else if (tabName === 'loans') loadLoansTab();
  else if (tabName === 'books') loadBooks();
  else if (tabName === 'members') loadMembers();
  else if (tabName === 'my-loans') loadMyLoans();
}

function clearSensitiveDomAndState() {
  state.ddcCounts = [];
  state.books = [];
  state.members = [];
  state.loans = [];
  state.cachedMembers = [];
  state.cachedAvailableBooks = [];
  state.selectedDdc = '';
  state.loanStatus = 'active';

  for (const id of [
    'overdue-tbody',
    'loans-tbody',
    'books-tbody',
    'members-tbody',
    'my-loans-tbody',
    'history-tbody',
    'ddc-overview-list',
    'ddc-balance-ribbon',
    'members-datalist',
    'available-books-datalist',
  ]) {
    const node = $(id);
    if (node) node.replaceChildren();
  }
  for (const id of ['borrow-form', 'return-form', 'book-form', 'member-form', 'password-form', 'settings-form']) {
    const form = $(id);
    if (form) form.reset();
  }
  for (const id of ['book-search', 'loan-search', 'member-search', 'global-search']) {
    const input = $(id);
    if (input) input.value = '';
  }
  if ($('book-status-filter')) $('book-status-filter').value = '';
  if ($('return-summary')) $('return-summary').textContent = '';
  if ($('history-dialog-title')) $('history-dialog-title').textContent = 'ประวัติการยืม-คืน';
}

async function applyAuthView(user) {
  state.user = user;
  const authScreen = $('auth-screen');
  const appShell = $('app-shell');

  clearSensitiveDomAndState();

  if (!user) {
    for (const d of document.querySelectorAll('dialog[open]')) d.close();
    appShell.hidden = true;
    authScreen.hidden = false;
    $('login-form').reset();
    $('register-form').reset();
    $('login-form').hidden = false;
    $('register-form').hidden = true;
    $('auth-tab-login').classList.add('is-active');
    $('auth-tab-login').setAttribute('aria-selected', 'true');
    $('auth-tab-register').classList.remove('is-active');
    $('auth-tab-register').setAttribute('aria-selected', 'false');
    $('login-error').hidden = true;
    $('register-error').hidden = true;
    return;
  }

  const admin = user.role === 'admin';
  authScreen.hidden = true;
  appShell.hidden = false;

  const badge = $('user-role-badge');
  badge.textContent = admin ? 'แอดมิน (บรรณารักษ์)' : 'สมาชิกผู้ยืม';
  badge.classList.toggle('is-admin', admin);
  $('user-display-name').textContent = user.name || user.username;
  $('user-username-label').textContent = `@${user.username}${user.department ? ' · ' + user.department : ''}`;
  $('user-code-label').textContent = user.member_code || '';
  $('rail-role-subtitle').textContent = admin ? 'โหมดผู้ดูแลระบบ (เต็มสิทธิ์)' : 'โหมดสมาชิก (สืบค้นและดูการยืม)';
  $('books-panel-sub').textContent = admin
    ? 'ค้นหา กรองตามหมวดหมู่ 000–900 และจัดการทะเบียนหนังสือ'
    : 'สืบค้น กรองตามหมวดดิวอี้ 000–900 และตรวจสอบสถานะหนังสือบนชั้น';

  for (const node of document.querySelectorAll('[data-admin-only]')) {
    node.hidden = !admin;
  }
  for (const node of document.querySelectorAll('[data-member-only]')) {
    node.hidden = admin;
  }
  for (const tabBtn of document.querySelectorAll('.tab[data-role]')) {
    const role = tabBtn.dataset.role;
    tabBtn.hidden = (role === 'admin' && !admin) || (role === 'member' && admin);
  }

  state.selectedDdc = '';
  updateDdcPills();
  $('book-search').value = '';
  $('global-search').value = '';

  if (admin) {
    switchTab('dashboard');
  } else {
    $('my-member-code-tag').textContent = `รหัสสมาชิก ${user.member_code || '-'}`;
    $('my-counter-hint').textContent = `ต้องการยืมหรือคืนหนังสือ กรุณาแจ้งรหัสสมาชิก ${user.member_code || ''} ที่เคาน์เตอร์บรรณารักษ์`;
    switchTab('books');
    await Promise.all([syncMemberDdcCounts(), loadMyLoans()]);
  }
}

async function syncMemberDdcCounts() {
  if (isAdmin()) return;
  try {
    const allBooks = await api('/api/books');
    const counts = new Map();
    for (const b of allBooks) {
      counts.set(b.ddc_main, (counts.get(b.ddc_main) || 0) + 1);
    }
    const ddcCounts = state.ddc.map((c) => ({ code: c.code, name: c.name, count: counts.get(c.code) || 0 }));
    updateDdcFilterCounts(allBooks.length, ddcCounts);
    $('nav-count-books-text').textContent = String(allBooks.length);
    $('nav-count-books').hidden = false;
  } catch (_) {
    // Books tab handles its own error toast
  }
}

async function loadMyLoans() {
  try {
    const data = await api('/api/my/loans');
    $('my-kpi-active').textContent = data.summary.active_loans;
    $('my-kpi-overdue').textContent = data.summary.overdue_loans;
    $('my-kpi-returned').textContent = data.summary.returned_loans;
    $('my-kpi-fine').textContent = `ค่าปรับค้างประมาณการ ${data.summary.estimated_fine} บาท`;
    $('my-kpi-overdue-card').classList.toggle('has-overdue', data.summary.overdue_loans > 0);

    $('rail-my-active').textContent = data.summary.active_loans;
    $('rail-my-overdue').textContent = data.summary.overdue_loans;
    $('rail-my-returned').textContent = data.summary.returned_loans;
    $('rail-my-overdue-row').classList.toggle('is-alert', data.summary.overdue_loans > 0);

    const navBadge = $('nav-count-my-loans');
    $('nav-count-my-loans-text').textContent = String(data.summary.active_loans);
    navBadge.classList.toggle('is-stamp', data.summary.overdue_loans > 0);
    navBadge.hidden = false;

    const tbody = $('my-loans-tbody');
    tbody.replaceChildren();
    if (!data.loans.length) {
      tbody.append(
        makeEmptyRow(4, {
          title: 'ยังไม่มีประวัติการยืมหนังสือ',
          sub: 'เลือกดูหนังสือที่ว่างในแท็บ "คลังหนังสือดิวอี้" แล้วแจ้งรหัสสมาชิกที่เคาน์เตอร์บรรณารักษ์',
          icon: 'book',
          actionLabel: 'ไปดูคลังหนังสือดิวอี้',
          onAction: () => switchTab('books'),
        })
      );
      return;
    }

    for (const loan of data.loans) {
      const statusCell = el('td', { 'data-label': 'สถานะ / ค่าปรับ' });
      if (loan.returned_at) {
        statusCell.append(makeBadge('returned', `คืนแล้ว ${loan.returned_at}`));
        if (loan.fine_amount > 0) statusCell.append(el('span', { className: 'cell-sub mono', text: `ค่าปรับ ${loan.fine_amount} บาท` }));
      } else if (loan.is_overdue) {
        statusCell.append(makeBadge('overdue', `เกินกำหนด ${loan.overdue_days} วัน`));
        statusCell.append(el('span', { className: 'cell-sub mono', text: `ค่าปรับประมาณ ${loan.estimated_fine} บาท` }));
      } else {
        statusCell.append(makeBadge('borrowed', 'กำลังยืม'));
      }

      tbody.append(
        el(
          'tr',
          { className: loan.is_overdue ? 'row-overdue' : '' },
          el(
            'td',
            { 'data-label': 'หนังสือ' },
            el('strong', { text: loan.title }),
            el('span', { className: 'cell-sub mono', text: `${loan.book_code} · ${loan.call_number}` })
          ),
          el('td', { 'data-label': 'วันที่ยืม', className: 'mono', text: loan.borrowed_at }),
          el('td', { 'data-label': 'กำหนดคืน', className: 'mono', text: loan.due_date }),
          statusCell
        )
      );
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

// --- Dashboard & Live Global Counts ---
function updateNavBadges(summary) {
  const overdueBadge = $('nav-count-overdue');
  if (summary.overdue_loans > 0) {
    $('nav-count-overdue-text').textContent = `เกิน ${summary.overdue_loans}`;
    overdueBadge.hidden = false;
  } else {
    overdueBadge.hidden = true;
  }

  $('nav-count-loans-text').textContent = String(summary.active_loans);
  $('nav-count-loans').hidden = false;

  $('nav-count-books-text').textContent = String(summary.total_books);
  $('nav-count-books').hidden = false;

  $('nav-count-members-text').textContent = String(summary.total_members);
  $('nav-count-members').hidden = false;
}

function updateDdcFilterCounts(totalBooks, ddcCounts) {
  const allCountEl = $('ddc-count-all');
  if (allCountEl) allCountEl.textContent = String(totalBooks);

  for (const item of ddcCounts) {
    const pill = document.querySelector(`#ddc-filter-pills [data-ddc="${item.code}"]`);
    if (!pill) continue;
    const countEl = pill.querySelector('.spine-pill-count');
    if (countEl) countEl.textContent = String(item.count);
    pill.setAttribute('aria-label', `${item.code} ${item.name} (${item.count} เล่ม)`);
  }
}

function applyDashboardData(data) {
  state.settings = data.settings;
  state.ddcCounts = data.ddc_counts || [];

  $('dashboard-date').textContent = `ข้อมูล ณ ${data.today}`;
  $('kpi-total-books').textContent = data.summary.total_books;
  $('kpi-available-books').textContent = data.summary.available_books;
  $('kpi-borrowed-books').textContent = data.summary.borrowed_books;
  $('kpi-overdue-loans').textContent = data.summary.overdue_loans;
  $('kpi-card-overdue').classList.toggle('has-overdue', data.summary.overdue_loans > 0);

  const availPct = data.summary.total_books > 0
    ? Math.round((data.summary.available_books / data.summary.total_books) * 100)
    : 0;
  $('kpi-foot-total').textContent = `สมาชิกทั้งหมด ${data.summary.total_members} คน`;
  $('kpi-foot-available').textContent = `พร้อมหมุนเวียน ${availPct}% ของคลัง`;
  $('kpi-foot-borrowed').textContent = data.summary.active_loans > 0 ? `กำลังใช้งาน ${data.summary.active_loans} รายการ` : 'ยังไม่มีรายการค้างยืม';
  $('kpi-foot-overdue').textContent = data.summary.overdue_loans > 0 ? `ต้องติดตามคืน ${data.summary.overdue_loans} รายการ` : 'ทุกรายการอยู่ในกำหนดปกติ';

  const ribbon = $('ddc-balance-ribbon');
  ribbon.replaceChildren();
  const nonEmptyClasses = state.ddcCounts.filter((c) => c.count > 0);
  $('ddc-balance-label').textContent = `ใช้งานแล้ว ${nonEmptyClasses.length} / 10 หมวด`;
  if (data.summary.total_books > 0) {
    for (const item of nonEmptyClasses) {
      const seg = el('span', {
        className: 'balance-seg',
        'data-ddc': item.code,
        title: `${item.code} ${shortDdcLabel(item.name)}: ${item.count} เล่ม`,
      });
      seg.style.flexGrow = String(item.count);
      ribbon.append(seg);
    }
  }

  $('rail-available').textContent = data.summary.available_books;
  $('rail-active-loans').textContent = data.summary.active_loans;
  $('rail-overdue').textContent = data.summary.overdue_loans;
  $('rail-members').textContent = data.summary.total_members;
  $('rail-stat-overdue').classList.toggle('is-alert', data.summary.overdue_loans > 0);

  updatePolicyLabels();
  updateNavBadges(data.summary);
  updateDdcFilterCounts(data.summary.total_books, state.ddcCounts);

  $('setting-loan-days').value = data.settings.loan_days;
  $('setting-fine-per-day').value = data.settings.fine_per_day;

  const list = $('ddc-overview-list');
  list.replaceChildren();
  const maxDdcCount = Math.max(1, ...state.ddcCounts.map((c) => c.count || 0));
  for (const item of state.ddcCounts) {
    const shortName = shortDdcLabel(item.name);
    const fillPct = item.count > 0 ? Math.max(12, Math.round((item.count / maxDdcCount) * 100)) : 0;
    const meterFill = el('span', { className: 'spine-meter-fill' });
    meterFill.style.setProperty('--fill', `${fillPct}%`);
    const btn = el(
      'button',
      {
        type: 'button',
        className: 'spine-card',
        'data-ddc': item.code,
        title: item.name,
        'aria-label': `${item.code} ${item.name} — ${item.count} เล่ม (ว่าง ${item.available_count} เล่ม)`,
        onClick: () => {
          state.selectedDdc = item.code;
          updateDdcPills();
          switchTab('books');
          $('tab-btn-books').focus();
        },
      },
      el(
        'div',
        { className: 'spine-card-top' },
        el('span', { className: 'spine-code', text: item.code }),
        el('span', { className: 'spine-avail', text: `ว่าง ${item.available_count}` })
      ),
      el('span', { className: 'spine-title', text: shortName }),
      el(
        'div',
        { className: 'spine-foot' },
        el('span', { className: 'spine-meta', text: `${item.count} เล่ม` }),
        el('span', { className: 'spine-meter', 'aria-hidden': 'true' }, meterFill)
      )
    );
    list.append(btn);
  }

  const tbody = $('overdue-tbody');
  tbody.replaceChildren();
  if (!data.overdue_list.length) {
    tbody.append(
      makeEmptyRow(5, {
        title: 'ไม่มีหนังสือเกินกำหนดคืน',
        sub: 'รายการยืมทั้งหมดอยู่ในระยะเวลาที่กำหนด',
        icon: 'check',
        positive: true,
      })
    );
    return;
  }
  for (const loan of data.overdue_list) {
    tbody.append(
      el(
        'tr',
        { className: 'row-overdue' },
        el(
          'td',
          { 'data-label': 'หนังสือ' },
          el('strong', { text: loan.title }),
          el('span', { className: 'cell-sub mono', text: `${loan.book_code} · ${loan.call_number}` })
        ),
        el(
          'td',
          { 'data-label': 'ผู้ยืม' },
          loan.member_name,
          el(
            'span',
            { className: 'cell-sub' },
            el('span', { className: 'mono', text: loan.member_code }),
            loan.department ? ` · ${loan.department}` : ''
          )
        ),
        el(
          'td',
          { 'data-label': 'กำหนดคืน' },
          el('span', { className: 'mono', text: loan.due_date }),
          el('span', { className: 'cell-sub' }, makeBadge('overdue', `เกิน ${loan.overdue_days} วัน`))
        ),
        el('td', { 'data-label': 'ค่าปรับประมาณการ', className: 'mono', text: `${loan.estimated_fine} บาท` }),
        el(
          'td',
          { 'data-label': 'จัดการ' },
          el('button', { type: 'button', className: 'btn btn-primary btn-sm', text: 'รับคืน', onClick: () => openReturnDialog(loan) })
        )
      )
    );
  }
}

async function loadDashboard() {
  try {
    const data = await api('/api/dashboard');
    applyDashboardData(data);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function refreshGlobalStats() {
  try {
    const data = await api('/api/dashboard');
    applyDashboardData(data);
  } catch (_) {
    // Silent background sync; primary action already succeeded or reported its own error.
  }
}

// --- Loans ---
async function loadLoansTab() {
  await Promise.all([loadLoans(), refreshBorrowDatalists()]);
  const dueInput = $('borrow-due-date');
  if (!dueInput.value) {
    dueInput.value = addLocalDays(todayLocalIso(), state.settings.loan_days);
  }
}

async function refreshBorrowDatalists() {
  try {
    const [members, availBooks] = await Promise.all([
      api('/api/members'),
      api('/api/books?status=available'),
    ]);
    state.cachedMembers = members;
    state.cachedAvailableBooks = availBooks;

    const mList = $('members-datalist');
    mList.replaceChildren();
    for (const m of members) {
      mList.append(el('option', { value: `${m.member_code} — ${m.name}` }));
    }
    const bList = $('available-books-datalist');
    bList.replaceChildren();
    for (const b of availBooks) {
      bList.append(el('option', { value: `${b.book_code} — ${b.title} (${b.call_number})` }));
    }
  } catch (err) {
    state.cachedMembers = [];
    state.cachedAvailableBooks = [];
    showToast(err.message, true);
  }
}

function resolveCatalogInput(raw, items, codeKey, labelKey, entityName) {
  const input = raw.trim();
  if (!input) return '';
  const lower = input.toLowerCase();

  const byCode = items.find((item) => item[codeKey].toLowerCase() === lower);
  if (byCode) return byCode[codeKey];

  const byDatalist = items.find((item) => {
    const code = item[codeKey].toLowerCase();
    return lower.startsWith(`${code} — `) || lower.startsWith(`${code} | `);
  });
  if (byDatalist) return byDatalist[codeKey];

  const exactMatches = items.filter((item) => item[labelKey].trim().toLowerCase() === lower);
  if (exactMatches.length === 1) return exactMatches[0][codeKey];
  if (exactMatches.length > 1) {
    throw new Error(`พบ${entityName}ชื่อ "${input}" มากกว่า 1 รายการ กรุณาระบุรหัส`);
  }

  if (/\s+[—|]\s+/.test(input)) {
    return input.split(/\s+[—|]\s+/)[0].trim();
  }

  if (!/^[A-Za-z]{0,4}[-_—]?\d+$/.test(input)) {
    const partialMatches = items.filter((item) => item[labelKey].toLowerCase().includes(lower));
    if (partialMatches.length === 1) return partialMatches[0][codeKey];
    if (partialMatches.length > 1) {
      throw new Error(`พบ${entityName}ที่ตรงกับ "${input}" มากกว่า 1 รายการ กรุณาระบุรหัส`);
    }
  }

  return input;
}

async function loadLoans() {
  try {
    const params = new URLSearchParams({ status: state.loanStatus });
    const q = $('loan-search').value.trim();
    if (q) params.set('q', q);
    state.loans = await api(`/api/loans?${params}`);

    const tbody = $('loans-tbody');
    tbody.replaceChildren();
    if (!state.loans.length) {
      tbody.append(el('tr', {}, el('td', { colspan: '6', className: 'empty-cell', text: 'ไม่พบรายการยืม-คืน' })));
      return;
    }
    for (const loan of state.loans) {
      const statusCell = el('td', { 'data-label': 'สถานะ / ค่าปรับ' });
      if (loan.returned_at) {
        statusCell.append(makeBadge('returned', `คืนแล้ว ${loan.returned_at}`));
        if (loan.fine_amount > 0) statusCell.append(el('span', { className: 'cell-sub mono', text: `ค่าปรับ ${loan.fine_amount} บาท` }));
      } else if (loan.is_overdue) {
        statusCell.append(makeBadge('overdue', `เกินกำหนด ${loan.overdue_days} วัน`));
        statusCell.append(el('span', { className: 'cell-sub mono', text: `ค่าปรับประมาณ ${loan.estimated_fine} บาท` }));
      } else {
        statusCell.append(makeBadge('borrowed', 'กำลังยืม'));
      }

      const actionsCell = el('td', { 'data-label': 'จัดการ' });
      if (!loan.returned_at) {
        actionsCell.append(
          el('button', { type: 'button', className: 'btn btn-primary btn-sm', text: 'คืนหนังสือ', onClick: () => openReturnDialog(loan) })
        );
      } else {
        actionsCell.textContent = '-';
      }

      tbody.append(
        el(
          'tr',
          { className: loan.is_overdue ? 'row-overdue' : '' },
          el(
            'td',
            { 'data-label': 'หนังสือ' },
            el('strong', { text: loan.title }),
            el('span', { className: 'cell-sub mono', text: `${loan.book_code} · ${loan.call_number}` })
          ),
          el(
            'td',
            { 'data-label': 'ผู้ยืม' },
            loan.member_name,
            el(
              'span',
              { className: 'cell-sub' },
              el('span', { className: 'mono', text: loan.member_code }),
              loan.department ? ` · ${loan.department}` : ''
            )
          ),
          el('td', { 'data-label': 'วันที่ยืม', className: 'mono', text: loan.borrowed_at }),
          el('td', { 'data-label': 'กำหนดคืน', className: 'mono', text: loan.due_date }),
          statusCell,
          actionsCell
        )
      );
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

function openReturnDialog(loan) {
  const form = $('return-form');
  setDialogError('return', '');
  form.dataset.dueDate = loan.due_date;
  form.dataset.fineEdited = 'false';
  $('return-loan-id').value = loan.id;
  $('return-date').value = todayLocalIso();
  $('return-fine').value = loan.estimated_fine ?? 0;
  $('return-book-status').value = 'available';
  $('return-notes').value = loan.notes || '';
  const overdueMsg = loan.overdue_days > 0 ? ` (เกินกำหนด ${loan.overdue_days} วัน)` : ' (ตรงกำหนด)';
  $('return-summary').textContent = `หนังสือ: ${loan.title} [${loan.book_code}] · ผู้ยืม: ${loan.member_name} (${loan.member_code}) · กำหนดคืน ${loan.due_date}${overdueMsg}`;
  $('return-dialog').showModal();
}

// --- Books (DDC) ---
function buildDdcControls() {
  const pills = $('ddc-filter-pills');
  pills.replaceChildren();
  pills.append(
    el(
      'button',
      {
        type: 'button',
        className: 'spine-pill is-active',
        'aria-pressed': 'true',
        'data-ddc': '',
        onClick: () => {
          state.selectedDdc = '';
          updateDdcPills();
          loadBooks();
        },
      },
      el(
        'span',
        { className: 'spine-pill-top' },
        el('span', { className: 'spine-pill-code', text: '000–900' }),
        el('span', { className: 'spine-pill-count', id: 'ddc-count-all', text: '0' })
      ),
      el('span', { className: 'spine-pill-name', text: 'ทั้งหมด' })
    )
  );

  const select = $('book-ddc-select');
  select.replaceChildren();
  for (const c of state.ddc) {
    const shortName = shortDdcLabel(c.name);
    pills.append(
      el(
        'button',
        {
          type: 'button',
          className: 'spine-pill',
          'aria-pressed': 'false',
          'data-ddc': c.code,
          title: c.name,
          'aria-label': `${c.code} ${c.name}`,
          onClick: () => {
            state.selectedDdc = c.code;
            updateDdcPills();
            loadBooks();
          },
        },
        el(
          'span',
          { className: 'spine-pill-top' },
          el('span', { className: 'spine-pill-code', text: c.code }),
          el('span', { className: 'spine-pill-count', 'data-ddc-count': c.code, text: '0' })
        ),
        el('span', { className: 'spine-pill-name', text: shortName })
      )
    );
    select.append(el('option', { value: c.code, text: `${c.code} — ${c.name}` }));
  }
}

function updateDdcPills() {
  for (const pill of $('ddc-filter-pills').querySelectorAll('.spine-pill')) {
    const active = pill.dataset.ddc === state.selectedDdc;
    pill.classList.toggle('is-active', active);
    pill.setAttribute('aria-pressed', String(active));
  }
}

async function loadBooks() {
  try {
    const params = new URLSearchParams();
    const q = $('book-search').value.trim();
    const status = $('book-status-filter').value;
    if (q) params.set('q', q);
    if (state.selectedDdc) params.set('ddc_main', state.selectedDdc);
    if (status) params.set('status', status);

    state.books = await api(`/api/books?${params}`);
    $('books-result-count').textContent = `แสดง ${state.books.length} รายการ`;

    const admin = isAdmin();
    const tbody = $('books-tbody');
    tbody.replaceChildren();
    if (!state.books.length) {
      const ddcLabel = state.selectedDdc ? `ในหมวด ${state.selectedDdc}` : 'ในเงื่อนไขนี้';
      tbody.append(
        makeEmptyRow(admin ? 6 : 5, {
          title: `ไม่พบหนังสือ${ddcLabel}`,
          sub: admin ? 'ลองเปลี่ยนคำค้นหา หรือเพิ่มทะเบียนหนังสือใหม่เข้าคลัง' : 'ลองเปลี่ยนคำค้นหาหรือเลือกหมวดดิวอี้อื่น',
          icon: 'book',
          actionLabel: admin ? (state.selectedDdc ? `+ เพิ่มหนังสือในหมวด ${state.selectedDdc}` : '+ เพิ่มหนังสือใหม่') : '',
          onAction: admin ? () => openBookDialog() : null,
        })
      );
      return;
    }

    for (const book of state.books) {
      const rowCells = [
        el('td', { 'data-label': 'เลขเรียกหนังสือ' }, el('span', { className: 'code-chip', text: book.call_number })),
        el(
          'td',
          { 'data-label': 'หมวดดิวอี้' },
          el('span', { className: 'ddc-code-badge', 'data-ddc': book.ddc_main, text: book.ddc_code }),
          el('span', { className: 'cell-sub', text: `${book.ddc_main} ${shortDdcLabel(book.ddc_name)}` })
        ),
        el('td', { 'data-label': 'รหัสทะเบียน', className: 'code-chip', text: book.book_code }),
        el(
          'td',
          { 'data-label': 'ชื่อหนังสือ / ผู้แต่ง' },
          el('strong', { text: book.title }),
          el('span', { className: 'cell-sub', text: [book.author, book.publisher, book.publish_year].filter(Boolean).join(' · ') || '-' })
        ),
        el('td', { 'data-label': 'สถานะ' }, makeBadge(book.status, STATUS_LABELS[book.status] || book.status)),
      ];

      if (admin) {
        const actions = el('div', { className: 'action-group' });
        if (book.status === 'available') {
          actions.append(
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-sm',
              text: 'ยืม',
              onClick: async () => {
                switchTab('loans');
                await loadLoansTab();
                $('borrow-book').value = `${book.book_code} — ${book.title} (${book.call_number})`;
                $('borrow-member').focus();
              },
            })
          );
        }
        actions.append(
          el('button', { type: 'button', className: 'btn btn-outline btn-sm', text: 'แก้ไข', onClick: () => openBookDialog(book) }),
          el('button', { type: 'button', className: 'btn btn-danger-outline btn-sm', text: 'ลบ', onClick: () => deleteBook(book) })
        );
        rowCells.push(el('td', { 'data-label': 'จัดการ' }, actions));
      }

      tbody.append(el('tr', {}, ...rowCells));
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

function openBookDialog(book = null) {
  const form = $('book-form');
  form.reset();
  setDialogError('book', '');
  $('book-dialog-title').textContent = book ? 'แก้ไขข้อมูลหนังสือ' : 'เพิ่มหนังสือใหม่';
  $('book-id').value = book ? book.id : '';
  $('book-code').value = book ? book.book_code : '';
  $('book-ddc-select').value = book ? book.ddc_main : (state.selectedDdc || '000');
  $('book-ddc-code').value = book ? book.ddc_code : (state.selectedDdc || '000');
  $('book-call-number').value = book ? book.call_number : '';
  $('book-title').value = book ? book.title : '';
  $('book-author').value = book ? book.author : '';
  $('book-isbn').value = book ? book.isbn : '';
  $('book-publisher').value = book ? book.publisher : '';
  $('book-year').value = book ? book.publish_year : '';

  const statusWrap = $('book-status-wrap');
  if (book && book.status === 'borrowed') {
    statusWrap.hidden = true;
  } else {
    statusWrap.hidden = false;
    $('book-status').value = book ? book.status : 'available';
  }
  updateBookSpinePreview();
  $('book-dialog').showModal();
}

async function deleteBook(book) {
  if (!window.confirm(`ยืนยันลบหนังสือ "${book.title}" (${book.book_code}) ?`)) return;
  try {
    await api(`/api/books/${book.id}`, { method: 'DELETE' });
    showToast('ลบหนังสือเรียบร้อยแล้ว');
    await Promise.all([loadBooks(), refreshGlobalStats()]);
  } catch (err) {
    showToast(err.message, true);
  }
}

// --- Members ---
async function loadMembers() {
  try {
    const q = $('member-search').value.trim();
    const params = q ? `?${new URLSearchParams({ q })}` : '';
    state.members = await api(`/api/members${params}`);

    const tbody = $('members-tbody');
    tbody.replaceChildren();
    if (!state.members.length) {
      tbody.append(el('tr', {}, el('td', { colspan: '6', className: 'empty-cell', text: 'ไม่พบข้อมูลสมาชิก' })));
      return;
    }
    for (const m of state.members) {
      tbody.append(
        el(
          'tr',
          {},
          el('td', { 'data-label': 'รหัสสมาชิก' }, el('span', { className: 'code-chip', text: m.member_code })),
          el(
            'td',
            { 'data-label': 'ชื่อ-สกุล' },
            el('strong', { text: m.name }),
            m.account_username ? el('span', { className: 'cell-sub mono', text: `บัญชี @${m.account_username}` }) : null
          ),
          el('td', { 'data-label': 'ชั้นเรียน / แผนก', text: m.department || '-' }),
          el('td', { 'data-label': 'เบอร์ติดต่อ', className: 'mono', text: m.phone || '-' }),
          el('td', { 'data-label': 'กำลังยืม / รวม', className: 'mono', text: `${m.active_loans} / ${m.total_loans} รายการ` }),
          el(
            'td',
            { 'data-label': 'จัดการ' },
            el(
              'div',
              { className: 'action-group' },
              el('button', { type: 'button', className: 'btn btn-outline btn-sm', text: 'ประวัติ', onClick: () => openMemberHistory(m) }),
              el('button', { type: 'button', className: 'btn btn-outline btn-sm', text: 'แก้ไข', onClick: () => openMemberDialog(m) }),
              el('button', { type: 'button', className: 'btn btn-danger-outline btn-sm', text: 'ลบ', onClick: () => deleteMember(m) })
            )
          )
        )
      );
    }
  } catch (err) {
    showToast(err.message, true);
  }
}

function openMemberDialog(member = null) {
  $('member-form').reset();
  setDialogError('member', '');
  $('member-dialog-title').textContent = member ? 'แก้ไขข้อมูลสมาชิก' : 'เพิ่มสมาชิกใหม่';
  $('member-id').value = member ? member.id : '';
  $('member-code').value = member ? member.member_code : '';
  $('member-name').value = member ? member.name : '';
  $('member-department').value = member ? member.department : '';
  $('member-phone').value = member ? member.phone : '';
  $('member-dialog').showModal();
}

async function deleteMember(member) {
  if (!window.confirm(`ยืนยันลบสมาชิก "${member.name}" (${member.member_code}) ?`)) return;
  try {
    await api(`/api/members/${member.id}`, { method: 'DELETE' });
    showToast('ลบสมาชิกเรียบร้อยแล้ว');
    await Promise.all([loadMembers(), refreshGlobalStats()]);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function openMemberHistory(member) {
  try {
    const loans = await api(`/api/members/${member.id}/loans`);
    $('history-dialog-title').textContent = `ประวัติการยืม-คืน: ${member.name} (${member.member_code})`;
    const tbody = $('history-tbody');
    tbody.replaceChildren();
    if (!loans.length) {
      tbody.append(el('tr', {}, el('td', { colspan: '5', className: 'empty-cell', text: 'ยังไม่มีประวัติการยืมหนังสือ' })));
    } else {
      for (const l of loans) {
        tbody.append(
          el(
            'tr',
            {},
            el(
              'td',
              { 'data-label': 'หนังสือ' },
              el('strong', { text: l.title }),
              el('span', { className: 'cell-sub mono', text: `${l.book_code} · ${l.call_number}` })
            ),
            el('td', { 'data-label': 'วันที่ยืม', className: 'mono', text: l.borrowed_at }),
            el('td', { 'data-label': 'กำหนดคืน', className: 'mono', text: l.due_date }),
            el('td', { 'data-label': 'วันที่คืน', className: l.returned_at ? 'mono' : '', text: l.returned_at || 'ยังไม่คืน' }),
            el('td', { 'data-label': 'ค่าปรับ', className: 'mono', text: `${l.returned_at ? l.fine_amount : l.estimated_fine} บาท` })
          )
        );
      }
    }
    $('history-dialog').showModal();
  } catch (err) {
    showToast(err.message, true);
  }
}

// --- Event Wiring ---
function setupEvents() {
  const tabs = Array.from(document.querySelectorAll('.tab'));
  for (const btn of tabs) {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  }

  document.querySelector('.rail-nav [role="tablist"]').addEventListener('keydown', (e) => {
    const visibleTabs = tabs.filter((t) => !t.hidden);
    const idx = visibleTabs.indexOf(document.activeElement);
    if (idx === -1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIdx = (idx + 1) % visibleTabs.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') nextIdx = (idx - 1 + visibleTabs.length) % visibleTabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = visibleTabs.length - 1;
    if (nextIdx === -1) return;
    e.preventDefault();
    visibleTabs[nextIdx].focus();
    switchTab(visibleTabs[nextIdx].dataset.tab);
  });

  // Auth screen tabs, show/hide password toggles, login, register, logout, change password
  for (const btn of document.querySelectorAll('.auth-tab')) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.authMode;
      for (const b of document.querySelectorAll('.auth-tab')) {
        const active = b === btn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', String(active));
      }
      $('login-form').hidden = mode !== 'login';
      $('register-form').hidden = mode !== 'register';
      $('login-error').hidden = true;
      $('register-error').hidden = true;
    });
  }

  for (const btn of document.querySelectorAll('[data-toggle-password]')) {
    btn.addEventListener('click', () => {
      const input = $(btn.dataset.togglePassword);
      if (!input) return;
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      btn.setAttribute('aria-pressed', String(!showing));
      btn.setAttribute('aria-label', showing ? 'แสดงรหัสผ่าน' : 'ซ่อนรหัสผ่าน');
      btn.textContent = showing ? 'แสดง' : 'ซ่อน';
    });
  }

  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = e.target.querySelector('button[type="submit"]');
    const errBox = $('login-error');
    submitBtn.disabled = true;
    errBox.hidden = true;
    try {
      const res = await api('/api/auth/login', {
        method: 'POST',
        body: {
          username: $('login-username').value.trim(),
          password: $('login-password').value,
        },
      });
      showToast(`ยินดีต้อนรับ ${res.user.name}`);
      await applyAuthView(res.user);
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  $('register-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = e.target.querySelector('button[type="submit"]');
    const errBox = $('register-error');
    submitBtn.disabled = true;
    errBox.hidden = true;
    try {
      const res = await api('/api/auth/register', {
        method: 'POST',
        body: {
          name: $('reg-name').value.trim(),
          department: $('reg-department').value.trim(),
          phone: $('reg-phone').value.trim(),
          username: $('reg-username').value.trim(),
          password: $('reg-password').value,
        },
      });
      showToast(`สมัครสมาชิกเรียบร้อย รหัสสมาชิกของคุณคือ ${res.user.member_code}`);
      await applyAuthView(res.user);
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  $('btn-logout').addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch (_) {
      // Clear client state regardless
    }
    showToast('ออกจากระบบเรียบร้อยแล้ว');
    await applyAuthView(null);
  });

  $('btn-change-password').addEventListener('click', () => {
    $('password-form').reset();
    setDialogError('password', '');
    $('password-dialog').showModal();
  });

  $('password-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = e.target.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    setDialogError('password', '');
    try {
      await api('/api/auth/change-password', {
        method: 'POST',
        body: {
          current_password: $('pw-current').value,
          new_password: $('pw-new').value,
        },
      });
      $('password-dialog').close();
      showToast('เปลี่ยนรหัสผ่านเรียบร้อยแล้ว');
    } catch (err) {
      setDialogError('password', err.message);
    } finally {
      submitBtn.disabled = false;
    }
  });

  for (const btn of document.querySelectorAll('[data-close-dialog]')) {
    btn.addEventListener('click', () => $(btn.dataset.closeDialog).close());
  }

  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('close', () => {
      dialog.returnValue = '';
    });
  }

  // Light-dismiss fallback for browsers without <dialog closedby="any">
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
      dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
    }
  }

  // Settings
  $('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = e.target.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    try {
      state.settings = await api('/api/settings', {
        method: 'PUT',
        body: {
          loan_days: Number($('setting-loan-days').value),
          fine_per_day: Number($('setting-fine-per-day').value),
        },
      });
      $('borrow-due-date').value = addLocalDays(todayLocalIso(), state.settings.loan_days);
      updatePolicyLabels();
      showToast('บันทึกการตั้งค่าเรียบร้อยแล้ว');
      loadDashboard();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Restore DB
  $('btn-restore-file').addEventListener('click', () => $('restore-file').click());
  $('restore-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!window.confirm(`ยืนยันกู้คืนฐานข้อมูลจากไฟล์ "${file.name}" ? (ข้อมูลปัจจุบันจะถูกสำรองไว้ที่ data/library.db.bak)`)) return;
    try {
      const buf = await file.arrayBuffer();
      const res = await api('/api/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf,
      });
      showToast(res.message || 'กู้คืนฐานข้อมูลสำเร็จ');
      if (res.require_relogin) {
        await applyAuthView(null);
      } else {
        await loadDashboard();
        $('borrow-due-date').value = addLocalDays(todayLocalIso(), state.settings.loan_days);
      }
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Borrow form
  $('borrow-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = e.target.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    try {
      const memberCode = resolveCatalogInput(
        $('borrow-member').value,
        state.cachedMembers,
        'member_code',
        'name',
        'สมาชิก'
      );
      const bookCode = resolveCatalogInput(
        $('borrow-book').value,
        state.cachedAvailableBooks,
        'book_code',
        'title',
        'หนังสือ'
      );
      await api('/api/loans/borrow', {
        method: 'POST',
        body: {
          member_code: memberCode,
          book_code: bookCode,
          due_date: $('borrow-due-date').value,
          notes: $('borrow-notes').value.trim(),
        },
      });
      $('borrow-book').value = '';
      $('borrow-notes').value = '';
      $('borrow-due-date').value = addLocalDays(todayLocalIso(), state.settings.loan_days);
      showToast('บันทึกการยืมหนังสือเรียบร้อยแล้ว');
      await Promise.all([loadLoansTab(), refreshGlobalStats()]);
      $('borrow-book').focus();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Loan filters
  for (const pill of document.querySelectorAll('[data-loan-status]')) {
    pill.addEventListener('click', () => {
      state.loanStatus = pill.dataset.loanStatus;
      for (const p of document.querySelectorAll('[data-loan-status]')) {
        const active = p === pill;
        p.classList.toggle('is-active', active);
        p.setAttribute('aria-pressed', String(active));
      }
      loadLoans();
    });
  }
  $('loan-search-form').addEventListener('submit', (e) => { e.preventDefault(); loadLoans(); });
  $('loan-search').addEventListener('input', loadLoans);

  // Return form
  $('return-fine').addEventListener('input', () => {
    $('return-form').dataset.fineEdited = 'true';
  });
  $('return-date').addEventListener('change', () => {
    const form = $('return-form');
    if (form.dataset.fineEdited === 'true' || !form.dataset.dueDate) return;
    const overdueDays = Math.max(0, diffLocalDays($('return-date').value, form.dataset.dueDate));
    $('return-fine').value = overdueDays * state.settings.fine_per_day;
  });

  $('return-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = e.target.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    setDialogError('return', '');
    try {
      const loanId = $('return-loan-id').value;
      await api(`/api/loans/${loanId}/return`, {
        method: 'POST',
        body: {
          returned_at: $('return-date').value,
          fine_amount: Number($('return-fine').value),
          book_status: $('return-book-status').value,
          notes: $('return-notes').value.trim(),
        },
      });
      $('return-dialog').close();
      showToast('รับคืนหนังสือเรียบร้อยแล้ว');
      if (state.activeTab === 'dashboard') await loadDashboard();
      else await Promise.all([loadLoansTab(), refreshGlobalStats()]);
    } catch (err) {
      setDialogError('return', err.message);
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Global Command Bar & '/' shortcut
  $('global-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('global-search').value.trim();
    state.selectedDdc = '';
    updateDdcPills();
    $('book-search').value = q;
    switchTab('books');
  });

  $('btn-quick-borrow').addEventListener('click', async () => {
    switchTab('loans');
    await loadLoansTab();
    $('borrow-member').focus();
  });

  $('btn-quick-add-book').addEventListener('click', () => openBookDialog());

  document.addEventListener('keydown', (e) => {
    if (!state.user || e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    $('global-search').focus();
  });

  // Books events
  $('btn-add-book').addEventListener('click', () => openBookDialog());
  $('book-search-form').addEventListener('submit', (e) => { e.preventDefault(); loadBooks(); });
  $('book-search').addEventListener('input', loadBooks);
  $('book-status-filter').addEventListener('change', loadBooks);

  $('book-ddc-select').addEventListener('change', (e) => {
    $('book-ddc-code').value = e.target.value;
    updateBookSpinePreview();
  });
  $('book-ddc-code').addEventListener('input', (e) => {
    const val = e.target.value.trim();
    if (/^\d/.test(val)) {
      const main = `${val[0]}00`;
      if (state.ddc.some((c) => c.code === main)) $('book-ddc-select').value = main;
    }
    updateBookSpinePreview();
  });
  $('book-call-number').addEventListener('input', updateBookSpinePreview);
  $('book-title').addEventListener('input', updateBookSpinePreview);

  $('book-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = e.target.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    setDialogError('book', '');
    try {
      const id = $('book-id').value;
      const payload = {
        book_code: $('book-code').value.trim(),
        ddc_code: $('book-ddc-code').value.trim(),
        call_number: $('book-call-number').value.trim(),
        title: $('book-title').value.trim(),
        author: $('book-author').value.trim(),
        isbn: $('book-isbn').value.trim(),
        publisher: $('book-publisher').value.trim(),
        publish_year: $('book-year').value.trim(),
      };
      if (!$('book-status-wrap').hidden) {
        payload.status = $('book-status').value;
      }
      if (id) {
        await api(`/api/books/${id}`, { method: 'PUT', body: payload });
      } else {
        await api('/api/books', { method: 'POST', body: payload });
      }
      $('book-dialog').close();
      showToast(id ? 'อัปเดตข้อมูลหนังสือเรียบร้อยแล้ว' : 'เพิ่มหนังสือเรียบร้อยแล้ว');
      await Promise.all([loadBooks(), refreshGlobalStats()]);
    } catch (err) {
      setDialogError('book', err.message);
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Members events
  $('btn-add-member').addEventListener('click', () => openMemberDialog());
  $('member-search-form').addEventListener('submit', (e) => { e.preventDefault(); loadMembers(); });
  $('member-search').addEventListener('input', loadMembers);

  $('member-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = e.target.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    setDialogError('member', '');
    try {
      const id = $('member-id').value;
      const payload = {
        member_code: $('member-code').value.trim(),
        name: $('member-name').value.trim(),
        department: $('member-department').value.trim(),
        phone: $('member-phone').value.trim(),
      };
      if (id) {
        await api(`/api/members/${id}`, { method: 'PUT', body: payload });
      } else {
        await api('/api/members', { method: 'POST', body: payload });
      }
      $('member-dialog').close();
      showToast(id ? 'อัปเดตข้อมูลสมาชิกเรียบร้อยแล้ว' : 'เพิ่มสมาชิกเรียบร้อยแล้ว');
      await Promise.all([loadMembers(), refreshGlobalStats()]);
    } catch (err) {
      setDialogError('member', err.message);
    } finally {
      submitBtn.disabled = false;
    }
  });
}

function setupThemeToggle() {
  const buttons = document.querySelectorAll('[data-theme-toggle]');
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (!buttons.length || !meta) return;

  const darkMql = window.matchMedia('(prefers-color-scheme: dark)');

  function getStored() {
    try {
      const val = localStorage.getItem('color-scheme');
      return val === 'light' || val === 'dark' ? val : null;
    } catch (_) {
      return null;
    }
  }

  function applyMeta(val) {
    meta.content = val === 'light' || val === 'dark' ? val : 'light dark';
  }

  for (const btn of buttons) {
    btn.addEventListener('click', () => {
      const systemScheme = darkMql.matches ? 'dark' : 'light';
      const current = meta.content === 'dark' || meta.content === 'light' ? meta.content : systemScheme;
      const target = current === 'dark' ? 'light' : 'dark';

      if (target === systemScheme) {
        try { localStorage.removeItem('color-scheme'); } catch (_) {}
        applyMeta(null);
      } else {
        try { localStorage.setItem('color-scheme', target); } catch (_) {}
        applyMeta(target);
      }
    });
  }

  window.addEventListener('storage', (e) => {
    if (e.key === 'color-scheme') {
      applyMeta(getStored());
    }
  });
}

async function init() {
  setupThemeToggle();
  try {
    const [ddc, me] = await Promise.all([api('/api/ddc'), api('/api/auth/me')]);
    state.ddc = ddc;
    buildDdcControls();
    setupEvents();
    await applyAuthView(me.user);
  } catch (err) {
    showToast(`ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้: ${err.message}`, true);
  }
}

init();
