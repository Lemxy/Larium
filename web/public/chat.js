// Чат мамы: отправляет сообщение агенту и опрашивает ответы. Текст вставляется только через textContent.
const list = document.getElementById('messages');
const status = document.getElementById('status');
const form = document.getElementById('composer');
const input = document.getElementById('message');

let sessionId = localStorage.getItem('larium-session');
if (!sessionId) localStorage.setItem('larium-session', (sessionId = crypto.randomUUID()));
let last = 0;
let waiting = false;
let history = true; // первая загрузка показывает старые сообщения сразу, без печати
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const tracks = new Map(); // purchaseId -> кнопка «где заказ», ждёт, пока покупка станет оплаченной

// Ответ агента печатается, как кассовая лента: любой длины примерно за полторы секунды.
function type(p, text) {
  const step = Math.max(1, Math.ceil(text.length / 90));
  let i = 0;
  return new Promise((done) => {
    const tick = () => {
      i = Math.min(text.length, i + step);
      p.textContent = text.slice(0, i);
      list.scrollTop = list.scrollHeight;
      if (i < text.length) setTimeout(tick, 16); else done();
    };
    tick();
  });
}

async function render(m) {
  const li = document.createElement('li');
  li.className = `slip ${m.role === 'user' ? 'slip-user' : 'slip-agent'}`;
  const who = document.createElement('span');
  who.className = 'slip-who';
  who.textContent = m.role === 'user' ? 'თქვენ' : 'აგენტი';
  const text = document.createElement('p');
  li.append(who, text);
  if (m.role === 'agent' && m.purchaseId && !tracks.has(m.purchaseId)) {
    const a = document.createElement('a');
    a.className = 'track-link';
    a.href = `/profile#order-${encodeURIComponent(m.purchaseId)}`;
    a.textContent = 'სად არის შეკვეთა?';
    a.hidden = true;
    tracks.set(m.purchaseId, a);
    li.append(a);
  }
  list.append(li);
  li.scrollIntoView({ block: 'nearest' });
  if (m.role !== 'agent' || history || calm) return void (text.textContent = m.text);
  // Экранный диктор слышит ответ целиком один раз, а не каждую букву.
  const full = document.createElement('span');
  full.className = 'visually-hidden';
  full.textContent = m.text;
  text.setAttribute('aria-hidden', 'true');
  li.prepend(full);
  li.classList.add('typing');
  await type(text, m.text);
  li.classList.remove('typing');
}

// Кнопка появляется только у оплаченной покупки: у отклонённой отслеживать нечего.
let checks = 0;
async function showTracks() {
  if (![...tracks.values()].some((a) => a.hidden) || checks++ % 3) return;
  const res = await fetch('/api/orders');
  if (!res.ok) return;
  for (const o of (await res.json()).orders.flatMap((order) => order.items)) {
    const a = tracks.get(o.purchaseId);
    if (a && o.status === 'paid') a.hidden = false;
  }
}

async function poll() {
  try {
    const res = await fetch(`/api/chat/${sessionId}/messages?after=${last}`);
    if (!res.ok) throw new Error(String(res.status));
    const { messages } = await res.json();
    for (const m of messages) {
      last = m.id;
      waiting = m.role === 'user';
      status.textContent = waiting ? 'ვეძებ და ვადარებ ფასებს...' : '';
      await render(m);
    }
    history = false;
    status.textContent = waiting ? 'ვეძებ და ვადარებ ფასებს...' : '';
    await showTracks().catch(() => {}); // кнопки подождут следующего раза
  } catch {
    status.textContent = 'კავშირი ვერ დამყარდა. ვცდილობ ხელახლა.';
  }
  setTimeout(poll, 1500);
}

// true, если агент принял сообщение. Корзина (shop.js) очищается только после этого.
export async function send(message) {
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    const res = await fetch('/api/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, message }),
    });
    if (!res.ok) throw new Error(String(res.status));
    status.textContent = 'ვეძებ და ვადარებ ფასებს...';
    return true;
  } catch {
    status.textContent = 'ვერ გაიგზავნა. სცადეთ ხელახლა.';
    return false;
  } finally {
    button.disabled = false;
  }
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const message = input.value.trim();
  if (message && await send(message)) input.value = '';
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
});
for (const b of document.querySelectorAll('.examples button')) {
  b.addEventListener('click', () => { input.value = b.textContent; input.focus(); });
}
poll();
