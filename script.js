/**
 * DỰ ÁN: WEBSITE QUẢN LÝ TÀI CHÍNH DOANH NGHIỆP (PHIÊN BẢN SQL SERVER)
 */

let transactions = [];
let suspendedTransactions = [];
let statsData = { income: 0, outcome: 0 };
const API_URL = 'http://localhost:3000/api';

// Expose data for export.js (top-level `let` doesn't attach to window)
window.transactions = transactions;
window.suspendedTransactions = suspendedTransactions;

let currentRole = null; // 'employee' | 'cashier' | 'director'
let authToken = null;
let currentUsername = null;
let currentHistorySort = 'date_desc';
let currentHistoryFilter = 'all'; // all | income | outcome
let currentHistoryStatus = 'all'; // all | pending | approved | rejected
let currentHistoryQuery = '';
let historySearchTimer = null;
let historySearchBusy = false;
let currentSuspendedFilter = 'all'; // all | income | outcome
let currentScreen = 'dashboard';
let charts = { area: null, pieIncome: null, pieOutcome: null };
let pendingSelected = new Set();
let repairEndpointAvailable = true;
let spendCapCache = new Map(); // monthKey -> limitNegative
let pendingSpecialApproveId = null;
let lastMonthSnapshot = { monthKey: null, income: 0, outcome: 0, balance: 0 };
let abnormalCache = { monthKey: null, limit: null, ids: new Set() };

const STORAGE_KEYS = {
  token: 'iom_token',
  role: 'iom_role',
  username: 'iom_username',
  lastScreen: 'iom_last_screen',
  repairRan: 'iom_repair_ran'
};

function getMonthKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function getMonthKeyFromTx(t) {
  const d = t?.createdAt ? new Date(t.createdAt) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  return getMonthKey(d);
}

function computeAbnormalIdsForMonth(monthKey, limitNegative) {
  // "Bất thường" chỉ theo hạn mức hiện tại:
  // - Nếu số dư tháng >= 0 => không tính bất thường
  // - Nếu số dư tháng < -limit => đánh dấu từ các giao dịch CHI mới nhất trở về sau
  //   (đánh dần cho đến khi "gỡ" đủ để số dư quay về >= -limit)
  const limit = Math.max(0, Number(limitNegative) || 0);
  if (!monthKey || limit <= 0) return new Set();

  const approved = (transactions || [])
    .filter(t => t.IsActive !== 0 && t.IsActive !== false)
    .filter(t => (t.Status || t.status) === 'approved')
    .filter(t => getMonthKeyFromTx(t) === monthKey)
    .slice()
    .sort((a, b) => {
      const da = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const db = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      if (da !== db) return db - da; // newest first
      return String(b.id).localeCompare(String(a.id));
    });

  // Compute month balance first (from all approved in month)
  let balance = 0;
  for (const t of approved) {
    const amt = Number(t.amount) || 0;
    balance += amt;
  }

  // If not negative, nothing is abnormal
  if (balance >= 0) return new Set();

  // If within allowed negative, nothing is abnormal
  if (balance >= -limit) return new Set();

  // Otherwise, mark newest outcomes until balance is back within threshold
  const abnormal = new Set();
  for (const t of approved) {
    const amt = Number(t.amount) || 0;
    if (amt >= 0) continue; // only outcomes can be the cause
    if (balance >= -limit) break;
    abnormal.add(String(t.id));
    balance += Math.abs(amt); // removing this outcome would increase balance
  }
  return abnormal;
}

function getAbnormalIdsNow() {
  const monthKey = getMonthKey(new Date());
  const limit = getSpendCapLimitSync(monthKey);
  if (abnormalCache.monthKey === monthKey && abnormalCache.limit === limit) return abnormalCache.ids;
  const ids = computeAbnormalIdsForMonth(monthKey, limit);
  abnormalCache = { monthKey, limit, ids };
  return ids;
}

async function fetchSpendCap(monthKey) {
  try {
    const res = await fetch(`${API_URL}/spendcap/${monthKey}`, { headers: buildAuthHeaders() });
    if (!res.ok) return 0;
    const data = await res.json().catch(() => null);
    const v = Number(data?.limitNegative || 0);
    const limit = Number.isFinite(v) && v >= 0 ? v : 0;
    spendCapCache.set(monthKey, limit);
    return limit;
  } catch {
    return 0;
  }
}

function getSpendCapLimitSync(monthKey) {
  return Number(spendCapCache.get(monthKey) || 0);
}

async function openSpendCapModal() {
  const monthKey = getMonthKey(new Date());
  if (!spendCapCache.has(monthKey)) {
    await fetchSpendCap(monthKey);
  }
  const modal = document.getElementById('spendcap-modal');
  const monthEl = document.getElementById('spendcap-modal-month');
  const input = document.getElementById('spendcap-input');
  if (monthEl) monthEl.textContent = `Tháng ${monthKey}`;
  if (input) input.value = String(getSpendCapLimitSync(monthKey));
  updateSpendCapPreview();
  if (input) {
    input.oninput = () => updateSpendCapPreview();
  }
  if (modal) modal.classList.remove('hidden');
}

function closeSpendCapModal() {
  const modal = document.getElementById('spendcap-modal');
  if (modal) modal.classList.add('hidden');
}

function updateSpendCapPreview() {
  const now = new Date();
  const monthKey = getMonthKey(now);
  const input = document.getElementById('spendcap-input');
  const preview = document.getElementById('spendcap-preview');
  const limit = Math.max(0, Number(input?.value || 0));
  if (preview) {
    preview.textContent =
      `Hạn mức âm: -${limit.toLocaleString('vi-VN')} đ\n` +
      `Ngưỡng cảnh báo: khi số dư tháng < -${limit.toLocaleString('vi-VN')} đ`;
  }
}

async function saveSpendCap() {
  const monthKey = getMonthKey(new Date());
  const input = document.getElementById('spendcap-input');
  const limit = Math.max(0, Number(input?.value || 0));
  try {
    showLoading();
    const res = await fetch(`${API_URL}/spendcap/${monthKey}`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ limitNegative: limit })
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => null);
      const errText = errJson ? null : await res.text().catch(() => null);
      const msg =
        res.status === 401 ? 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' :
        res.status === 403 ? 'Không đủ quyền lưu hạn mức (chỉ Giám đốc).' :
        res.status === 404 ? 'Backend hiện tại không có API hạn mức (/api/spendcap). Bạn đang chạy nhầm server hoặc chưa restart đúng. Hãy chạy: cd c:\\Website_TaiChinh ; node server.js' :
        (errJson?.message || errText || `Không thể lưu hạn mức (HTTP ${res.status})`);
      throw new Error(msg);
    }
    spendCapCache.set(monthKey, limit);
    // Recompute abnormal markers under new limit
    abnormalCache = { monthKey: null, limit: null, ids: new Set() };
    closeSpendCapModal();
    updateSpendCapCard({ monthKey, balance: lastMonthSnapshot.balance });
    renderHistory();
    renderPendingApprovals();
    showToast('Đã lưu hạn mức chi tiêu tháng', 'success');
  } catch (e) {
    console.error(e);
    showToast(e.message || 'Lưu hạn mức thất bại', 'error');
  } finally {
    hideLoading();
  }
}


// Cho các file khác (ui.js/export.js) đọc role hiện tại
window.getCurrentRole = () => currentRole;

const OUTCOME_CATEGORIES = [
  'Lương nhân viên',
  'Lương thủ quỹ',
  'Lương giám đốc kinh doanh',
  'Chi phí cố định',
  'Chi phí biến đổi',
  'Chi phí tiếp khách',
  'Công tác phí'
];

const INCOME_CATEGORIES = [
  'Dự án phần mềm',
  'Gia công / dịch vụ IT',
  'Bảo trì hệ thống',
  'Thu nhập khác'
];

const CATEGORY_HINTS = {
  'Dự án phần mềm': 'Gợi ý: Tên khách hàng / hạng mục (website/app/hệ thống) / mốc bàn giao.',
  'Gia công / dịch vụ IT': 'Gợi ý: Tên đối tác / loại dịch vụ / số giờ hoặc phạm vi công việc.',
  'Bảo trì hệ thống': 'Gợi ý: Tên hệ thống / gói bảo trì / thời gian áp dụng / hạng mục sửa lỗi.',
  'Thu nhập khác': 'Gợi ý: Nguồn thu (ký HĐ/bán source/đào tạo/tư vấn) / người trả / ghi chú liên quan.',
  'Chi phí cố định': 'Gợi ý: Thuê nhà / lương / điện nước / ngày thanh toán.',
  'Chi phí biến đổi': 'Gợi ý: Marketing / nhập hàng / tiếp khách / chiến dịch hoặc hóa đơn.',
  'Chi phí cố định (thuê nhà, lương, điện nước) và chi phí biến đổi (marketing, nhập hàng, tiếp khách)':
    'Gợi ý: Thuê nhà/lương/điện nước hoặc marketing/nhập hàng/tiếp khách.'
};

