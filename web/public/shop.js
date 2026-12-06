// Витрина мамы: ценники из трёх мок-магазинов, корзина и лимиты ребёнка. Платит не страница:
// «ყიდვა» отправляет корзину агенту в чат, а дальше всё идёт через control, как при обычном сообщении.
// Текст вставляется только через textContent.
import { send } from './chat.js';
// shortcut: русские названия для поиска берём из временного словаря KA/RU; убирая translate.js, убрать и это.
import { toRu } from './translate.js';

const $ = (id) => document.getElementById(id);
const gel = (tetri) => `${(tetri / 100).toFixed(2)} ₾`;
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const GROUP = { grocery: 'grocery', household: 'household', pharmacy_otc: 'pharmacy', pharmacy_rx: 'pharmacy' };
const ORDER = Object.keys(GROUP); // порядок ценников: похожие товары рядом
const MAX_QUANTITY = 3; // как в control/firewall.ts: больше трёх штук подтверждает ребёнок
const tbilisiToday =() => new Date(Date.now() + 4 * 3600_000).toISOString().slice(0, 10);
const daysUntil = (date) => Math.round((Date.parse(date) - Date.parse(tbilisiToday())) / 86_400_000);
const when = (date) => { const d = daysUntil(date); return d <= 0 ? 'დღეს' : d === 1 ? 'ხვალ' : `${d} დღეში`; };

let products = [];
let limits = null; // null: ещё не загрузили или control недоступен, тогда предупреждений на ценниках нет
let category = '';
const cart = new Map(); // `${shopId}/${productId}` -> { p, qty }

// Те же правила, что у control: каждая строка корзины это отдельная покупка на price × qty.
function warning(p, qty = 1) {
  if (!limits?.mandate) return null;
  if (!limits.categories.includes(p.category)) {
    return p.category === 'pharmacy_rx' ? 'რეცეპტით გაიცემა. ვერ ვიყიდი.' : 'გადამხდელის სიაში არ არის. ვერ ვიყიდი.';
  }
  const total = p.price * qty;
  if (total > limits.remaining) return 'ბიუჯეტზე მეტია. ჯერ გადამხდელს ვკითხავ.'; // лимит на одну покупку маме не показываем
  if (qty > MAX_QUANTITY) return 'ბევრი რაოდენობაა. ჯერ გადამხდელს ვკითხავ.';
  return null;
}

// Одинаковые товары из разных магазинов: на ценнике самый дешёвый, рядом следующая цена.
function cheapest(list) {
  const byName = new Map();
  for (const p of list) (byName.get(p.name) ?? byName.set(p.name, []).get(p.name)).push(p);
  return [...byName.values()].map((same) => {
    same.sort((a, b) => a.price - b.price);
    return { p: same[0], other: same.find((o) => o.price > same[0].price) };
  });
}

function renderTags() {
  const q = $('q').value.trim().toLowerCase();
  const shown = cheapest(products.filter((p) => p.inStock && (!category || GROUP[p.category] === category) && [p.name, toRu(p.name)].some((n) => n.toLowerCase().includes(q))));
  shown.sort((a, b) => ORDER.indexOf(a.p.category) - ORDER.indexOf(b.p.category));
  const list = $('tags');
  list.replaceChildren(...shown.map(({ p, other }) => {
    const li = el('li', 'tag');
    const price = el('p', 'tag-price', (p.price / 100).toFixed(2));
    price.append(el('small', '', '₾'));
    li.append(el('span', 'tag-name', p.name), el('span', 'tag-meta', `${p.shopName} · ${when(p.deliveryDate)}`), price);
    li.append(el('span', 'tag-spacer'));
    if (other) {
      const was = el('p', 'tag-was', 'სხვაგან: ');
      was.append(el('s', '', gel(other.price)));
      li.append(was);
    }
    const warn = warning(p);
    if (warn) li.append(el('p', 'tag-warn', warn));
    const add = el('button', '', 'კალათაში');
    add.type = 'button';
    add.setAttribute('aria-label', `${p.name}: კალათაში`);
    add.addEventListener('click', () => change(p, 1));
    li.append(add);
    return li;
  }));
  $('tags-empty').hidden = shown.length > 0;
}

