// Панель ребёнка: мандат, подтверждение, покупки, журнал. Все запросы идут через сервер сайта с cookie.
const $ = (id) => document.getElementById(id);
const gel = (tetri) => (tetri / 100).toFixed(2);

const STATUS = {
  needs_confirmation: 'ელოდება დადასტურებას', paying: 'მუშავდება', paid: 'გადახდილია', rejected: 'უარყოფილია',
  failed: 'ბანკმა უარყო', refunding: 'თანხა ბრუნდება', refunded: 'თანხა დაბრუნდა',
};
const REASON = {
  dispute: 'საჩივარი',
  over_budget: 'ბიუჯეტზე მეტია', category_not_allowed: 'კატეგორია არ არის ნებადართული',
  hidden_text: 'დამალული ტექსტი აღწერაში', unusual_quantity: 'ბევრი რაოდენობა', suspicious_description: 'საეჭვო ტექსტი აღწერაში', mandate_expired: 'მანდატის ვადა ამოიწურა', no_mandate: 'მანდატი არ არის',
  out_of_stock: 'მარაგში აღარ არის', order_failed: 'მაღაზიამ შეკვეთა ვერ მიიღო', product_changed: 'ფასი შეიცვალა', owner_rejected: 'თქვენ უარი თქვით',
  delivery_too_late: 'ვადაში ვერ მოიტანენ', declined: 'ბანკმა უარყო', insufficient_funds: 'ბალანსი არ კმარა',
  bad_checkout: 'მაღაზიის ხელმოწერა არასწორია', bad_payment_mandate: 'აგენტის ხელმოწერა არასწორია',
  checkout_expired: 'მაღაზიის ფასის ვადა გავიდა',
};
const EVENT = {
  dispute_opened: 'საჩივარი გაიხსნა', dispute_declined: 'საჩივარი არ გაიგზავნა', dispute_closed: 'საჩივარი დაიხურა: თანხა ბრუნდება',
  dispute_sent: 'საჩივარი მაღაზიას გაეგზავნა', dispute_accepted: 'მაღაზიამ საჩივარი მიიღო', dispute_rejected: 'მაღაზიამ საჩივარი უარყო',
  dispute_error: 'მაღაზიამ საჩივარს არ უპასუხა',
  mandate_changed: 'მანდატი შეიცვალა', payment_blocked: 'გადახდა დაიბლოკა', paying: 'გადახდა გაიგზავნა',
  paid: 'გადახდილია', needs_confirmation: 'ელოდება დადასტურებას', rejected: 'უარყოფილია', failed: 'ბანკმა უარყო',
  refunding: 'თანხა ბრუნდება', refunded: 'თანხა დაბრუნდა', payment_unknown: 'ბანკის პასუხი უცნობია',
  refund_error: 'დაბრუნების შეცდომა', refund_failed: 'დაბრუნება ვერ მოხერხდა',
  owner_key_registered: 'მოწყობილობა დარეგისტრირდა', receipt_invalid: 'ქვითრის ხელმოწერა არასწორია',
  topup_requested: 'ბალანსის შევსების მოთხოვნა', topup_credited: 'ბალანსი შეივსო', topup_rejected: 'შევსების ტრანზაქცია არ დადასტურდა',
};
const ALERT = new Set(['dispute_opened', 'dispute_rejected', 'payment_blocked', 'rejected', 'failed', 'refund_failed', 'refund_error', 'needs_confirmation', 'receipt_invalid', 'topup_requested', 'topup_rejected']);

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
  if (res.status === 401) { location.assign('/login?role=child'); throw new Error('login'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.code ?? String(res.status));
  return data;
}

