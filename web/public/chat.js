// Чат мамы: отправляет сообщение агенту и опрашивает ответы. Текст вставляется только через textContent.
const list = document.getElementById('messages');
const status = document.getElementById('status');
const form = document.getElementById('composer');
const input = document.getElementById('message');

let sessionId = localStorage.getItem('larium-session');
if (!sessionId) localStorage.setItem('larium-session', (sessionId = crypto.randomUUID()));
let last = 0;
let waiting = false;

function render(m) {
  const li = document.createElement('li');
  li.className = `slip ${m.role === 'user' ? 'slip-user' : 'slip-agent'}`;
  const who = document.createElement('span');
  who.className = 'slip-who';
  who.textContent = m.role === 'user' ? 'თქვენ' : 'აგენტი';
  const text = document.createElement('p');
  text.textContent = m.text;
  li.append(who, text);
  list.append(li);
  li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

async function poll() {
  try {
    const res = await fetch(`/api/chat/${sessionId}/messages?after=${last}`);
    if (!res.ok) throw new Error(String(res.status));
    const { messages } = await res.json();
    for (const m of messages) {
      render(m);
      last = m.id;
      waiting = m.role === 'user';
    }
    status.textContent = waiting ? 'ვეძებ და ვადარებ ფასებს...' : '';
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