function renderShops() {
  const shops = new Map();
  for (const p of products) {
    const s = shops.get(p.shopId) ?? shops.set(p.shopId, { name: p.shopName, days: Infinity, count: 0 }).get(p.shopId);
    s.days = Math.min(s.days, daysUntil(p.deliveryDate));
    s.count++;
  }
  $('shops').replaceChildren(...[...shops.values()].map((s) => {
    const li = el('li');
    li.append(el('b', '', s.name), el('span', '', `${s.count} ნივთი · მიტანა ${s.days <= 1 ? 'ხვალიდან' : `${s.days} დღეში`}`));
    return li;
  }));
}

function change(p, delta) {
  const key = `${p.shopId}/${p.productId}`;
  const qty = (cart.get(key)?.qty ?? 0) + delta;
  if (qty <= 0) cart.delete(key);
  else cart.set(key, { p, qty: Math.min(qty, 20) });
  renderCart();
}

function renderCart() {
  const lines = [...cart.values()];
  $('cart-lines').replaceChildren(...lines.map(({ p, qty }) => {
    const li = el('li', 'cart-line');
    const box = el('span', 'qty');
    for (const [sign, d, label] of [['−', -1, 'ერთით ნაკლები'], ['+', 1, 'ერთით მეტი']]) {
      const b = el('button', '', sign);
      b.type = 'button';
      b.setAttribute('aria-label', `${p.name}: ${label}`);
      b.addEventListener('click', () => change(p, d));
      box.append(b);
      if (d < 0) box.append(el('span', '', String(qty)));
    }
    li.append(el('span', '', p.name), el('span', 'sum', gel(p.price * qty)), el('small', '', p.shopName), box);
    const warn = warning(p, qty);
    if (warn) li.append(el('p', 'cart-warn', warn));
    return li;
  }));
  $('cart-empty').hidden = lines.length > 0;
  $('cart-total').textContent = gel(lines.reduce((s, { p, qty }) => s + p.price * qty, 0));
  $('cart-when').textContent = lines.length ? when(lines.map(({ p }) => p.deliveryDate).sort().at(-1)) : '-';
  $('buy').disabled = lines.length === 0;
}

$('buy').addEventListener('click', async () => {
  const items = [...cart.values()].map(({ p, qty }) => `${p.name}, ${qty} ც., ${p.shopName}`);
  $('buy').disabled = true;
  // Корзина пропадает только если агент принял заказ; иначе её можно отправить ещё раз.
  if (await send(`მიყიდე კალათიდან:\n${items.join('\n')}`)) cart.clear();
  renderCart();
  $('message').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
});

$('search').addEventListener('submit', (e) => { e.preventDefault(); renderTags(); });
$('q').addEventListener('input', renderTags);
for (const b of document.querySelectorAll('#filters button')) {
  b.addEventListener('click', () => {
    category = b.dataset.cat;
    for (const o of document.querySelectorAll('#filters button')) o.setAttribute('aria-pressed', String(o === b));
    renderTags();
  });
}

async function loadLimits() {
  try {
    const res = await fetch('/api/limits');
    if (!res.ok) throw new Error(String(res.status));
    limits = await res.json();
    $('limit-left').textContent = limits.mandate ? gel(limits.remaining) : 'ჯერ არ არის';
    $('limit-bar').style.width = limits.mandate ? `${(100 * limits.remaining) / limits.budget}%` : '0';
  } catch {
    $('limit-left').textContent = 'ვერ ჩაიტვირთა';
  }
}

async function loadProducts() {
  try {
    const res = await fetch('/api/products');
    if (!res.ok) throw new Error(String(res.status));
    ({ products } = await res.json());
    renderShops();
  } catch {
    $('tags-empty').textContent = 'მაღაზიები ახლა არ პასუხობს. მომწერეთ ჩატში ან სცადეთ მოგვიანებით.';
  }
}

await Promise.all([loadLimits(), loadProducts()]);
renderTags();
renderCart();
setInterval(async () => { await loadLimits(); renderTags(); renderCart(); }, 30_000); // остаток бюджета меняется после покупок агента