// Ключ ребёнка: ECDSA P-256 в браузере, закрытая часть не извлекается и хранится в IndexedDB.
// Им подписываются мандат и подтверждения (AP2-подобно, ES256); сервер сайта и агент подделать их не могут.
const idb = () => new Promise((ok, fail) => {
  const r = indexedDB.open('larium', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('keys');
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error);
});
async function deviceKey() {
  const db = await idb();
  const pair = await new Promise((ok, fail) => {
    const q = db.transaction('keys').objectStore('keys').get('child');
    q.onsuccess = () => ok(q.result);
    q.onerror = () => fail(q.error);
  });
  if (pair) return pair;
  const fresh = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  await new Promise((ok, fail) => {
    const tx = db.transaction('keys', 'readwrite');
    tx.objectStore('keys').put(fresh, 'child');
    tx.oncomplete = ok;
    tx.onerror = () => fail(tx.error);
  });
  return fresh;
}
async function publicJwk() {
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', (await deviceKey()).publicKey);
  return { kty, crv, x, y };
}
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const part = (obj) => b64u(new TextEncoder().encode(JSON.stringify(obj)));
async function signJws(payload) {
  const input = `${part({ alg: 'ES256', typ: 'JWT' })}.${part(payload)}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, (await deviceKey()).privateKey, new TextEncoder().encode(input));
  return `${input}.${b64u(sig)}`;
}
const now = () => Math.floor(Date.now() / 1000);
// Тот же документ, что строит control/ap2.ts: открытый мандат AP2 с нашими тремя ограничениями.
// В cnf ключ агента: закрытые мандаты по этому мандату примут только с его подписью.
const openMandate = (l, agentKey) => ({
  vct: 'mandate.payment.open.1',
  cnf: { jwk: agentKey },
  constraints: [
    { type: 'payment.budget', currency: 'GEL', max: l.budget },
    { type: 'payment.execution_date', not_after: l.validUntil },
    { type: 'ge.larium.allowed_categories', allowed: l.categories },
  ],
  iat: now(),
});
const approval = (p) => ({ vct: 'ge.larium.confirmation.1', purchase_id: p.purchaseId, amount: { amount: p.total, currency: 'GEL' }, iat: now() });


const products = new Map(); // purchaseId -> название, для строк журнала
let lastEvent = 0;
let formTouched = false;

let deviceChecked = false;
async function checkDevice(m) {
  if (deviceChecked || !m?.ownerKey) return;
  deviceChecked = true;
  const mine = await publicJwk();
  $('device-note').hidden = mine.x === m.ownerKey.x && mine.y === m.ownerKey.y;
}

function renderMandate(m) {
  if (!m) return;
  checkDevice(m).catch(() => {});
  $('spent').textContent = gel(m.spent);
  $('budget-of').textContent = gel(m.budget);
  $('meter-fill').style.width = `${Math.min(100, (m.spent / m.budget) * 100)}%`;
  if (formTouched) return;
  const f = $('mandate-form');
  f.budget.value = gel(m.budget);
  f.validUntil.value = m.validUntil;
  for (const c of f.querySelectorAll('[name=categories]')) c.checked = m.categories.includes(c.value);
}

const RULE = {
  mandate: 'მანდატი დაყენებულია', mandate_date: 'მანდატის ვადა', hidden_text: 'დამალული სიმბოლოები',
  injection: 'ბრძანება პროდუქტის ტექსტში', category: 'ნებადართული კატეგორია', stock: 'მარაგი', delivery: 'მიტანის ვადა',
  shop_signature: 'მაღაზიის ხელმოწერა', agent_signature: 'აგენტის ხელმოწერა', budget: 'ბიუჯეტი', quantity: 'რაოდენობა',
};
const VERDICT = { pass: 'გავლილია', hold: 'საჭიროა გადამხდელი', block: 'დაბლოკილია' };
const opened = new Set(); // какие отчёты firewall раскрыты, чтобы перерисовка их не закрывала

function report(p) {
  const box = el('details', undefined, 'checks');
  if (!p.checks?.length) return box;
  box.open = opened.has(p.purchaseId);
  box.addEventListener('toggle', () => opened[box.open ? 'add' : 'delete'](p.purchaseId));
  const list = el('ul');
  list.append(...p.checks.map((c) => {
    const li = el('li', undefined, `check-${c.verdict}`);
    li.append(el('span', RULE[c.rule] ?? c.rule), el('b', VERDICT[c.verdict]));
    return li;
  }));
  box.append(el('summary', 'შემოწმებები'), list);
  return box;
}

const KIND = { not_delivered: 'არ მიუტანეს', damaged: 'დაზიანებული მივიდა' };
const refundOf = (p) => ({ vct: 'ge.larium.refund.1', purchase_id: p.purchaseId, amount: { amount: p.total, currency: 'GEL' }, iat: now() });

// Заключение Gemini по фото: подписи пишет код, от модели только ответы да/нет и короткое описание.
const ANSWER = { yes: 'კი', no: 'არა', unclear: 'გაურკვეველია' };
function inspectionBox(x) {
  const box = el('div', undefined, 'inspect');
  box.append(el('p', 'ფოტოს შემოწმება, Gemini', 'inspect-head'));
  const list = el('dl');
  for (const [label, value] of [['შეკვეთილი ნივთი ჩანს', x.matches], ['დაზიანება ჩანს', x.damage]]) {
    list.append(el('dt', label), el('dd', ANSWER[value], value === 'no' ? 'inspect-no' : undefined));
  }
  box.append(list);
  if (x.screen) box.append(el('p', 'ფოტო ეკრანიდან ან ინტერნეტიდან ჩანს.', 'inspect-flag'));
  box.append(el('p', x.summary), el('p', 'ამ შედეგს საჩივართან ერთად მაღაზიაც მიიღებს. თანხის დაბრუნებას მაღაზია წყვეტს.', 'note'));
  return box;
}

// Досье грузится один раз при открытии: заказ, жалоба с фото, квитанция и записи журнала.
async function fillDossier(box, p) {
  const { dispute, events, inspection } = await api(`/purchases/${p.purchaseId}/dossier`);
  const parts = [
    el('p', `${p.product.shopName ?? p.shopId}. ${p.product.name} × ${p.quantity}. ${gel(p.total)} ₾`),
    el('p', p.paymentReceipt ? 'გადახდის ქვითარი ხელმოწერილია' : 'გადახდის ქვითარი არ არის'),
  ];
  if (dispute.photo) {
    const img = el('img');
    img.src = dispute.photo;
    img.alt = 'მყიდველის ფოტო';
    parts.push(img);
  }
  if (dispute.photoReusedIn?.length) parts.push(el('p', 'ეს ფოტო უკვე იყო სხვა საჩივარში.', 'inspect-flag'));
  if (inspection) parts.push(inspectionBox(inspection));
  else if (dispute.photo) parts.push(el('p', 'ფოტო ავტომატურად ვერ შემოწმდა.', 'note'));
  const history = el('ul');
  history.append(...events.map((e) => el('li', `${new Date(e.at).toLocaleString('ka-GE')} ${EVENT[e.type] ?? e.type}`)));
  parts.push(history);
  box.append(...parts);
}

function renderDisputes(list) {
  const open = list.filter((p) => p.dispute?.status === 'open');
  $('disputes-empty').hidden = open.length > 0;
  const key = open.map((p) => p.purchaseId).join();
  if (key === renderDisputes.key) return;
  renderDisputes.key = key;
  $('disputes').replaceChildren(...open.map((p) => {
    const li = el('li', undefined, 'stamp');
    const head = el('p', undefined, 'stamp-head');
    head.append(el('strong', p.product.name), el('span', ` ${gel(p.total)} ₾`, 'stamp-sum'));
    const why = el('p', KIND[p.dispute.kind] ?? p.dispute.kind, 'stamp-why');
    const note = el('p', p.dispute.note, 'stamp-why');
    const file = el('details', undefined, 'dossier');
    file.append(el('summary', 'საქმის მასალები'));
    // Грузим один раз: ответ Gemini идёт секунды, повторное раскрытие за это время не должно дублировать досье.
    let loading = false;
    file.addEventListener('toggle', () => {
      if (!file.open || loading || file.children.length > 1) return;
      loading = true;
      fillDossier(file, p).catch(() => file.append(el('p', 'ვერ ჩაიტვირთა', 'error')));
    });
    const yes = el('button', 'მაღაზიას გაგზავნა', 'btn-confirm');
    const no = el('button', 'არ გავაგზავნი', 'btn-reject');
    yes.type = no.type = 'button';
    const message = el('p', undefined, 'error');
    const act = (path, body) => async () => {
      yes.disabled = no.disabled = true;
      try { await api(`/purchases/${p.purchaseId}/${path}`, 'POST', await body()); } catch {
        message.textContent = 'ვერ გაიგზავნა. სცადეთ ხელახლა: საჩივარს მხოლოდ თქვენი მოწყობილობა აწერს ხელს.';
        yes.disabled = no.disabled = false;
      }
      refresh();
    };
    yes.addEventListener('click', act('claim', async () => ({ approval: await signJws(refundOf(p)) })));
    no.addEventListener('click', act('dispute-decline', async () => ({})));
    const actions = el('div', undefined, 'stamp-actions');
    actions.append(yes, no);
    const who = el('p', 'თქვენი ხელმოწერით საჩივარი მაღაზიაში წავა. თანხის დაბრუნებას მაღაზია წყვეტს.', 'note');
    li.append(head, why, note, file, who, actions, message);
    return li;
  }));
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
    head.append(el('strong', p.quantity > 1 ? `${p.product.name} × ${p.quantity}` : p.product.name), el('span', ` ${gel(p.total)} ₾`, 'stamp-sum'));
    const flag = el('span', p.reasonCode === 'unusual_quantity' ? 'ბევრი რაოდენობა' : 'ბიუჯეტზე მეტი', 'stamp-flag');
    const why = el('p', `${p.product.shopName ?? p.shopId}. აგენტის მიზეზი: ${p.reason || 'არ არის'}`, 'stamp-why');
    const yes = el('button', 'გადახდა', 'btn-confirm');
    const no = el('button', 'უარი', 'btn-reject');
    yes.type = no.type = 'button';
    const act = (verb) => async () => {
      yes.disabled = no.disabled = true;
      try {
        const body = verb === 'confirm' ? { confirmation: await signJws(approval(p)) } : {};
        await api(`/purchases/${p.purchaseId}/${verb}`, 'POST', body);
      } catch {}
      refresh();
    };
    yes.addEventListener('click', act('confirm'));
    no.addEventListener('click', act('reject'));
    const actions = el('div', undefined, 'stamp-actions');
    actions.append(yes, no);
    li.append(flag, head, why, report(p), actions);
    return li;
  }));
  }

  const rows = list.map((p) => `${p.purchaseId}:${p.status}`).join(); // перерисовка только при изменении
  if (rows === renderPurchases.rows) return;
  renderPurchases.rows = rows;
  $('purchase-rows').replaceChildren(...list.slice().reverse().map((p) => {
    products.set(p.purchaseId, p.product.name);
    const tr = el('tr');
    const st = el('td', STATUS[p.status] ?? p.status, `status status-${p.status}`);
    if (p.reasonCode && p.status !== 'needs_confirmation') st.append(el('small', REASON[p.reasonCode] ?? p.reasonCode));
    const name = el('td', p.quantity > 1 ? `${p.product.name} × ${p.quantity}` : p.product.name);
    if (p.checks?.length) name.append(report(p));
    tr.append(name, el('td', p.product.shopName ?? p.shopId), el('td', `${gel(p.total)} ₾`, 'num'), st);
    return tr;
  }));
}

// Запрос на пополнение: QR для кошелька в телефоне; оплаченный показывает транзакцию в Solana Explorer (Devnet).
function renderTopups(balance, topups) {
  $('balance').textContent = gel(balance.balance);
  const key = topups.map((t) => `${t.reference}:${t.status}`).join();
  if (key === renderTopups.key) return;
  renderTopups.key = key;
  $('topups').replaceChildren(...topups.slice(0, 3).map((t) => {
    const li = el('li', undefined, t.status === 'pending' ? 'stamp' : 'stamp stamp-done');
    const head = el('p', undefined, 'stamp-head');
    head.append(el('strong', `${t.usdc / 1e6} USDC`), el('span', ` = ${gel(t.amount)} ₾`, 'stamp-sum'));
    if (t.status !== 'pending') {
      const tx = el('a', 'ტრანზაქცია Solana Explorer-ში');
      tx.href = `https://explorer.solana.com/tx/${encodeURIComponent(t.signature)}?cluster=devnet`;
      tx.target = '_blank';
      tx.rel = 'noopener';
      const done = el('p', 'შევსებულია. ', 'stamp-why');
      done.append(tx);
      li.append(head, done);
      return li;
    }
    const img = el('img', undefined, 'topup-qr');
    img.src = t.qr;
    img.alt = 'Solana Pay QR კოდი';
    const open = el('a', 'საფულეში გახსნა');
    open.href = t.url;
    li.append(el('span', 'შევსების მოთხოვნა', 'stamp-flag'), head, img,
      el('p', 'დაასკანერეთ Phantom ან Solflare საფულით, ქსელი Devnet. აგენტი გადახდას თავად იპოვის და ყიდვას გააგრძელებს.', 'stamp-why'), open);
    return li;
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
    renderDisputes(purchases);
    renderEvents((await api(`/events?after=${lastEvent}`)).events);
  } catch {}
  try {
    const [balance, { topups }] = await Promise.all([api('/balance'), api('/topups')]);
    renderTopups(balance, topups);
  } catch {}
}

