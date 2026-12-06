// Заказы мамы и жалоба на проблему. Деньги отсюда не двигаются: возврат одобряет ребёнок в своей панели.
// Текст вставляется только через textContent.
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const STATUS = { paid: 'გადახდილია', refunding: 'თანხა ბრუნდება', refunded: 'თანხა დაბრუნდა' };
// Этапы доставки в порядке shops/server.ts (STAGES).
const STAGES = [['ordered', 'შეკვეთილია'], ['collected', 'შეგროვდა'], ['packed', 'შეიფუთა'], ['shipped', 'გზაშია'], ['delivered', 'მიტანილია']];
const CASE = {
  open: 'საჩივარი გადამხდელთანაა', sent: 'საჩივარი მაღაზიაშია', approved: 'მაღაზიამ საჩივარი მიიღო',
  declined: 'გადამხდელმა საჩივარი არ გაგზავნა', shop_rejected: 'მაღაზიამ საჩივარი უარყო',
};
// Почему магазин отказал: код причины из его подписанного решения.
const SHOP_REASON = {
  no_photo: 'ფოტო არ არის', photo_from_screen: 'ფოტო ეკრანიდან ან ინტერნეტიდანაა',
  photo_not_matching: 'ფოტოზე შეკვეთილი ნივთი არ ჩანს', no_damage_visible: 'ფოტოზე დაზიანება არ ჩანს',
};
const list = document.getElementById('orders');
let shown = '';

// Фото уменьшаем в браузере до 800 пикселей: так оно проходит по размеру и не несёт лишних данных снимка.
async function shrink(file) {
  const image = await createImageBitmap(file);
  const scale = Math.min(1, 800 / Math.max(image.width, image.height));
  const canvas = el('canvas');
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.7, 0.5, 0.3]) {
    const url = canvas.toDataURL('image/jpeg', quality);
    if (url.length <= 250_000) return url;
  }
  throw new Error('too_large');
}

function problemForm(order, kind) {
  const form = el('form', 'problem');
  const note = el('input');
  note.maxLength = 300;
  const noteLabel = el('label', '', 'რა მოხდა?');
  noteLabel.append(note);
  const photo = el('input');
  photo.type = 'file';
  photo.accept = 'image/*';
  const photoLabel = el('label', '', 'ფოტო');
  photoLabel.append(photo);
  const send = el('button', 'btn-blue', 'გადამხდელს გაუგზავნე');
  const message = el('p', 'error');
  message.setAttribute('role', 'alert');
  form.append(noteLabel, ...(kind === 'damaged' ? [photoLabel] : []), send, message);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    send.disabled = true;
    try {
      const body = { kind, note: note.value.trim(), photo: photo.files[0] ? await shrink(photo.files[0]) : null };
      const res = await fetch(`/api/orders/${order.purchaseId}/problem`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(String(res.status));
      form.remove();
      shown = '';
      load();
    } catch {
      message.textContent = 'ვერ გაიგზავნა. სცადეთ ხელახლა.';
      send.disabled = false;
    }
  });
  return form;
}

function track(stage) {
  const now = STAGES.findIndex(([key]) => key === stage);
  const ol = el('ol', 'track');
  ol.setAttribute('aria-label', 'მიწოდების ეტაპები');
  STAGES.forEach(([, label], i) => {
    const li = el('li', i <= now ? 'done' : '', label);
    if (i === now) li.setAttribute('aria-current', 'step');
    ol.append(li);
  });
  return ol;
}

// Кнопка «где заказ» в чате ведёт сюда с #order-<purchaseId>: заказ раскрыт, товар выделен, шкала заполняется заново.
const focusId = decodeURIComponent(location.hash.replace(/^#order-/, ''));
let scrolled = false;
const open = new Set(); // номера раскрытых заказов, чтобы опрос не сворачивал их обратно
let first = true;

function row(order) {
  const li = el('li', order.purchaseId === focusId ? 'order-item focus' : 'order-item');
  li.id = `order-${order.purchaseId}`;
  const name = order.quantity > 1 ? `${order.name} × ${order.quantity}` : order.name;
  const reason = order.dispute === 'shop_rejected' && SHOP_REASON[order.shopReason] ? `: ${SHOP_REASON[order.shopReason]}` : '';
  li.append(el('b', '', name), el('span', 'order-status', CASE[order.dispute] && order.dispute !== 'approved' ? CASE[order.dispute] + reason : STATUS[order.status]));
  if (order.status === 'paid' && order.stage) li.append(track(order.stage));
  if (order.status !== 'paid' || order.dispute) return li;
  const actions = el('div', 'order-actions');
  for (const [kind, label] of [['not_delivered', 'არ მომიტანეს'], ['damaged', 'დაზიანებული მოვიდა']]) {
    const b = el('button', '', label);
    b.type = 'button';
    b.addEventListener('click', () => {
      li.querySelector('.problem')?.remove();
      li.append(problemForm(order, kind));
    });
    actions.append(b);
  }
  li.append(actions);
  return li;
}

// Сводка заказа: самый отстающий этап среди товаров в пути, иначе общий статус.
function summary(items) {
  const busy = items.find((i) => i.dispute === 'open' || i.dispute === 'sent');
  if (busy) return CASE[busy.dispute];
  const stages = items.filter((i) => i.status === 'paid' && i.stage).map((i) => STAGES.findIndex(([key]) => key === i.stage));
  if (stages.length) return STAGES[Math.min(...stages)][1];
  return items.every((i) => i.status === 'refunded') ? STATUS.refunded : STATUS[items[0].status];
}

function box(order, index) {
  const key = String(order.number ?? order.items[0].purchaseId);
  const details = el('details', 'order');
  if (first && (index === 0 || order.items.some((i) => i.purchaseId === focusId))) open.add(key);
  details.open = open.has(key);
  details.addEventListener('toggle', () => (details.open ? open.add(key) : open.delete(key)));
  const head = el('summary');
  head.append(
    el('b', 'order-no', order.number ? `შეკვეთა №${order.number}` : 'შეკვეთა'),
    el('span', 'order-count', `${order.items.length} ნივთი`),
    el('span', 'order-status', summary(order.items)),
  );
  const items = el('ul', 'order-items');
  items.append(...order.items.map(row));
  details.append(head, items);
  return details;
}

async function load() {
  try {
    const res = await fetch('/api/orders');
    if (res.status === 401) return void location.assign('/login?role=parent'); // сессия пропала
    if (!res.ok) return;
    const { orders } = await res.json();
    const key = JSON.stringify(orders);
    // Пока мама заполняет жалобу, список не перерисовываем.
    if (key === shown || list.querySelector('.problem')) return;
    shown = key;
    list.replaceChildren(...orders.map((order, i) => {
      const li = el('li');
      li.append(box(order, i));
      return li;
    }));
    first = false;
    document.getElementById('orders-empty').hidden = orders.length > 0;
    if (!scrolled) list.querySelector('.focus')?.scrollIntoView({ block: 'center' });
    scrolled = true;
  } catch {}
}

load();
setInterval(load, 4000);
