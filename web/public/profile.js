// Профиль родителя (/profile) и ребёнка (/child/profile): логин, связь, код для ребёнка, выход. Только textContent.
const role = location.pathname.startsWith('/child') ? 'child' : 'parent';
const toLogin = () => location.assign(`/login?role=${role}`);
const $ = (id) => document.getElementById(id);
$('back').href = role === 'child' ? '/child' : '/';
$('role').textContent = role === 'child' ? 'გადამხდელი' : 'მყიდველი';
$('other-label').textContent = role === 'child' ? 'დაკავშირებულია მყიდველთან:' : 'დაკავშირებულია გადამხდელთან:';

async function load() {
  try {
    const res = await fetch(`/api/me/${role}`);
    if (res.status === 401) return void toLogin(); // сессия пропала, например после перезапуска сервера
    if (!res.ok) return;
    const me = await res.json();
    $('me').textContent = me.login;
    const other = role === 'parent' ? me.child : me.parent;
    $('other').textContent = other ?? 'ჯერ არავინ';
    $('invite').hidden = role !== 'parent' || !!other;
    $('code').textContent = me.code ?? '';
  } catch {}
}

$('logout').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role }) });
  toLogin();
});

// Только маме: её заказы с этапами доставки и правила, которые задал ребёнок (без истории трат).
const gel = (tetri) => `${(tetri / 100).toFixed(2)} ₾`;
const CATS = { grocery: 'სურსათი', pharmacy_otc: 'აფთიაქი, ურეცეპტო', household: 'საყოფაცხოვრებო', other: 'სხვა' };
async function loadRules() {
  const res = await fetch('/api/limits').catch(() => null);
  if (!res?.ok) return;
  const m = await res.json();
  $('rules').hidden = !m.mandate;
  if (!m.mandate) return;
  $('r-left').textContent = gel(m.remaining);
  $('r-cats').textContent = m.categories.map((c) => CATS[c] ?? c).join('; ');
  $('r-until').textContent = m.validUntil.split('-').reverse().join('.');
}

load();
setInterval(load, 5000); // родитель видит, что ребёнок подключился
if (role === 'parent') {
  $('orders-box').hidden = false;
  import('./orders.js');
  loadRules();
  setInterval(loadRules, 10000);
}
