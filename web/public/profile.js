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

load();
setInterval(load, 5000); // родитель видит, что ребёнок подключился