// Те же условия, что проверяет control: хотя бы одна категория, лимит покупки не больше бюджета. Дата не в прошлом.
$('mandate-form').validUntil.min = new Date(Date.now() + 4 * 3600_000).toISOString().slice(0, 10); // сегодня в Тбилиси
$('mandate-form').addEventListener('input', () => { formTouched = true; });
$('mandate-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const tetri = (v) => Math.round(Number(v) * 100);
  try {
    const limits = {
      budget: tetri(f.budget.value), validUntil: f.validUntil.value,
      categories: [...f.querySelectorAll('[name=categories]:checked')].map((c) => c.value),
    };
    if (!limits.categories.length) return void ($('mandate-msg').textContent = 'აირჩიეთ ერთი კატეგორია მაინც.');
    const { jwk } = await api('/agent-key');
    renderMandate(await api('/mandate', 'PUT', { mandate: await signJws(openMandate(limits, jwk)), key: await publicJwk() }));
    formTouched = false;
    $('mandate-msg').textContent = 'შენახულია.';
  } catch (err) {
    if (err.message === 'bad_signature') $('mandate-msg').textContent = 'ეს მოწყობილობა არ არის რეგისტრირებული. მანდატს მხოლოდ თქვენი პირველი მოწყობილობა ცვლის.';
    else if (err.message !== 'login') $('mandate-msg').textContent = 'ვერ შეინახა. შეამოწმეთ ველები.';
  }
});

refresh();
setInterval(refresh, 2000);