// % thưởng theo công việc (mục Thu)
const BONUS_RULES = {
  'Dự án phần mềm': { employee: 0.15, cashier: 0.0, director: 0.05 },
  'Gia công / dịch vụ IT': { employee: 0.2, cashier: 0.0, director: 0.05 },
  'Bảo trì hệ thống': { employee: 0.2, cashier: 0.05, director: 0.1 },
  'Thu nhập khác': { employee: 0.1, cashier: 0.05, director: 0.15 }
};

const BASE_SALARY = {
  employee: 10000000,
  cashier: 8500000,
  director: 30000000
};

function buildAuthHeaders(extra = {}) {
  const headers = { ...extra };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  return headers;
}

function setToggleValue(toggleEl, value) {
  if (!toggleEl) return;
  toggleEl.dataset.value = value;
}

function fixMojibake(input) {
  const s = String(input ?? '');
  // Heuristic: UTF-8 bytes mis-decoded as Latin1 usually produce 'Ã'/'Ä' sequences.
  // IMPORTANT: Do NOT trigger on legitimate Vietnamese letters like 'Â'/'Ă'/'Đ'.
  if (!/[ÃÄ]/.test(s)) return s;
  try {
    const bytes = Uint8Array.from(s, ch => ch.charCodeAt(0) & 0xff);
    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    if (!decoded) return s;

    // Only accept decode when it actually improves readability:
    // - removes mojibake markers
    // - does not introduce replacement chars
    // - and reduces total "bad" markers
    const badCount = (str) => (str.match(/[ÃÄ\uFFFD]/g) || []).length;
    if (decoded.includes('\uFFFD')) return s;
    if (badCount(decoded) < badCount(s) && !/[ÃÄ]/.test(decoded)) return decoded;
    return s;
  } catch {
    return s;
  }
}

