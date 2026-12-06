import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createWeb } from './server.ts';

const listen = async (server: Server) => {
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(null)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

// Поддельные agent и control: запоминают, что к ним пришло.
async function setup() {
  const seen: { url: string; method: string; auth?: string; body?: string }[] = [];
  const upstream = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    seen.push({ url: req.url!, method: req.method!, auth: req.headers.authorization, body: text });
    const body = req.url === '/mandate'
      ? { budget: 30000, spent: 5000, categories: ['grocery'], validUntil: '2026-12-31', signature: 'jws', ownerKey: {} }
      : req.url === '/topups'
        ? { topups: [{ reference: 'Ref1', amount: 2700, usdc: 10_000_000, status: 'pending', url: 'solana:Abc?amount=10&reference=Ref1' }, { reference: 'Ref0', status: 'credited', url: 'solana:x', signature: 'Sig0' }] }
        : req.url === '/purchases'
          ? { purchases: [
            { purchaseId: 'p-1', orderNo: 4, status: 'refunded', quantity: 1, total: 520, product: { name: 'ბრინჯი' }, dispute: null },
            { purchaseId: 'p-2', orderNo: 5, status: 'paid', quantity: 2, total: 900, product: { name: 'რძე' }, dispute: null },
            { purchaseId: 'p-3', orderNo: 5, status: 'rejected', quantity: 1, total: 22000, product: { name: 'ყურსასმენი' }, dispute: null },
            { purchaseId: 'p-4', orderNo: 5, status: 'paid', quantity: 1, total: 590, product: { name: 'წიწიბურა' }, dispute: null },
          ] }
          : req.url === '/orders/p-2' ? { orderId: 'o-p-2', stage: 'packed' } : { ok: true };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  const up = await listen(upstream);
  const web = createWeb({ agentUrl: up, controlUrl: up, shopsUrl: up, ownerToken: 'owner-secret', dbPath: ':memory:' });
  const url = await listen(web);
  const call = (path: string, init: RequestInit = {}) => fetch(url + path, init);
  const json = (method: string, body: unknown, cookie = '') =>
    ({ method, headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
  // Регистрация возвращает cookie сессии; код родителя нужен ребёнку.
  const register = async (role: string, login: string, code?: string) => {
    const res = await call('/api/register', json('POST', { role, login, password: 'password-1', code }));
    return { res, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' };
  };
  const family = async () => {
    const parent = (await register('parent', 'mom')).cookie;
    const { code } = await (await call('/api/me/parent', { headers: { cookie: parent } })).json() as any;
    const child = (await register('child', 'kid', code)).cookie;
    return { parent, child, code };
  };
  return { seen, call, json, register, family, close: () => { web.close(); upstream.close(); } };
}

test('ребёнок связывается с родителем только по коду; в семье по одному аккаунту', async () => {
  const { call, json, register, close } = await setup();
  try {
    const error = async (p: Promise<{ res: Response }>) => ((await (await p).res.json()) as any).error?.code;
    assert.equal(await error(register('child', 'kid', 'AAAAAAAA')), 'bad_code'); // родителя ещё нет
    assert.equal(await error(register('child', 'kid')), 'bad_code');
    const mom = await register('parent', 'Mom');
    assert.match(mom.res.headers.get('set-cookie')!, /^sid_parent=[^;]+; HttpOnly; SameSite=Strict/);
    const me = async (role: string, cookie: string) => await (await call(`/api/me/${role}`, { headers: { cookie } })).json() as any;
    const before = await me('parent', mom.cookie);
    assert.match(before.code, /^[A-Z2-9]{8}$/);
    assert.equal(before.child, null);
    assert.equal(await error(register('parent', 'other')), 'parent_exists');
    assert.equal(await error(register('child', 'kid', 'WRONG234')), 'bad_code');
    assert.equal(await error(register('child', 'mom', before.code)), 'login_taken');
    const kid = await register('child', 'kid', before.code.toLowerCase());
    assert.equal(kid.res.status, 200);
    assert.deepEqual(await me('child', kid.cookie), { login: 'kid', parent: 'mom' });
    assert.equal((await me('parent', mom.cookie)).child, 'kid');
    assert.equal(await error(register('child', 'kid2', before.code)), 'child_exists');

    assert.equal((await call('/api/login', json('POST', { login: 'kid', password: 'password-2' }))).status, 401);
    assert.equal((await call('/api/login', json('POST', { login: 'nobody', password: 'password-1' }))).status, 401);
    const login = await call('/api/login', json('POST', { login: ' MOM ', password: 'password-1' }));
    assert.deepEqual(await login.json(), { role: 'parent' });
    await call('/api/logout', json('POST', { role: 'child' }, kid.cookie));
    assert.equal((await call('/api/me/child', { headers: { cookie: kid.cookie } })).status, 401);
  } finally { close(); }
});

test('слабый пароль и плохой логин не принимаются', async () => {
  const { call, json, close } = await setup();
  try {
    for (const body of [{ role: 'parent', login: 'mom', password: 'short' }, { role: 'parent', login: 'a b', password: 'password-1' }, { role: 'admin', login: 'mom', password: 'password-1' }]) {
      assert.equal((await call('/api/register', json('POST', body))).status, 400);
    }
  } finally { close(); }
});

test('без входа всё закрыто; мама не попадает в панель ребёнка; чат не получает токен ребёнка', async () => {
  const { seen, call, json, family, close } = await setup();
  try {
    for (const path of ['/api/mandate', '/api/products', '/api/limits', '/api/orders', '/api/chat/s/messages']) assert.equal((await call(path)).status, 401);
    assert.equal((await call('/api/chat', json('POST', {}))).status, 401);
    const { parent, child } = await family();
    assert.equal((await call('/api/mandate', { headers: { cookie: parent } })).status, 401);
    assert.equal((await call('/api/mandate', { headers: { cookie: parent.replace('sid_parent', 'sid_child') } })).status, 401);
    assert.equal((await call('/api/purchases/x/confirm', json('POST', {}, parent))).status, 401);
    assert.equal((await call('/api/products', { headers: { cookie: child } })).status, 401);
    assert.equal((await call('/api/chat', json('POST', { sessionId: 's', message: 'm' }, parent))).status, 200);
    assert.equal((await call('/api/chat/s/messages?after=2', { headers: { cookie: parent } })).status, 200);
    assert.deepEqual(seen.map((s) => [s.method, s.url, s.auth]), [['POST', '/chat', undefined], ['GET', '/chat/s/messages?after=2', undefined]]);
  } finally { close(); }
});

test('после входа запросы идут в control с токеном ребёнка, а браузер его не видит', async () => {
  const { seen, call, json, family, close } = await setup();
  try {
    const sid = (await family()).child;
    const res = await call('/api/events?after=3', { headers: { cookie: sid } });
    assert.doesNotMatch(await res.text(), /owner-secret/);
    await call('/api/purchases/p-1/confirm', json('POST', { confirmation: 'x.y.z' }, sid));
    await call('/api/mandate', json('PUT', { budget: 1 }, sid));
    await call('/api/agent-key', { headers: { cookie: sid } });
    assert.equal((await call('/api/agent-key')).status, 401);
    assert.deepEqual(seen.map((s) => [s.method, s.url, s.auth]), [
      ['GET', '/events?after=3', 'Bearer owner-secret'],
      ['POST', '/purchases/p-1/confirm', 'Bearer owner-secret'],
      ['PUT', '/mandate', 'Bearer owner-secret'],
      ['GET', '/key', undefined],
    ]);
  } finally { close(); }
});

test('витрина мамы: каталог и только лимиты из мандата', async () => {
  const { seen, call, family, close } = await setup();
  try {
    const init = { headers: { cookie: (await family()).parent } };
    assert.equal((await call('/api/products?q=x', init)).status, 200);
    assert.deepEqual(await (await call('/api/limits', init)).json(),
      { mandate: true, budget: 30000, remaining: 25000, categories: ['grocery'], validUntil: '2026-12-31' });
    assert.deepEqual(seen.map((s) => [s.method, s.url, s.auth]), [['GET', '/products?q=x', undefined], ['GET', '/mandate', 'Bearer owner-secret']]);
  } finally { close(); }
});

test('претензию ребёнка сайт отправляет в control с подписью и заключением о фото', async () => {
  const { seen, call, json, family, close } = await setup();
  try {
    const { child } = await family();
    assert.equal((await call('/api/purchases/p-1/claim', json('POST', { approval: 'jws', extra: 1 }, child))).status, 200);
    const sent = seen.find((s) => s.url === '/purchases/p-1/claim')!;
    assert.deepEqual([sent.auth, JSON.parse(sent.body!)], ['Bearer owner-secret', { approval: 'jws', evidence: { inspection: null } }]);
  } finally { close(); }
});

test('жалобу открывает мама, но досье и возврат только ребёнку; заказы без сумм', async () => {
  const { seen, call, json, family, close } = await setup();
  try {
    const { parent } = await family();
    assert.equal((await call('/api/orders/p-1/problem', json('POST', {}))).status, 401);
    const res = await call('/api/orders/p-1/problem', json('POST', { kind: 'damaged' }, parent));
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal((await call('/api/purchases/p-1/dossier', { headers: { cookie: parent } })).status, 401);
    assert.equal((await call('/api/purchases/p-1/claim', json('POST', {}, parent))).status, 401);
    assert.deepEqual(seen.map((s) => [s.method, s.url]), [['POST', '/purchases/p-1/dispute']]);
    assert.deepEqual(await (await call('/api/orders', { headers: { cookie: parent } })).json(), { orders: [
      { number: 5, items: [
        { purchaseId: 'p-2', name: 'რძე', quantity: 2, status: 'paid', dispute: null, stage: 'packed' },
        { purchaseId: 'p-4', name: 'წიწიბურა', quantity: 1, status: 'paid', dispute: null, stage: null },
      ] },
      { number: 4, items: [{ purchaseId: 'p-1', name: 'ბრინჯი', quantity: 1, status: 'refunded', dispute: null, stage: null }] },
    ] });
  } finally { close(); }
});

test('POST без JSON отклоняется (CSRF), файлы только из списка', async () => {
  const { call, family, close } = await setup();
  try {
    assert.equal((await call('/api/chat', { method: 'POST', body: 'x', headers: { 'content-type': 'text/plain' } })).status, 415);
    assert.equal((await call('/', { redirect: 'manual' })).headers.get('location'), '/login?role=parent');
    assert.equal((await call('/child', { redirect: 'manual' })).headers.get('location'), '/login?role=child');
    assert.match((await call('/login')).headers.get('content-type')!, /text\/html/);
    const { parent, child } = await family();
    assert.equal((await call('/', { headers: { cookie: parent } })).status, 200);
    assert.equal((await call('/child', { headers: { cookie: child } })).status, 200);
    assert.equal((await call('/profile', { redirect: 'manual', headers: { cookie: child } })).status, 302);
    assert.equal((await call('/child/profile', { redirect: 'manual', headers: { cookie: parent } })).status, 302);
    assert.equal((await call('/profile', { headers: { cookie: parent } })).status, 200);
    assert.equal((await call('/child/profile', { headers: { cookie: child } })).status, 200);
    assert.equal((await call('/assets/style.css')).status, 200);
    assert.equal((await call('/assets/..%2Fserver.ts')).status, 404);
    assert.equal((await call('/assets/../server.ts')).status, 404);
  } finally { close(); }
});

test('пополнение: запросы и баланс видит только ребёнок, QR только у неоплаченного', async () => {
  const { call, family, seen, close } = await setup();
  const { parent, child } = await family();
  assert.equal((await call('/api/topups', { headers: { cookie: parent } })).status, 401);
  const { topups } = await (await call('/api/topups', { headers: { cookie: child } })).json() as any;
  assert.match(topups[0].qr, /^data:image\/gif;base64,/);
  assert.equal(topups[1].qr, null);
  assert.equal((await call('/api/balance', { headers: { cookie: child } })).status, 200);
  assert.ok(seen.some((s) => s.url === '/balance' && s.auth === 'Bearer owner-secret'));
  close();
});
