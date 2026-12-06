// HTTP-обёртка над control.ts. Запуск: npm start (из папки control).
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { fileURLToPath } from 'node:url';
import { ApiError, createControl, type Deps } from './control.ts';
import { asPublicJwk, type PublicJwk } from './jws.ts';
import { ADDRESS } from '../payment/solana.ts';

export type Tokens = { owner: string; agent: string; shop: string; internal: string };

async function call(url: string, token?: string, body?: unknown): Promise<any> {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
    redirect: 'error', // токен не должен уйти по чужому адресу
  });
  if (res.status === 404 && !body) return null;
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

export function httpDeps(shopsUrl: string, paymentUrl: string, internalToken: string): Deps {
  let paymentKey: PublicJwk | null = null; // ключ payment не меняется, читаем один раз
  return {
    getProduct: (shopId, productId) => call(`${shopsUrl}/products/${shopId}/${productId}`),
    createOrder: ({ purchaseId, shopId, productId, quantity }) =>
      call(`${shopsUrl}/orders`, undefined, { purchaseId, shopId, productId, quantity }),
    pay: async (payment) => {
      const { status, receipt } = await call(`${paymentUrl}/payments`, internalToken, payment);
      return { status, receipt };
    },
    refund: async (id) => {
      const { status, receipt } = await call(`${paymentUrl}/payments/${id}/refund`, internalToken, {});
      return { status, receipt };
    },
    paymentKey: async () => (paymentKey ??= asPublicJwk((await call(`${paymentUrl}/jwks`, internalToken))?.keys?.[0])),
    wallet: (path, body) => call(`${paymentUrl}${path}`, internalToken, body),
    // Ключ магазинов не кешируем: мок-магазин создаёт новый при каждом запуске.
    shopKey: async () => asPublicJwk((await call(`${shopsUrl}/jwks`))?.keys?.[0]),
    claim: ({ purchaseId, kind, note, approval, evidence }) => call(`${shopsUrl}/claims`, undefined, { purchaseId, kind, note, approval, evidence }),
  };
}

async function readJson(req: IncomingMessage, limit = 65_536): Promise<any> {
  let text = '';
  for await (const chunk of req.setEncoding('utf8')) {
    text += chunk;
    if (text.length > limit) throw new ApiError(413, 'too_large', 'Слишком большой запрос');
  }
  try { return JSON.parse(text || '{}'); } catch { throw new ApiError(400, 'bad_json', 'Тело запроса не JSON'); }
}

export function createApp(control: ReturnType<typeof createControl>, tokens: Tokens) {
  const values = Object.values(tokens);
  if (values.some((t) => !t) || new Set(values).size !== values.length) {
    throw new Error('Нужны четыре разных непустых токена: OWNER, AGENT, SHOP, INTERNAL');
  }
  const same = (a: string, b: string) => {
    const [x, y] = [Buffer.from(a), Buffer.from(b)];
    return x.length === y.length && timingSafeEqual(x, y);
  };

  return createServer(async (req, res) => {
    const send = (status: number, data: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    try {
      // CORS-заголовков нет: браузер сюда не ходит, только сервер сайта, агент, магазины и payment.
      const auth = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      const allow = (...who: (keyof Tokens)[]) => {
        if (!who.some((w) => same(auth, tokens[w]))) {
          throw new ApiError(401, 'unauthorized', 'Нет доступа');
        }
      };
      const url = new URL(req.url ?? '/', 'http://control');
      const [, a, b, c] = url.pathname.split('/');
      const route = `${req.method} ${url.pathname}`;

      if (route === 'GET /mandate') { allow('owner', 'agent'); return void send(200, control.mandate()); }
      if (route === 'PUT /mandate') { allow('owner'); return void send(200, control.setMandate(await readJson(req))); }
      if (route === 'POST /purchases') { allow('agent'); return void send(200, await control.purchase(await readJson(req))); }
      if (route === 'GET /purchases') { allow('owner', 'agent'); return void send(200, { purchases: control.list() }); }
      if (route === 'GET /events') {
        allow('owner', 'agent');
        return void send(200, { events: control.events(Number(url.searchParams.get('after')) || 0) });
      }
      if (route === 'POST /callbacks/shop') { allow('shop'); return void send(200, await control.shopCallback(await readJson(req))); }
      if (route === 'POST /callbacks/payment') { allow('internal'); return void send(200, await control.paymentCallback(await readJson(req))); }
      if (route === 'GET /balance') { allow('owner', 'agent'); return void send(200, await control.balance()); }
      if (route === 'GET /topups') { allow('owner', 'agent'); return void send(200, await control.topups()); }
      if (route === 'POST /topups') { allow('agent'); return void send(200, await control.requestTopup(await readJson(req))); }
      if (a === 'topups' && b && ADDRESS.test(b)) {
        if (req.method === 'GET' && !c) { allow('owner', 'agent'); return void send(200, await control.topup(b)); }
        if (req.method === 'POST' && c === 'confirm') { allow('agent'); return void send(200, await control.confirmTopup(b, await readJson(req))); }
      }
      if (a === 'purchases' && b) {
        if (req.method === 'GET' && !c) { allow('owner', 'agent'); return void send(200, control.get(b)); }
        if (req.method === 'POST' && c === 'confirm') { allow('owner'); return void send(200, await control.confirm(b, await readJson(req))); }
        if (req.method === 'POST' && c === 'reject') { allow('owner'); return void send(200, control.reject(b)); }
        if (req.method === 'POST' && c === 'dispute') { allow('owner'); return void send(200, control.openDispute(b, await readJson(req, 300_000))); }
        if (req.method === 'GET' && c === 'dossier') { allow('owner'); return void send(200, control.dossier(b)); }
        if (req.method === 'POST' && c === 'claim') { allow('owner'); return void send(200, await control.claimDispute(b, await readJson(req))); }
        if (req.method === 'POST' && c === 'dispute-decline') { allow('owner'); return void send(200, control.declineDispute(b)); }
      }
      throw new ApiError(404, 'not_found', 'Нет такого адреса');
    } catch (e) {
      if (e instanceof ApiError) return void send(e.status, { error: { code: e.code, message: e.message } });
      console.error(e);
      send(502, { error: { code: 'upstream_error', message: 'Сервис недоступен' } });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const tokens = { owner: env.OWNER_TOKEN ?? '', agent: env.AGENT_TOKEN ?? '', shop: env.SHOP_TOKEN ?? '', internal: env.INTERNAL_TOKEN ?? '' };
  const deps = httpDeps(env.SHOPS_URL ?? 'http://localhost:4001', env.PAYMENT_URL ?? 'http://localhost:4004', tokens.internal);
  const control = createControl(env.CONTROL_DB ?? fileURLToPath(new URL('control.db', import.meta.url)), deps);
  createApp(control, tokens)
    .listen(4003, '127.0.0.1', () => console.log('control: http://localhost:4003'));
}