function removeDiacritics(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function normalizeLoose(str) {
  return removeDiacritics(String(str || ''))
    .toLowerCase()
    .replace(/\?/g, '') // legacy lossy replacement
    .replace(/\uFFFD/g, '') // replacement char
    .replace(/[^a-z0-9]+/g, '');
}

function fixCategoryLabel(raw) {
  const s0 = fixMojibake(raw);
  // If already clean (no ? / replacement char), return
  if (!/[?\uFFFD]/.test(String(s0))) return s0;

  const target = normalizeLoose(s0);
  if (!target) return s0;
  const candidates = [...INCOME_CATEGORIES, ...OUTCOME_CATEGORIES];
  for (const c of candidates) {
    if (normalizeLoose(c) === target) return c;
  }
  return s0;
}

function updateCategoryOptions(flowType) {
  const select = document.getElementById('category-select');
  if (!select) return;
  const list = flowType === 'income' ? INCOME_CATEGORIES : OUTCOME_CATEGORIES;
  select.innerHTML = '';
  for (const c of list) {
    const opt = document.createElement('option');
    opt.value = c;
    opt.textContent = c;
    select.appendChild(opt);
  }
  updateDetailHint();
}

function setMainType(type) {
  const input = document.getElementById('main-type');
  if (input) input.value = type;
  setToggleValue(document.querySelector('.type-toggle[data-toggle="main"]'), type);
  updateCategoryOptions(type);
}

function initTypeToggles() {
  setMainType('outcome');
}

function updateDetailHint() {
  const category = document.getElementById('category-select')?.value || '';
  const hint = CATEGORY_HINTS[category] || '';

  const hintEl = document.getElementById('detail-hint');
  if (hintEl) hintEl.textContent = hint;

  const detailEl = document.getElementById('detail');
  if (detailEl) {
    // Không đưa gợi ý vào trong ô nhập để tránh chữ dính vào field.
    detailEl.placeholder = 'Thông tin theo danh mục (tùy chọn)...';
  }
}

function toggleLoginPassword() {
  const input = document.getElementById('login-password');
  if (!input) return;
  const btn = document.querySelector('.pass-toggle');
  const showIco = btn?.querySelector('.pass-ico--show');
  const hideIco = btn?.querySelector('.pass-ico--hide');

  const isHidden = input.type === 'password';
  input.type = isHidden ? 'text' : 'password';
  if (btn) btn.setAttribute('aria-label', isHidden ? 'Ẩn mật khẩu' : 'Hiện mật khẩu');
  if (showIco) showIco.classList.toggle('hidden', isHidden);
  if (hideIco) hideIco.classList.toggle('hidden', !isHidden);
}

async function login(event) {
  event.preventDefault();
  const usernameEl = document.getElementById('login-username');
  const passwordEl = document.getElementById('login-password');
  if (!usernameEl || !passwordEl) return;

  const username = usernameEl.value.trim();
  const password = passwordEl.value.trim();
  if (!username || !password) return;

  try {
    showLoading();
    const res = await fetch(`${API_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => null);
      throw new Error(err?.message || 'Đăng nhập thất bại');
    }
    const data = await res.json();
    authToken = data.token;
    currentRole = data.role;
    currentUsername = data.username || username;

    // Persist session
    try {
      localStorage.setItem(STORAGE_KEYS.token, authToken || '');
      localStorage.setItem(STORAGE_KEYS.role, currentRole || '');
      localStorage.setItem(STORAGE_KEYS.username, currentUsername || '');
    } catch {}

    const overlay = document.getElementById('login-overlay');
    const appRoot = document.getElementById('app-root');
    if (overlay) overlay.classList.add('hidden');
    if (appRoot) appRoot.classList.remove('hidden');

    updateRoleUI();
    await loadData();
    // Go back to last screen after refresh (if any)
    try {
      const last = localStorage.getItem(STORAGE_KEYS.lastScreen);
      if (last) setScreen(last);
    } catch {}
    showToast('Đăng nhập thành công', 'success');
  } catch (err) {
    console.error(err);
    alert(err.message);
    showToast('Đăng nhập thất bại', 'error');
  } finally {
    hideLoading();
  }
}

function logout() {
  currentRole = null;
  authToken = null;
  currentUsername = null;
  pendingSelected = new Set();
  try {
    localStorage.removeItem(STORAGE_KEYS.token);
    localStorage.removeItem(STORAGE_KEYS.role);
    localStorage.removeItem(STORAGE_KEYS.username);
  } catch {}
  const overlay = document.getElementById('login-overlay');
  const appRoot = document.getElementById('app-root');
  if (appRoot) appRoot.classList.add('hidden');
  if (overlay) overlay.classList.remove('hidden');
  const navUser = document.getElementById('nav-username');
  if (navUser) navUser.textContent = '—';
  const roleLabel = document.getElementById('current-role-label');
  if (roleLabel) roleLabel.textContent = 'Chưa đăng nhập';
}

function updateRoleUI() {
  const roleLabel = document.getElementById('current-role-label');
  const navUser = document.getElementById('nav-username');
  const profileUser = document.getElementById('profile-username');
  const profileRole = document.getElementById('profile-role');

  let label = 'Chưa đăng nhập';
  if (currentRole === 'employee') label = 'Nhân viên';
  else if (currentRole === 'cashier') label = 'Thủ quỹ';
  else if (currentRole === 'director') label = 'Giám đốc kinh doanh';

  if (roleLabel) roleLabel.textContent = label;
  if (navUser) navUser.textContent = currentUsername || '—';
  if (profileUser) profileUser.textContent = currentUsername || '—';
  if (profileRole) profileRole.textContent = label;

  const canAdd = currentRole === 'cashier';
  const addBtn = document.querySelector('#input-main .btn');
  if (addBtn) addBtn.disabled = !canAdd;

  // Ẩn/hiện nav theo role
  document.querySelectorAll('.nav-item--director').forEach(el => {
    el.classList.toggle('hidden', currentRole !== 'director');
  });

  if (currentRole === 'employee') {
    // Nhân viên: chỉ Dashboard + Hồ sơ
    document.querySelectorAll('.nav-item').forEach(el => {
      const scr = el.getAttribute('data-screen');
      const keep = scr === 'dashboard';
      if (!keep) el.classList.add('hidden');
    });
    setScreen('dashboard');
  } else {
    // Các role khác: hiện các mục chung, nhưng vẫn giữ các mục "director-only" theo đúng phân quyền
    document.querySelectorAll('.nav-item').forEach(el => {
      if (el.classList.contains('nav-item--director')) return;
      el.classList.remove('hidden');
    });
    document.querySelectorAll('.nav-item--director').forEach(el => {
      el.classList.toggle('hidden', currentRole !== 'director');
    });
  }

  // Giám đốc: không được thêm Thu/Chi -> ẩn màn "Giao dịch"
  const navTransactions = document.querySelector('.nav-item[data-screen="transactions"]');
  if (navTransactions) navTransactions.classList.toggle('hidden', currentRole !== 'cashier');

  // Xuất lịch sử: chỉ Thủ quỹ & Giám đốc
  const exportBtn = document.getElementById('export-btn');
  if (exportBtn) exportBtn.classList.toggle('hidden', !(currentRole === 'cashier' || currentRole === 'director'));

  // Import lịch sử: chỉ Thủ quỹ
  const importBtn = document.getElementById('import-btn');
  if (importBtn) importBtn.classList.toggle('hidden', currentRole !== 'cashier');

  // Spend cap edit: only director (CFO)
  const spendCapEditBtn = document.getElementById('spendcap-edit-btn');
  if (spendCapEditBtn) spendCapEditBtn.classList.toggle('hidden', currentRole !== 'director');

  // Gắn badge lương cho vai trò hiện tại
  ['employee','cashier','director'].forEach(r => {
    const row = document.getElementById(`salary-row-${r}`);
    if (!row) return;
    row.classList.toggle('salary-row--active', r === currentRole);
  });

  // Bôi dòng thưởng hoa hồng theo vai trò hiện tại
  ['employee','cashier','director'].forEach(r => {
    const row = document.getElementById(`salary-bonus-row-${r}`);
    if (!row) return;
    row.classList.toggle('salary-row--active', r === currentRole);
  });
}

function hasEncodingIssues(list) {
  return (list || []).some(t => {
    const cat = String(t.Category ?? t.category ?? '');
    const det = String(t.Detail ?? t.detail ?? '');
    const memo = String(t.text ?? '');
    return /[ÃÄ?]/.test(cat) || /\uFFFD/.test(cat) || /[ÃÄ?]/.test(det) || /\uFFFD/.test(det) || /[ÃÄ]/.test(memo);
  });
}

async function repairEncoding(options = {}) {
  const silent = !!options.silent;
  if (!(currentRole === 'cashier' || currentRole === 'director')) {
    if (!silent) alert('Chỉ Thủ quỹ (hoặc Giám đốc) mới dùng chức năng này.');
    return;
  }
  if (!silent) {
    if (!confirm("Chạy 'Sửa lỗi dấu' sẽ chuẩn hóa lại DANH MỤC bị mất dấu (thành '?'). Các trường ghi chú/chi tiết bị '?' có thể không khôi phục được hoàn toàn. Bạn có chắc muốn chạy?")) {
      return;
    }
  }
  try {
    showLoading();
    const res = await fetch(`${API_URL}/admin/repair-encoding`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ dryRun: false })
    });
    if (res.status === 404) {
      repairEndpointAvailable = false;
      try { localStorage.setItem(STORAGE_KEYS.repairRan, String(Date.now())); } catch {}
      throw new Error('Backend chưa cập nhật route sửa lỗi dấu (404). Hãy restart server (node server.js).');
    }
    if (!res.ok) {
      const err = await res.json().catch(() => null);
      throw new Error(err?.message || 'Sửa lỗi dấu thất bại');
    }
    const data = await res.json().catch(() => null);
    await loadData();
    try { localStorage.setItem(STORAGE_KEYS.repairRan, String(Date.now())); } catch {}
    showToast(`Đã sửa: ${data?.updated || 0} bản ghi (Category)`, 'success');
  } catch (err) {
    console.error(err);
    showToast(err.message || 'Sửa lỗi dấu thất bại', 'error');
  } finally {
    hideLoading();
  }
}

function setScreen(screen) {
  const allowed = new Set(['dashboard', 'transactions', 'history', 'approvals', 'suspended', 'profile']);
  let target = allowed.has(screen) ? screen : 'dashboard';

  // Chỉ Giám đốc mới được vào màn Duyệt
  if (target === 'approvals' && currentRole !== 'director') {
    target = 'dashboard';
  }
  // Giám đốc không được vào màn thêm Thu/Chi
  if (target === 'transactions' && currentRole !== 'cashier') {
    target = 'dashboard';
  }
  currentScreen = target;
  try { localStorage.setItem(STORAGE_KEYS.lastScreen, target); } catch {}

  // Hiệu ứng loading khi chuyển tab để tránh giật
  if (typeof showLoading === 'function') showLoading();

  window.requestAnimationFrame(() => {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    const el = document.getElementById(`screen-${target}`);
    if (el) el.classList.add('active');

    document.querySelectorAll('.nav-item').forEach(btn => {
      const scr = btn.getAttribute('data-screen');
      btn.classList.toggle('active', scr === target);
    });

    // Khi mở màn đình chỉ thì đảm bảo panel hiển thị và load dữ liệu
    if (target === 'suspended') {
      const suspendedPanel = document.getElementById('suspended-panel');
      if (suspendedPanel) suspendedPanel.classList.remove('hidden');
      loadSuspended();
    }
    // Khi mở duyệt thì render lại list pending
    if (target === 'approvals') {
      renderPendingApprovals();
    }
    // Khi mở dashboard: render charts
    if (target === 'dashboard') {
      renderDashboardCharts();
    }

    // Tắt loading sau một nhịp
    window.setTimeout(() => {
      if (typeof hideLoading === 'function') hideLoading();
    }, 150);
  });
}

function tryRestoreSession() {
  try {
    const token = localStorage.getItem(STORAGE_KEYS.token);
    const role = localStorage.getItem(STORAGE_KEYS.role);
    const username = localStorage.getItem(STORAGE_KEYS.username);
    if (!token || !role) return false;
    authToken = token;
    currentRole = role;
    currentUsername = username || null;
  } catch {
    return false;
  }
  const overlay = document.getElementById('login-overlay');
  const appRoot = document.getElementById('app-root');
  if (overlay) overlay.classList.add('hidden');
  if (appRoot) appRoot.classList.remove('hidden');
  updateRoleUI();
  return true;
}

function setHistoryFilter(filter) {
  currentHistoryFilter = (filter === 'income' || filter === 'outcome') ? filter : 'all';
  document.querySelectorAll('.history-section .history-filter-btn').forEach(btn => {
    const f = btn.getAttribute('data-filter');
    btn.classList.toggle('active', f === currentHistoryFilter);
  });
  renderHistory();
}

function setHistoryStatus(status) {
  currentHistoryStatus = (status === 'pending' || status === 'approved' || status === 'rejected') ? status : 'all';
  document.querySelectorAll('.history-filter--status .history-filter-btn').forEach(btn => {
    const s = btn.getAttribute('data-status');
    btn.classList.toggle('active', s === currentHistoryStatus);
  });
  renderHistory();
}

function setHistorySearch(value) {
  currentHistoryQuery = String(value || '').trim();
  const clearBtn = document.getElementById('history-search-clear');
  if (clearBtn) clearBtn.classList.toggle('hidden', !currentHistoryQuery);

  const loadingEl = document.getElementById('history-search-loading');
  historySearchBusy = !!currentHistoryQuery;
  if (loadingEl) loadingEl.classList.toggle('hidden', !historySearchBusy);

  if (historySearchTimer) window.clearTimeout(historySearchTimer);
  historySearchTimer = window.setTimeout(() => {
    renderHistory();
    historySearchBusy = false;
    const loadingEl2 = document.getElementById('history-search-loading');
    if (loadingEl2) loadingEl2.classList.add('hidden');
  }, 250);
}

function clearHistorySearch() {
  currentHistoryQuery = '';
  const input = document.getElementById('history-search');
  if (input) input.value = '';
  const clearBtn = document.getElementById('history-search-clear');
  if (clearBtn) clearBtn.classList.add('hidden');
  if (historySearchTimer) window.clearTimeout(historySearchTimer);
  historySearchTimer = null;
  historySearchBusy = false;
  const loadingEl = document.getElementById('history-search-loading');
  if (loadingEl) loadingEl.classList.add('hidden');
  renderHistory();
}

function setSuspendedFilter(filter) {
  currentSuspendedFilter = (filter === 'income' || filter === 'outcome') ? filter : 'all';
  const panel = document.getElementById('suspended-panel');
  if (panel) {
    panel.querySelectorAll('.history-filter-btn').forEach(btn => {
      const f = btn.getAttribute('data-filter');
      btn.classList.toggle('active', f === currentSuspendedFilter);
    });
  }
  renderSuspended();
}

async function loadSuspended() {
  try {
    showLoading();
    const res = await fetch(`${API_URL}/transactions/suspended`, { headers: buildAuthHeaders() });
    if (!res.ok) throw new Error('Không thể lấy dữ liệu bị đình chỉ');
    const data = await res.json();
    suspendedTransactions = Array.isArray(data) ? data : [];
    window.suspendedTransactions = suspendedTransactions;
    renderSuspended();
  } catch (err) {
    console.error(err);
    showToast('Lỗi khi tải dữ liệu bị đình chỉ', 'error');
  } finally {
    hideLoading();
  }
}

async function restoreTransaction(id) {
  try {
    if (currentRole !== 'director') {
      alert('Chỉ Giám đốc mới được khôi phục dữ liệu bị đình chỉ.');
      return;
    }
    if (!confirm('Bạn có chắc muốn khôi phục giao dịch này?')) return;
    showLoading();
    const res = await fetch(`${API_URL}/transactions/${id}`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ isActive: 1 })
    });
    if (!res.ok) throw new Error('Khôi phục giao dịch thất bại');
    await loadData();
    await loadSuspended();
    showToast('Khôi phục giao dịch thành công', 'success');
  } catch (err) {
    console.error(err);
    showToast('Khôi phục giao dịch thất bại', 'error');
  } finally {
    hideLoading();
  }
}

function renderSuspended() {
  const suspendedListEl = document.getElementById('suspended-list');
  if (!suspendedListEl) return;
  suspendedListEl.innerHTML = '';

  let list = suspendedTransactions || [];
  if (currentSuspendedFilter !== 'all') {
    list = list.filter(t => {
      const amt = Number(t.amount) || 0;
      const flowType = t.FlowType || t.flowType || (amt >= 0 ? 'income' : 'outcome');
      return flowType === currentSuspendedFilter;
    });
  }

  if (!list.length) {
    const li = document.createElement('li');
    li.innerHTML = `<div><strong>Không có dữ liệu bị đình chỉ</strong></div><div><span style="color:#888">—</span></div>`;
    suspendedListEl.appendChild(li);
    return;
  }

  for (const t of list) {
    const amt = Number(t.amount) || 0;
    const li = document.createElement('li');
    li.classList.add(amt < 0 ? 'minus' : 'plus');
    const dateStr = t.createdAt ? new Date(t.createdAt).toLocaleString('vi-VN') : '';
    const memo = fixMojibake(t.text || '');
    const actionHtml = currentRole === 'director'
      ? `<button class="icon-btn icon-btn--restore" onclick="restoreTransaction(${t.id})" aria-label="Khôi phục giao dịch"></button>`
      : '';
    li.innerHTML = `
      <div>
        <strong>${memo}</strong>
        <small>${dateStr ? ' • ' + dateStr : ''}</small>
      </div>
      <div>
        <span class="suspended-amount">${amt.toLocaleString('vi-VN')} đ</span>
        ${actionHtml}
      </div>
    `;
    suspendedListEl.appendChild(li);
  }
}

async function loadData() {
  try {
    showLoading();
    const res = await fetch(`${API_URL}/transactions?sort=${encodeURIComponent(currentHistorySort)}`, {
      headers: buildAuthHeaders()
    });
    if (res.status === 401) {
      showToast('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.', 'error');
      logout();
      return;
    }
    if (!res.ok) throw new Error('Không thể lấy dữ liệu giao dịch chính');
    transactions = await res.json();
    window.transactions = transactions;
    updateUI();
    renderHistory();
    // Refresh charts only when on dashboard to avoid jitter
    if (currentScreen === 'dashboard') {
      renderDashboardCharts();
    }

    // Auto repair encoding (cashier only) when detecting legacy '?' / mojibake.
    if (repairEndpointAvailable && currentRole === 'cashier' && hasEncodingIssues(transactions)) {
      let already = false;
      try {
        const last = Number(localStorage.getItem(STORAGE_KEYS.repairRan) || 0);
        // only once per 6 hours
        already = Number.isFinite(last) && (Date.now() - last) < 6 * 60 * 60 * 1000;
      } catch {}
      if (!already) {
        showToast('Phát hiện dữ liệu bị lỗi dấu. Hệ thống đang tự sửa danh mục...', 'info');
        // fire and await once to refresh data
        await repairEncoding({ silent: true });
      }
    }
  } catch (err) {
    console.error('Lỗi khi tải dữ liệu:', err.message);
    showToast('Lỗi khi tải dữ liệu', 'error');
  } finally {
    hideLoading();
  }
}

function changeHistorySort(value) {
  currentHistorySort = value || 'date_desc';
  loadData();
}

async function addTransaction() {
  if (!currentRole) {
    alert('Vui lòng đăng nhập.');
    return;
  }
  if (currentRole !== 'cashier') {
    alert('Chỉ Thủ quỹ mới được thêm giao dịch.');
    return;
  }

  const textEl = document.getElementById('text');
  const amountEl = document.getElementById('amount');
  const categoryEl = document.getElementById('category-select');
  const detailEl = document.getElementById('detail');
  if (!textEl || !amountEl || !categoryEl || !detailEl) return;

  const memo = textEl.value.trim();
  const val = amountEl.value.trim();
  if (!val) {
    alert('Vui lòng nhập số tiền!');
    return;
  }

  const mainType = document.getElementById('main-type')?.value || 'outcome';
  const category = categoryEl.value || null;
  const detail = detailEl.value.trim();
  const rawAmount = Math.abs(+val);
  const signedAmount = mainType === 'outcome' ? -rawAmount : rawAmount;

  const payload = {
    id: Date.now(),
    // Ghi chú không bắt buộc, nhưng backend yêu cầu text không rỗng
    text: memo || 'Không có ghi chú',
    detail: detail || null,
    amount: signedAmount,
    flowType: mainType,
    category
  };

  try {
    showLoading();
    const res = await fetch(`${API_URL}/transactions`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const err = await res.json().catch(() => null);
      throw new Error(err?.message || 'Thêm giao dịch thất bại');
    }
    const created = await res.json().catch(() => null);
    if (created?.reviewType === 'special') {
      showToast('Giao dịch chi vượt hạn mức → chuyển sang Duyệt đặc biệt', 'info');
    }
    textEl.value = '';
    detailEl.value = '';
    amountEl.value = '';
    await loadData();
    playSuccessSound();
    showToast('Thêm giao dịch thành công', 'success');
  } catch (err) {
    console.error(err);
    showToast(err.message || 'Thêm giao dịch thất bại', 'error');
  } finally {
    hideLoading();
  }
}

async function approveTransaction(id, status) {
  // Special approval requires reason
  const tx = (transactions || []).find(t => String(t.id) === String(id));
  const reviewType = String(tx?.ReviewType || tx?.reviewType || 'normal');
  if (status === 'approved' && reviewType === 'special') {
    pendingSpecialApproveId = id;
    openSpecialApproveModal(tx);
    return;
  }
  try {
    showLoading();
    const res = await fetch(`${API_URL}/transactions/${id}`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ status })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => null);
      throw new Error(err?.message || 'Không thể cập nhật trạng thái');
    }
    await loadData();
    showToast(status === 'approved' ? 'Đã duyệt' : 'Đã từ chối', 'success');

    // After approving a special transaction, ask to edit spend cap
    if (status === 'approved' && reviewType === 'special') {
      if (confirm('Bạn muốn chỉnh sửa hạn mức chi tiêu không?')) {
        openSpendCapModal();
      }
    }
  } catch (err) {
    console.error(err);
    showToast(err.message || 'Lỗi duyệt giao dịch', 'error');
  } finally {
    hideLoading();
  }
}

function openSpecialApproveModal(tx) {
  const modal = document.getElementById('special-approve-modal');
  const reason = document.getElementById('special-approve-reason');
  const meta = document.getElementById('special-approve-meta');
  if (reason) reason.value = '';
  if (meta) {
    const amt = Math.abs(Number(tx?.amount) || 0).toLocaleString('vi-VN');
    const cat = fixCategoryLabel(tx?.Category || tx?.category || '');
    meta.textContent = `Giao dịch: ${cat || '—'} • ${amt} đ`;
  }
  if (modal) modal.classList.remove('hidden');
}

function closeSpecialApproveModal() {
  const modal = document.getElementById('special-approve-modal');
  if (modal) modal.classList.add('hidden');
  pendingSpecialApproveId = null;
}

async function confirmSpecialApprove() {
  const id = pendingSpecialApproveId;
  if (!id) return;
  const reasonEl = document.getElementById('special-approve-reason');
  const reason = String(reasonEl?.value || '').trim();
  if (reason.length < 3) {
    alert('Vui lòng nhập lý do (tối thiểu 3 ký tự).');
    return;
  }
  try {
    showLoading();
    const res = await fetch(`${API_URL}/transactions/${id}`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ status: 'approved', specialReason: reason })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => null);
      throw new Error(err?.message || 'Không thể duyệt đặc biệt');
    }
    closeSpecialApproveModal();
    await loadData();
    showToast('Đã duyệt đặc biệt', 'success');
    if (confirm('Bạn muốn chỉnh sửa hạn mức chi tiêu không?')) {
      openSpendCapModal();
    }
  } catch (e) {
    console.error(e);
    showToast(e.message || 'Duyệt đặc biệt thất bại', 'error');
  } finally {
    hideLoading();
  }
}

function renderHistory() {
  const mainEl = document.getElementById('history-main');
  if (!mainEl) return;
  mainEl.innerHTML = '';

  let active = (transactions || []).filter(t => t.IsActive !== 0 && t.IsActive !== false);

  if (currentHistoryFilter !== 'all') {
    active = active.filter(t => {
      const amt = Number(t.amount) || 0;
      const flowType = t.FlowType || t.flowType || (amt >= 0 ? 'income' : 'outcome');
      return flowType === currentHistoryFilter;
    });
  }

  if (currentHistoryStatus !== 'all') {
    active = active.filter(t => {
      const s = (t.Status || t.status || '').toLowerCase();
      return s === currentHistoryStatus;
    });
  }

  if (currentHistoryQuery) {
    const q = currentHistoryQuery.toLowerCase();
    active = active.filter(t => {
      const amt = Number(t.amount) || 0;
      const memo = fixMojibake(t.text || '').toLowerCase();
      const category = fixCategoryLabel(t.Category || t.category || '').toLowerCase();
      const detail = fixMojibake(t.Detail || t.detail || '').toLowerCase();
      const dateStr = t.createdAt ? new Date(t.createdAt).toLocaleString('vi-VN').toLowerCase() : '';
      const amtStr = `${Math.abs(amt).toLocaleString('vi-VN')} ${Math.abs(amt)}`.toLowerCase();
      return (
        memo.includes(q) ||
        category.includes(q) ||
        detail.includes(q) ||
        dateStr.includes(q) ||
        amtStr.includes(q)
      );
    });
  }

  if (!active.length) {
    mainEl.innerHTML = '<div class="history-list-empty">Không có giao dịch phù hợp.</div>';
    renderPendingApprovals();
    updateDashboard();
    return;
  }

  const abnormalIds = getAbnormalIdsNow();
  for (const t of active) {
    const amt = Number(t.amount) || 0;
    const isIncome = amt >= 0;
    const dateStr = t.createdAt ? new Date(t.createdAt).toLocaleString('vi-VN') : '';
    const status = t.Status || t.status || '';
    const category = fixCategoryLabel(t.Category || t.category || '');
    const detail = fixMojibake(t.Detail || t.detail || '');
    const flowType = t.FlowType || t.flowType || (isIncome ? 'income' : 'outcome');
    const memo = fixMojibake(t.text || '');

    if (currentRole === 'employee') {
      const isSalaryExpense = flowType === 'outcome' && category.startsWith('Lương ');
      const isJobIncome = flowType === 'income' && INCOME_CATEGORIES.includes(category);
      if (!isSalaryExpense && !isJobIncome) continue;
    }

    const div = document.createElement('div');
    const isAbnormal = abnormalIds.has(String(t.id));
    div.className = isAbnormal ? 'history-item abnormal' : 'history-item';
    div.innerHTML = `
      <div class="history-item-main">
        <span>
          <strong>${isIncome ? 'Thu' : 'Chi'}</strong>
          ${category ? ` • ${category}` : ''}
          ${isAbnormal ? `<span class="abnormal-badge">Bất thường</span>` : ''}
          ${status === 'pending' ? `<span class="pending-badge">Chờ duyệt</span>` : ''}
        </span>
        <span class="history-meta">${memo}${detail ? ' • ' + detail : ''}${dateStr ? ' • ' + dateStr : ''}</span>
      </div>
      <div class="history-item-side">
        <span class="history-amount ${isIncome ? 'plus' : 'minus'}">
          ${isIncome ? '+' : '-'}${Math.abs(amt).toLocaleString('vi-VN')} đ
        </span>
        ${currentRole === 'director' ? `<button class="icon-btn icon-btn--trash" onclick="removeSingleItem(${t.id})" aria-label="Đình chỉ giao dịch"></button>` : ''}
      </div>
    `;
    mainEl.appendChild(div);
  }

  renderPendingApprovals();
  updateDashboard();
}

function renderPendingApprovals() {
  const panel = document.getElementById('approval-panel');
  const list = document.getElementById('pending-list');
  if (!panel || !list) return;

  panel.classList.toggle('hidden', currentRole !== 'director');
  if (currentRole !== 'director') return;

  list.innerHTML = '';
  const pending = (transactions || []).filter(t => (t.IsActive !== 0 && t.IsActive !== false) && ((t.Status || t.status) === 'pending'));
  if (!pending.length) {
    list.innerHTML = '<div class="history-list-empty">Không có giao dịch chờ duyệt.</div>';
    pendingSelected = new Set();
    return;
  }

  // Quick approve toolbar
  const toolbar = document.createElement('div');
  toolbar.className = 'approval-toolbar';
  const allSelected = pending.length > 0 && pending.every(t => pendingSelected.has(String(t.id)));
  toolbar.innerHTML = `
    <label class="check-pill approval-pill">
      <input type="checkbox" ${allSelected ? 'checked' : ''} onchange="togglePendingSelectAll(this.checked)" />
      <span>Chọn tất cả</span>
    </label>
    <button class="btn-alt btn-small" type="button" onclick="quickApproveSelected()">Duyệt nhanh</button>
    <button class="btn-alt btn-small" type="button" onclick="quickRejectSelected()">Từ chối nhanh</button>
    <span class="approval-count">Đã chọn: <strong>${pendingSelected.size}</strong>/${pending.length}</span>
  `;
  list.appendChild(toolbar);

  const abnormalIds = getAbnormalIdsNow();
  for (const t of pending) {
    const amt = Number(t.amount) || 0;
    const isIncome = amt >= 0;
    const category = fixCategoryLabel(t.Category || t.category || '');
    const detail = fixMojibake(t.Detail || t.detail || '');
    const memo = fixMojibake(t.text || '');
    const dateStr = t.createdAt ? new Date(t.createdAt).toLocaleString('vi-VN') : '';
    const div = document.createElement('div');
    // Pending: only show abnormal if it would breach current cap if approved now
    const projected = lastMonthSnapshot.balance - Math.abs(Number(t.amount) || 0);
    const limit = getSpendCapLimitSync(getMonthKey(new Date()));
    const wouldBreach = limit > 0 && projected < -limit;
    const isAbnormal = wouldBreach || abnormalIds.has(String(t.id));
    div.className = isAbnormal ? 'history-item abnormal' : 'history-item';
    const checked = pendingSelected.has(String(t.id)) ? 'checked' : '';
    div.innerHTML = `
      <div class="history-item-main">
        <span>
          <label class="check-pill approval-pill approval-pill--row">
            <input type="checkbox" ${checked} onchange="togglePendingSelected(${t.id}, this.checked)" />
            <span><strong>${isIncome ? 'Thu' : 'Chi'}</strong>${category ? ` • ${category}` : ''}${isAbnormal ? `<span class="abnormal-badge">Bất thường</span>` : ''}</span>
          </label>
        </span>
        <span class="history-meta">${memo}${detail ? ' • ' + detail : ''}${dateStr ? ' • ' + dateStr : ''}</span>
      </div>
      <div class="history-item-side">
        <span class="history-amount ${isIncome ? 'plus' : 'minus'}">
          ${isIncome ? '+' : '-'}${Math.abs(amt).toLocaleString('vi-VN')} đ
        </span>
        <button class="approve-btn" onclick="approveTransaction(${t.id}, 'approved')">Duyệt</button>
        <button class="reject-btn" onclick="approveTransaction(${t.id}, 'rejected')">Từ chối</button>
      </div>
    `;
    list.appendChild(div);
  }
}

function togglePendingSelected(id, checked) {
  const key = String(id);
  if (checked) pendingSelected.add(key);
  else pendingSelected.delete(key);
  renderPendingApprovals();
}

function togglePendingSelectAll(checked) {
  const pending = (transactions || []).filter(t => (t.IsActive !== 0 && t.IsActive !== false) && ((t.Status || t.status) === 'pending'));
  pendingSelected = new Set(checked ? pending.map(t => String(t.id)) : []);
  renderPendingApprovals();
}

async function bulkUpdatePending(status) {
  if (currentRole !== 'director') return;
  const ids = Array.from(pendingSelected);
  if (!ids.length) {
    showToast('Chưa chọn giao dịch nào', 'info');
    return;
  }
  if (!confirm(`Bạn có chắc muốn ${status === 'approved' ? 'duyệt' : 'từ chối'} ${ids.length} giao dịch?`)) return;
  const selectedTx = (transactions || []).filter(t => ids.includes(String(t.id)));
  const specialIds = selectedTx
    .filter(t => String(t.ReviewType || t.reviewType || 'normal') === 'special')
    .map(t => String(t.id));

  let specialReason = null;
  if (status === 'approved' && specialIds.length) {
    specialReason = prompt(`Có ${specialIds.length} giao dịch vượt hạn mức.\nNhập LÝ DO duyệt (dùng chung):`, '');
    if (!specialReason || String(specialReason).trim().length < 3) {
      alert('Thiếu lý do duyệt đặc biệt (tối thiểu 3 ký tự).');
      return;
    }
    specialReason = String(specialReason).trim();
  }
  try {
    showLoading();
    // Giới hạn đồng thời để tránh nghẽn
    const concurrency = 5;
    let idx = 0;
    const worker = async () => {
      while (idx < ids.length) {
        const id = ids[idx++];
        const isSpecial = specialIds.includes(String(id));
        const res = await fetch(`${API_URL}/transactions/${id}`, {
          method: 'PUT',
          headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(isSpecial && status === 'approved' ? { status, specialReason } : { status })
        });
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          throw new Error(err?.message || 'Không thể cập nhật trạng thái');
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
    pendingSelected = new Set();
    await loadData();
    showToast(status === 'approved' ? 'Đã duyệt nhanh' : 'Đã từ chối nhanh', 'success');

    if (status === 'approved' && specialIds.length) {
      if (confirm('Bạn muốn chỉnh sửa hạn mức chi tiêu không?')) {
        openSpendCapModal();
      }
    }
  } catch (err) {
    console.error(err);
    showToast(err.message || 'Lỗi duyệt nhanh', 'error');
  } finally {
    hideLoading();
  }
}

function quickApproveSelected() { return bulkUpdatePending('approved'); }
function quickRejectSelected() { return bulkUpdatePending('rejected'); }

function openImportModal() {
  if (currentRole !== 'cashier') {
    alert('Chỉ Thủ quỹ mới được nhập từ file.');
    return;
  }
  const modal = document.getElementById('import-modal');
  const preview = document.getElementById('import-preview');
  const fileInput = document.getElementById('import-file');
  if (preview) preview.textContent = 'Chưa chọn file.';
  if (fileInput) fileInput.value = '';
  if (modal) modal.classList.remove('hidden');
}

function closeImportModal() {
  const modal = document.getElementById('import-modal');
  if (modal) modal.classList.add('hidden');
}

function normalizeKey(s) {
  // Normalize Vietnamese headers to ASCII keys (e.g. "Số tiền" -> "sotien")
  return String(s || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[._-]/g, '');
}

function parseFlowType(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return null;
  if (['thu', 'income', 'in', '+'].includes(s)) return 'income';
  if (['chi', 'outcome', 'out', '-'].includes(s)) return 'outcome';
  return null;
}

function parseAmount(v) {
  if (typeof v === 'number') return v;
  const s = String(v || '').trim();
  if (!s) return NaN;
  // Remove currency symbols and spaces, allow comma as thousand separator
  const cleaned = s.replace(/[^\d.,-]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(/,/g, '.');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : NaN;
}

function sheetRowsToObjects(rows) {
  if (!rows?.length) return [];
  const header = rows[0].map(normalizeKey);
  const data = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r || r.every(cell => String(cell ?? '').trim() === '')) continue;
    const obj = {};
    for (let c = 0; c < header.length; c++) {
      const key = header[c];
      if (!key) continue;
      obj[key] = r[c];
    }
    data.push(obj);
  }
  return data;
}

function mapImportedRowToPayload(row) {
  // header aliases
  const amount =
    parseAmount(row.amount ?? row.sotien ?? row.sotienthu ?? row.sotienchi ?? row.tien ?? row.money ?? row.value);
  if (!Number.isFinite(amount)) return { error: 'Thiếu/không hợp lệ: số tiền' };

  const memoRaw = row.text ?? row.ghichu ?? row.note ?? row.noidung ?? row.mota ?? row.description;
  const detailRaw = row.detail ?? row.chitiet ?? row.thongtin ?? row.info;
  const categoryRaw = row.category ?? row.danhmuc ?? row.nhom ?? row.loai;
  const typeRaw = row.flowtype ?? row.type ?? row.thuchi ?? row.loaigd ?? row.kieugd ?? row.loai;

  let flowType = parseFlowType(typeRaw);
  // If missing type, infer by sign
  if (!flowType) flowType = amount >= 0 ? 'income' : 'outcome';
  const signedAmount = flowType === 'outcome' ? -Math.abs(amount) : Math.abs(amount);

  const payload = {
    id: Date.now() + Math.floor(Math.random() * 100000),
    text: String(memoRaw || '').trim() || 'Không có ghi chú',
    detail: String(detailRaw || '').trim() || null,
    amount: signedAmount,
    flowType,
    category: String(categoryRaw || '').trim() || null
  };
  return { payload };
}

async function readImportFile(file) {
  const name = String(file.name || '').toLowerCase();
  // CSV on Windows is often ANSI/legacy; reading as ArrayBuffer can garble UTF-8.
  // Prefer text() to let browser decode as UTF-8.
  let wb;
  if (name.endsWith('.csv')) {
    const text = await file.text();
    wb = XLSX.read(text, { type: 'string' });
  } else {
    const buf = await file.arrayBuffer();
    wb = XLSX.read(buf, { type: 'array' });
  }
  const first = wb.SheetNames?.[0];
  if (!first) return [];
  const sheet = wb.Sheets[first];
  // header: 1 => array-of-arrays
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' });
  return rows;
}

function getImportSampleAOA() {
  return [
    ['Số tiền', 'Loại', 'Danh mục', 'Ghi chú', 'Chi tiết'],
    [24000000, 'Thu', 'Thu nhập khác', 'Bán source code dự án cũ', 'Khách: A • HĐ: 001'],
    [5000000, 'Thu', 'Gia công / dịch vụ IT', 'Fix bug + tối ưu hiệu năng', '190:00 • 16/03/2026'],
    [-12000000, 'Chi', 'Chi phí cố định', 'Tiền thuê văn phòng', 'Tháng 03/2026'],
    [2000000, 'Thu', 'Dự án phần mềm', 'Nhận cọc dự án website', 'Khách: B • Mốc 1'],
    [-450000, 'Chi', 'Chi phí tiếp khách', 'Cafe gặp mặt khách hàng', 'Quán X • 17/03/2026']
  ];
}

function downloadImportSample(format = 'csv') {
  if (typeof XLSX === 'undefined') {
    alert('Thiếu thư viện đọc Excel. Vui lòng tải lại trang.');
    return;
  }
  const aoa = getImportSampleAOA();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Mau');

  if (String(format).toLowerCase() === 'xlsx') {
    XLSX.writeFile(wb, 'mau_nhap_giao_dich.xlsx');
    return;
  }

  // CSV UTF-8 with BOM to avoid mojibake on Windows/Excel
  const csv = XLSX.utils.sheet_to_csv(ws);
  const bom = '\uFEFF';
  const blob = new Blob([bom + csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'mau_nhap_giao_dich.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function handleImport() {
  if (currentRole !== 'cashier') return;
  const fileInput = document.getElementById('import-file');
  const preview = document.getElementById('import-preview');
  const runBtn = document.getElementById('import-run-btn');
  const file = fileInput?.files?.[0];
  if (!file) {
    alert('Vui lòng chọn file CSV/Excel.');
    return;
  }
  if (typeof XLSX === 'undefined') {
    showToast('Thiếu thư viện đọc Excel. Vui lòng tải lại trang.', 'error');
    return;
  }

  try {
    if (runBtn) runBtn.disabled = true;
    showLoading();
    const rows = await readImportFile(file);
    const objects = sheetRowsToObjects(rows);
    if (!objects.length) {
      alert('File không có dữ liệu hợp lệ.');
      return;
    }

    const mapped = objects.map(mapImportedRowToPayload);
    const valid = mapped.filter(x => x.payload).map(x => x.payload);
    const invalid = mapped.filter(x => x.error);

    if (preview) {
      const sample = valid.slice(0, 5).map(p => `${p.flowType === 'income' ? 'Thu' : 'Chi'} • ${p.category || '—'} • ${p.text} • ${Math.abs(Number(p.amount) || 0).toLocaleString('vi-VN')}đ`).join('\n');
      preview.textContent =
        `File: ${file.name}\n` +
        `Hợp lệ: ${valid.length}\n` +
        `Bỏ qua: ${invalid.length}\n\n` +
        (sample ? `Ví dụ (tối đa 5 dòng):\n${sample}` : '—');
    }

    if (!valid.length) {
      alert('Không có dòng nào hợp lệ để nhập.');
      return;
    }

    if (!confirm(`Nhập ${valid.length} giao dịch từ file? Các giao dịch sẽ ở trạng thái chờ duyệt.`)) return;

    const concurrency = 5;
    let idx = 0;
    const worker = async () => {
      while (idx < valid.length) {
        const payload = valid[idx++];
        const res = await fetch(`${API_URL}/transactions`, {
          method: 'POST',
          headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload)
        });
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          throw new Error(err?.message || 'Nhập giao dịch thất bại');
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, valid.length) }, worker));

    await loadData();
    closeImportModal();
    showToast(`Đã nhập ${valid.length} giao dịch (chờ duyệt)`, 'success');
  } catch (err) {
    console.error(err);
    showToast(err.message || 'Nhập file thất bại', 'error');
  } finally {
    hideLoading();
    if (runBtn) runBtn.disabled = false;
  }
}

// Restore session + screen on refresh
document.addEventListener('DOMContentLoaded', async () => {
  const restored = tryRestoreSession();
  if (!restored) return;
  try {
    await loadData();
    const last = localStorage.getItem(STORAGE_KEYS.lastScreen) || 'dashboard';
    setScreen(last);
    showToast('Đã khôi phục phiên làm việc', 'info');
  } catch (e) {
    console.error(e);
  }
});

async function removeSingleItem(id) {
  try {
    if (currentRole !== 'director') {
      alert('Chỉ Giám đốc mới được đình chỉ giao dịch.');
      return;
    }
    if (!confirm('Bạn có chắc muốn đình chỉ giao dịch này?')) return;
    showLoading();
    const res = await fetch(`${API_URL}/transactions/${id}`, {
      method: 'PUT',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ isActive: 0 })
    });
    if (!res.ok) throw new Error('Đình chỉ giao dịch thất bại');
    await loadData();
    showToast('Đình chỉ giao dịch thành công', 'success');
  } catch (err) {
    console.error(err);
    showToast('Đình chỉ giao dịch thất bại', 'error');
  } finally {
    hideLoading();
  }
}

async function clearHistoryOnly() {
  if (currentRole !== 'director') {
    alert('Chỉ Giám đốc mới được dọn sạch lịch sử giao dịch.');
    return;
  }
  if (!confirm("Bạn có chắc muốn dọn sạch? Tất cả giao dịch sẽ chuyển sang 'Dữ liệu bị đình chỉ'.")) return;
  try {
    showLoading();
    const visible = (transactions || []);
    await Promise.all(
      visible.map(t =>
        fetch(`${API_URL}/transactions/${t.id}`, {
          method: 'PUT',
          headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ isActive: 0 })
        })
      )
    );
    await loadData();
    const suspendedPanel = document.getElementById('suspended-panel');
    if (suspendedPanel && !suspendedPanel.classList.contains('hidden')) {
      await loadSuspended();
    }
    showToast('Đã dọn sạch lịch sử (đình chỉ toàn bộ)', 'success');
  } catch (err) {
    console.error(err);
    showToast('Dọn lịch sử thất bại', 'error');
  } finally {
    hideLoading();
  }
}

function updateUI() {
  const balanceEl = document.getElementById('balance');
  if (!balanceEl) return;
  // Số dư hiện tại: chỉ tính các giao dịch đang active và ĐÃ DUYỆT.
  // Giao dịch do Thủ quỹ tạo (pending) sẽ không ảnh hưởng số dư cho đến khi Giám đốc duyệt.
  const total = (transactions || [])
    .filter(t => t.IsActive !== 0 && t.IsActive !== false)
    .filter(t => (t.Status || t.status) === 'approved')
    .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
  balanceEl.innerText = `${total.toLocaleString('vi-VN')} VNĐ`;
}

function updateChart() {
  const incomeBar = document.getElementById('income-bar');
  const outcomeBar = document.getElementById('outcome-bar');
  if (!incomeBar || !outcomeBar) return;

  const maxVal = Math.max(statsData.income, statsData.outcome, 1);
  incomeBar.style.width = (statsData.income / maxVal * 100) + '%';
  outcomeBar.style.width = (statsData.outcome / maxVal * 100) + '%';

  const incomeValEl = document.getElementById('income-val');
  const outcomeValEl = document.getElementById('outcome-val');
  if (incomeValEl) incomeValEl.innerText = statsData.income.toLocaleString('vi-VN') + ' đ';
  if (outcomeValEl) outcomeValEl.innerText = statsData.outcome.toLocaleString('vi-VN') + ' đ';
}

function updateDashboard() {
  const now = new Date();
  const month = now.getMonth();
  const year = now.getFullYear();
  const monthKey = getMonthKey(now);

  const active = (transactions || []).filter(t => t.IsActive !== 0 && t.IsActive !== false);
  const approvedThisMonth = active.filter(t => {
    const status = t.Status || t.status;
    if (status !== 'approved') return false;
    const d = t.createdAt ? new Date(t.createdAt) : null;
    if (!d) return false;
    return d.getMonth() === month && d.getFullYear() === year;
  });

  let income = 0;
  let outcome = 0;
  for (const t of approvedThisMonth) {
    const amt = Number(t.amount) || 0;
    if (amt >= 0) income += amt;
    else outcome += Math.abs(amt);
  }

  statsData.income = income;
  statsData.outcome = outcome;
  updateChart();
  updateSalary(approvedThisMonth);

  // Spend cap UI (balance vs negative limit)
  const balance = income - outcome; // can be negative
  lastMonthSnapshot = { monthKey, income, outcome, balance };
  let limit = getSpendCapLimitSync(monthKey); // positive number, meaning allowed negative
  if (!spendCapCache.has(monthKey)) {
    // async fetch, then update ONLY spendcap UI (avoid chart re-render jitter)
    fetchSpendCap(monthKey).then(() => {
      updateSpendCapCard(lastMonthSnapshot);
    });
  }
  const deficit = Math.max(0, -balance);
  const pct = limit > 0 ? Math.min(100, (deficit / limit) * 100) : 0;

  updateSpendCapCard({ monthKey, income, outcome, balance });
}

function updateSpendCapCard({ monthKey, balance }) {
  const deficit = Math.max(0, -balance);
  const limit = getSpendCapLimitSync(monthKey);
  const pct = limit > 0 ? Math.min(100, (deficit / limit) * 100) : 0;

  const monthEl = document.getElementById('spendcap-month');
  const usedEl = document.getElementById('spendcap-used');
  const limitEl = document.getElementById('spendcap-limit');
  const balEl = document.getElementById('spendcap-balance');
  const fillEl = document.getElementById('spendcap-bar-fill');
  const pillEl = document.getElementById('spendcap-status-pill');
  if (monthEl) monthEl.textContent = `Tháng ${monthKey}`;
  if (usedEl) usedEl.textContent = `${deficit.toLocaleString('vi-VN')} đ`;
  if (limitEl) limitEl.textContent = `${limit.toLocaleString('vi-VN')} đ`;
  if (balEl) balEl.textContent = `Số dư tháng: ${balance.toLocaleString('vi-VN')} đ`;
  if (fillEl) fillEl.style.width = `${pct}%`;
  if (pillEl) {
    pillEl.classList.remove('ok', 'warn', 'bad');
    if (limit <= 0) {
      pillEl.textContent = 'Chưa đặt hạn mức';
    } else if (deficit === 0) {
      pillEl.textContent = 'An toàn';
      pillEl.classList.add('ok');
    } else if (deficit < limit) {
      pillEl.textContent = 'Cảnh báo';
      pillEl.classList.add('warn');
    } else {
      pillEl.textContent = 'Vượt hạn mức';
      pillEl.classList.add('bad');
    }
  }
}

function getApprovedActiveTransactionsAllTime() {
  return (transactions || [])
    .filter(t => t.IsActive !== 0 && t.IsActive !== false)
    .filter(t => (t.Status || t.status) === 'approved');
}

function groupByDayApproved(approved) {
  const map = new Map(); // key yyyy-mm-dd -> { income, outcome }
  for (const t of approved) {
    const d = t.createdAt ? new Date(t.createdAt) : null;
    if (!d || Number.isNaN(d.getTime())) continue;
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const amt = Number(t.amount) || 0;
    const row = map.get(key) || { income: 0, outcome: 0 };
    if (amt >= 0) row.income += amt;
    else row.outcome += Math.abs(amt);
    map.set(key, row);
  }
  const keys = Array.from(map.keys()).sort();
  return {
    labels: keys,
    income: keys.map(k => map.get(k).income),
    outcome: keys.map(k => map.get(k).outcome)
  };
}

function groupByCategory(approved, flowType) {
  const sums = new Map();
  for (const t of approved) {
    const amt = Number(t.amount) || 0;
    const ft = t.FlowType || t.flowType || (amt >= 0 ? 'income' : 'outcome');
    if (ft !== flowType) continue;
    const cat = (t.Category || t.category || 'Khác').trim() || 'Khác';
    const v = ft === 'income' ? Math.max(amt, 0) : Math.max(Math.abs(amt), 0);
    sums.set(cat, (sums.get(cat) || 0) + v);
  }
  const entries = Array.from(sums.entries()).sort((a, b) => b[1] - a[1]);
  return { labels: entries.map(e => e[0]), values: entries.map(e => e[1]) };
}

function renderDashboardCharts() {
  if (typeof Chart === 'undefined') return;

  const approved = getApprovedActiveTransactionsAllTime();

  // Biểu đồ cột (overall Thu/Chi theo ngày)
  const areaEl = document.getElementById('area-chart');
  if (areaEl) {
    const series = groupByDayApproved(approved);
    const ctx = areaEl.getContext('2d');
    if (charts.area) charts.area.destroy();
    charts.area = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: series.labels,
        datasets: [
          {
            label: 'Thu',
            data: series.income,
            backgroundColor: 'rgba(34,197,94,0.75)'
          },
          {
            label: 'Chi',
            data: series.outcome,
            backgroundColor: 'rgba(239,68,68,0.75)'
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'top', labels: { boxWidth: 10, boxHeight: 10 } },
          tooltip: { mode: 'index', intersect: false }
        },
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: { grid: { display: false }, stacked: false },
          y: { grid: { color: 'rgba(15,23,42,0.08)' }, ticks: { callback: v => `${Number(v).toLocaleString('vi-VN')}đ` } }
        }
      }
    });
  }

  // Pie income
  const pieIncomeEl = document.getElementById('pie-income');
  if (pieIncomeEl) {
    const ctx = pieIncomeEl.getContext('2d');
    const g = groupByCategory(approved, 'income');
    const total = g.values.reduce((a, b) => a + b, 0) || 1;
    if (charts.pieIncome) charts.pieIncome.destroy();
    charts.pieIncome = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: g.labels,
        datasets: [{
          data: g.values,
          backgroundColor: ['#22c55e','#10b981','#60a5fa','#818cf8','#a78bfa','#f59e0b','#f97316'],
          borderWidth: 0
        }]
      },
      options: {
        responsive: true,
        plugins: {
          legend: {
            position: 'right',
            align: 'center',
            labels: {
              usePointStyle: false,
              boxWidth: 18,
              boxHeight: 10,
              padding: 10
            }
          },
          tooltip: {
            callbacks: {
              label: (context) => {
                const value = context.parsed || 0;
                const pct = ((value / total) * 100).toFixed(1);
                return `${context.label}: ${value.toLocaleString('vi-VN')} đ (${pct}%)`;
              }
            }
          }
        },
        cutout: '62%'
      }
    });
  }

  // Pie outcome
  const pieOutcomeEl = document.getElementById('pie-outcome');
  if (pieOutcomeEl) {
    const ctx = pieOutcomeEl.getContext('2d');
    const g = groupByCategory(approved, 'outcome');
    const total = g.values.reduce((a, b) => a + b, 0) || 1;
    if (charts.pieOutcome) charts.pieOutcome.destroy();
    charts.pieOutcome = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: g.labels,
        datasets: [{
          data: g.values,
          backgroundColor: ['#ef4444','#f97316','#f59e0b','#fb7185','#a78bfa','#60a5fa','#94a3b8'],
          borderWidth: 0
        }]
      },
      options: {
        responsive: true,
        plugins: {
          legend: {
            position: 'right',
            align: 'center',
            labels: {
              usePointStyle: false,
              boxWidth: 18,
              boxHeight: 10,
              padding: 10
            }
          },
          tooltip: {
            callbacks: {
              label: (context) => {
                const value = context.parsed || 0;
                const pct = ((value / total) * 100).toFixed(1);
                return `${context.label}: ${value.toLocaleString('vi-VN')} đ (${pct}%)`;
              }
            }
          }
        },
        cutout: '62%'
      }
    });
  }
}

function updateSalary(approvedThisMonth) {
  let bonusEmployee = 0;
  let bonusCashier = 0;
  let bonusDirectorFromJobs = 0;
  let totalIncome = 0;
  let totalOutcome = 0;

  for (const t of approvedThisMonth) {
    const amt = Number(t.amount) || 0;
    const category = t.Category || t.category || '';
    const flowType = t.FlowType || t.flowType || (amt >= 0 ? 'income' : 'outcome');

    if (amt >= 0) totalIncome += amt;
    else totalOutcome += Math.abs(amt);

    if (flowType === 'income' && BONUS_RULES[category]) {
      bonusEmployee += amt * BONUS_RULES[category].employee;
      bonusCashier += amt * BONUS_RULES[category].cashier;
      bonusDirectorFromJobs += amt * BONUS_RULES[category].director;
    }
  }

  const netRevenue = Math.max(totalIncome - totalOutcome, 0);
  const directorNetShare = netRevenue * 0.05;

  const salaryEmployee = BASE_SALARY.employee + bonusEmployee;
  const salaryCashier = BASE_SALARY.cashier + bonusCashier;
  const salaryDirector = BASE_SALARY.director + bonusDirectorFromJobs + directorNetShare;

  // Lương cứng
  const elBaseEmp = document.getElementById('salary-base-employee');
  const elBaseCash = document.getElementById('salary-base-cashier');
  const elBaseDir = document.getElementById('salary-base-director');
  if (elBaseEmp) elBaseEmp.innerText = BASE_SALARY.employee.toLocaleString('vi-VN') + ' đ';
  if (elBaseCash) elBaseCash.innerText = BASE_SALARY.cashier.toLocaleString('vi-VN') + ' đ';
  if (elBaseDir) elBaseDir.innerText = BASE_SALARY.director.toLocaleString('vi-VN') + ' đ';

  // Thưởng hoa hồng (bao gồm cả % doanh thu + 5% lợi nhuận ròng cho Giám đốc)
  const elBonusEmp = document.getElementById('salary-bonus-employee');
  const elBonusCash = document.getElementById('salary-bonus-cashier');
  const elBonusDir = document.getElementById('salary-bonus-director');
  if (elBonusEmp) elBonusEmp.innerText = bonusEmployee.toLocaleString('vi-VN') + ' đ';
  if (elBonusCash) elBonusCash.innerText = bonusCashier.toLocaleString('vi-VN') + ' đ';
  if (elBonusDir) elBonusDir.innerText = (bonusDirectorFromJobs + directorNetShare).toLocaleString('vi-VN') + ' đ';
}

function playSuccessSound() {
  const sound = document.getElementById('success-sound');
  if (sound) {
    try {
      sound.currentTime = 0;
      sound.play().catch(() => {});
    } catch {}
  }
}

window.onload = () => {
  initTypeToggles();
  const categoryEl = document.getElementById('category-select');
  if (categoryEl) categoryEl.addEventListener('change', updateDetailHint);
  updateDetailHint();
  setScreen('dashboard');

  const yearEl = document.getElementById('footer-year');
  if (yearEl) yearEl.textContent = String(new Date().getFullYear());
};

