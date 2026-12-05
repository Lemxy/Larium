// Вход и регистрация. Ребёнок регистрируется только с кодом родителя: так аккаунты связываются.
const ERRORS = {
  wrong_password: 'ლოგინი ან პაროლი არასწორია.', login_taken: 'ეს ლოგინი დაკავებულია.',
  parent_exists: 'მყიდველი უკვე დარეგისტრირებულია.', child_exists: 'ამ ოჯახში გადამხდელი უკვე დარეგისტრირებულია.',
  bad_code: 'კოდი არასწორია.', bad_login: 'შეამოწმეთ ლოგინი და პაროლი.', weak_password: 'შეამოწმეთ ლოგინი და პაროლი.',
};
const form = document.getElementById('auth');
const $ = (id) => document.getElementById(id);
let mode = 'login';

function render() {
  const register = mode === 'register';
  const child = register && form.role.value === 'child';
  for (const b of document.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  $('auth-title').textContent = register ? 'რეგისტრაცია' : 'შესვლა';
  $('auth-submit').textContent = register ? 'ანგარიშის შექმნა' : 'შესვლა';
  $('auth-lede').hidden = $('roles').hidden = !register;
  for (const n of form.querySelectorAll('.register-only')) n.hidden = !register;
  form.password.minLength = register ? 8 : 0;
  form.password.autocomplete = register ? 'new-password' : 'current-password';
  $('code-field').hidden = !child;
  form.code.required = child;
  $('auth-error').textContent = '';
}

for (const b of document.querySelectorAll('[data-mode]')) b.addEventListener('click', () => { mode = b.dataset.mode; render(); });
$('roles').addEventListener('change', render);
// Пришли с закрытой страницы ребёнка: роль уже выбрана.
if (new URLSearchParams(location.search).get('role') === 'child') form.role.value = 'child';
render();

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  $('auth-error').textContent = '';
  $('auth-submit').disabled = true;
  try {
    const body = { login: form.login.value, password: form.password.value, ...(mode === 'register' && { role: form.role.value, code: form.code.value }) };
    const res = await fetch(`/api/${mode}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    if (res.ok) return void location.assign(data.role === 'child' ? '/child' : '/');
    $('auth-error').textContent = ERRORS[data.error?.code] ?? 'ვერ გაიგზავნა. სცადეთ ხელახლა.';
  } catch {
    $('auth-error').textContent = 'ვერ გაიგზავნა. სცადეთ ხელახლა.';
  }
  $('auth-submit').disabled = false;
});
