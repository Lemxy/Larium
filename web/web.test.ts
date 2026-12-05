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
  const seen: { url: string; method: string; auth?: string }[] = [];
  const upstream = createServer((req, res) => {
    seen.push({ url: req.url!, method: req.method!, auth: req.headers.authorization });
    const body = req.url === '/mandate'
      ? { budget: 30000, spent: 5000, perPurchaseLimit: 5000, categories: ['grocery'], validUntil: '2026-12-31', signature: 'jws', ownerKey: {} }
      : { ok: true };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  const up = await listen(upstream);
  const web = createWeb({ agentUrl: up, controlUrl: up, shopsUrl: up, ownerToken: 'owner-secret', childPassword: 'pw' });
  const url = await listen(web);
  const call = (path: string, init: RequestInit = {}) => fetch(url + path, init);
  const json = (method: string, body: unknown, cookie = '') =>
    ({ method, headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
  return { seen, call, json, close: () => { web.close(); upstream.close(); } };
}

test('без пароля панель ребёнка закрыта, мамин чат открыт и не получает токен ребёнка', async () => {
  const { seen, call, json, close } = await setup();
  try {
    assert.equal((await call('/api/mandate')).status, 401);
    assert.equal((await call('/api/purchases/x/confirm', json('POST', {}))).status, 401);
    assert.equal((await call('/api/login', json('POST', { password: 'wrong' }))).status, 401);
    assert.equal((await call('/api/chat', json('POST', { sessionId: 's', message: 'm' }))).status, 200);
    assert.equal((await call('/api/chat/s/messages?after=2')).status, 200);
    assert.deepEqual(seen.map((s) => [s.method, s.url, s.auth]), [['POST', '/chat', undefined], ['GET', '/chat/s/messages?after=2', undefined]]);
  } finally { close(); }
});

test('после входа запросы идут в control с токеном ребёнка, а браузер его не видит', async () => {
  const { seen, call, json, close } = await setup();
  try {
    const login = await call('/api/login', json('POST', { password: 'pw' }));
    const cookie = login.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    const sid = cookie.split(';')[0];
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

test('витрина мамы без входа: каталог и только лимиты из мандата', async () => {
  const { seen, call, close } = await setup();
  try {
    assert.equal((await call('/api/products?q=x')).status, 200);
    assert.deepEqual(await (await call('/api/limits')).json(),
      { mandate: true, budget: 30000, perPurchaseLimit: 5000, remaining: 25000, categories: ['grocery'], validUntil: '2026-12-31' });
    assert.deepEqual(seen.map((s) => [s.method, s.url, s.auth]), [['GET', '/products?q=x', undefined], ['GET', '/mandate', 'Bearer owner-secret']]);
  } finally { close(); }
});

test('жалоба мамы открыта без входа, но досье и возврат только ребёнку; заказы без сумм', async () => {
  const { seen, call, json, close } = await setup();
  try {
    const res = await call('/api/orders/p-1/problem', json('POST', { kind: 'damaged' }));
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal((await call('/api/purchases/p-1/dossier')).status, 401);
    assert.equal((await call('/api/purchases/p-1/refund', json('POST', {}))).status, 401);
    assert.deepEqual(seen.map((s) => [s.method, s.url]), [['POST', '/purchases/p-1/dispute']]);
    assert.deepEqual(await (await call('/api/orders')).json(), { orders: [] });
  } finally { close(); }
});

test('POST без JSON отклоняется (CSRF), файлы только из списка', async () => {
  const { call, close } = await setup();
  try {
    assert.equal((await call('/api/chat', { method: 'POST', body: 'x', headers: { 'content-type': 'text/plain' } })).status, 415);
    assert.equal((await call('/')).status, 200);
    assert.match((await call('/child')).headers.get('content-type')!, /text\/html/);
    assert.equal((await call('/assets/style.css')).status, 200);
    assert.equal((await call('/assets/..%2Fserver.ts')).status, 404);
    assert.equal((await call('/assets/../server.ts')).status, 404);
  } finally { close(); }
});
