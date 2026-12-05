// Панель ребёнка: мандат, подтверждение, покупки, журнал. Все запросы идут через сервер сайта с cookie.
const $ = (id) => document.getElementById(id);
const gel = (tetri) => (tetri / 100).toFixed(2);

const STATUS = {
  needs_confirmation: 'ელოდება დადასტურებას', paying: 'მუშავდება', paid: 'გადახდილია', rejected: 'უარყოფილია',
  failed: 'ბანკმა უარყო', refunding: 'თანხა ბრუნდება', refunded: 'თანხა დაბრუნდა',
};
const REASON = {
  over_limit: 'ლიმიტზე მეტია', category_not_allowed: 'კატეგორია არ არის ნებადართული',
  suspicious_description: 'საეჭვო ტექსტი აღწერაში', mandate_expired: 'მანდატის ვადა ამოიწურა', no_mandate: 'მანდატი არ არის',
  out_of_stock: 'მარაგში აღარ არის', product_changed: 'ფასი შეიცვალა', owner_rejected: 'თქვენ უარი თქვით',
  delivery_too_late: 'ვადაში ვერ მოიტანენ', declined: 'ბანკმა უარყო',
};
const EVENT = {
  mandate_changed: 'მანდატი შეიცვალა', payment_blocked: 'გადახდა დაიბლოკა', paying: 'გადახდა გაიგზავნა',
  paid: 'გადახდილია', needs_confirmation: 'ელოდება დადასტურებას', rejected: 'უარყოფილია', failed: 'ბანკმა უარყო',
  refunding: 'თანხა ბრუნდება', refunded: 'თანხა დაბრუნდა', payment_unknown: 'ბანკის პასუხი უცნობია',
  refund_error: 'დაბრუნების შეცდომა', refund_failed: 'დაბრუნება ვერ მოხერხდა',
};
const ALERT = new Set(['payment_blocked', 'rejected', 'failed', 'refund_failed', 'refund_error', 'needs_confirmation']);

const el = (tag, text, className) => {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (className) e.className = className;
  return e;
};

async function api(path, method = 'GET', body) {
  const res = await fetch(`/api${path}`, {
    method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { showLogin(); throw new Error('login'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.code ?? String(res.status));
  return data;
}

function showLogin() { $('panel').hidden = true; $('login').hidden = false; }
function showPanel() { $('login').hidden = true; $('panel').hidden = false; }

const products = new Map(); // purchaseId -> название, для строк журнала
let lastEvent = 0;
let formTouched = false;

function renderMandate(m) {
  if (!m) return;
  $('spent').textContent = gel(m.spent);
  $('budget-of').textContent = gel(m.budget);
  $('meter-fill').style.width = `${Math.min(100, (m.spent / m.budget) * 100)}%`;
  if (formTouched) return;
  const f = $('mandate-form');
  f.budget.value = gel(m.budget);
  f.perPurchaseLimit.value = gel(m.perPurchaseLimit);
  f.validUntil.value = m.validUntil;
  for (const c of f.querySelectorAll('[name=categories]')) c.checked = m.categories.includes(c.value);
}

function renderPurchases(list) {
  const pending = list.filter((p) => p.status === 'needs_confirmation');
  $('pending-empty').hidden = pending.length > 0;
  const key = pending.map((p) => p.purchaseId).join();
  // Перерисовываем, только если список изменился: иначе кнопка пересоздаётся под пальцем.
  if (key !== renderPurchases.key) {
    renderPurchases.key = key;
    $('pending').replaceChildren(...pending.map((p) => {
    const li = el('li', undefined, 'stamp');
    const head = el('p', undefined, 'stamp-head');
    head.append(el('strong', p.product.name), el('span', ` ${gel(p.total)} ₾`, 'stamp-sum'));
    const why = el('p', `${p.product.shopName ?? p.shopId}. აგენტის მიზეზი: ${p.reason || 'არ არის'}`, 'stamp-why');
    const yes = el('button', 'გადახდა', 'btn-confirm');
    const no = el('button', 'უარი', 'btn-reject');
    yes.type = no.type = 'button';
    const act = (verb) => async () => {
      yes.disabled = no.disabled = true;
      try { await api(`/purchases/${p.purchaseId}/${verb}`, 'POST', {}); } catch {}
      refresh();
    };
    yes.addEventListener('click', act('confirm'));
    no.addEventListener('click', act('reject'));
    const actions = el('div', undefined, 'stamp-actions');
    actions.append(yes, no);
    li.append(head, why, actions);
    return li;
  }));
  }

  $('purchase-rows').replaceChildren(...list.slice().reverse().map((p) => {
    products.set(p.purchaseId, p.product.name);
    const tr = el('tr');
    const st = el('td', STATUS[p.status] ?? p.status, `status status-${p.status}`);
    if (p.reasonCode && p.status !== 'needs_confirmation') st.append(el('small', REASON[p.reasonCode] ?? p.reasonCode));
    tr.append(el('td', p.product.name), el('td', p.product.shopName ?? p.shopId), el('td', `${gel(p.total)} ₾`, 'num'), st);
    return tr;
  }));
}

function renderEvents(events) {
  const box = $('events');
  for (const e of events) {
    lastEvent = e.id;
    const li = el('li', undefined, ALERT.has(e.type) ? 'event event-alert' : 'event');
    const time = new Date(e.at).toLocaleTimeString('ka-GE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    li.append(el('time', time), el('span', EVENT[e.type] ?? e.type, 'event-type'),
      el('span', e.purchaseId ? products.get(e.purchaseId) ?? '' : '', 'event-item'));
    li.title = e.message; // исходная запись журнала
    box.prepend(li);
  }
}

async function refresh() {
  try {
    const [m, { purchases }] = await Promise.all([api('/mandate'), api('/purchases')]);
    renderMandate(m);
    renderPurchases(purchases);
    renderEvents((await api(`/events?after=${lastEvent}`)).events);
  } catch {}
}

$('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').textContent = '';
  const res = await fetch('/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: $('password').value }),
  });
  if (!res.ok) { $('login-error').textContent = 'პაროლი არასწორია.'; return; }
  $('password').value = '';
  showPanel();
  refresh();
});

$('mandate-form').addEventListener('input', () => { formTouched = true; });
$('mandate-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const tetri = (v) => Math.round(Number(v) * 100);
  try {
    renderMandate(await api('/mandate', 'PUT', {
      budget: tetri(f.budget.value), perPurchaseLimit: tetri(f.perPurchaseLimit.value), validUntil: f.validUntil.value,
      categories: [...f.querySelectorAll('[name=categories]:checked')].map((c) => c.value),
    }));
    formTouched = false;
    $('mandate-msg').textContent = 'შენახულია.';
  } catch (err) {
    if (err.message !== 'login') $('mandate-msg').textContent = 'ვერ შეინახა. შეამოწმეთ ველები.';
  }
});

(async () => {
  const res = await fetch('/api/session');
  if (!res.ok) return showLogin();
  showPanel();
  refresh();
})();
setInterval(() => { if (!$('panel').hidden) refresh(); }, 2000);
