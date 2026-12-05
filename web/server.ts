// Сайт: отдаёт страницы и проксирует API. OWNER_TOKEN живёт только здесь, браузер его не видит.
// Мама пишет в чат без входа; панель ребёнка (мандат, подтверждение, журнал) только после пароля.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';

type Options = { agentUrl: string; controlUrl: string; shopsUrl: string; ownerToken: string; childPassword: string };

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
};
const PUBLIC = new URL('public/', import.meta.url);
// Список файлов читается один раз: путь из запроса никогда не попадает в файловую систему.
const FILES = new Map(readdirSync(PUBLIC).map((name) => [name, readFileSync(new URL(name, PUBLIC))]));
const PAGES: Record<string, string> = { '/': 'index.html', '/child': 'child.html' };
const ID = /^[A-Za-z0-9_-]{1,64}$/;

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

async function readBody(req: IncomingMessage, limit = 10_000): Promise<string> {
  let text = '';
  for await (const chunk of req.setEncoding('utf8')) {
    text += chunk;
    if (text.length > limit) throw new HttpError(413, 'too_large');
  }
  return text;
}

export function createWeb({ agentUrl, controlUrl, shopsUrl, ownerToken, childPassword }: Options) {
  if (!ownerToken || !childPassword) throw new Error('Нужны OWNER_TOKEN и CHILD_PASSWORD');
  const sessions = new Set<string>(); // shortcut: сессии ребёнка в памяти, после перезапуска войти заново
  const same = (a: string, b: string) => {
    const [x, y] = [Buffer.from(a), Buffer.from(b)];
    return x.length === y.length && timingSafeEqual(x, y);
  };
  const isChild = (req: IncomingMessage) => {
    const sid = /(?:^|;\s*)sid=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1];
    return !!sid && sessions.has(sid);
  };

  return createServer(async (req, res) => {
    const send = (status: number, body: string | Buffer, type = 'application/json; charset=utf-8', headers: Record<string, string> = {}) =>
      res.writeHead(status, { 'content-type': type, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...headers }).end(body);
    const json = (status: number, data: unknown, headers: Record<string, string> = {}) => send(status, JSON.stringify(data), undefined, headers);
    // Передаём ответ сервиса как есть: коды ошибок control понятны странице.
    const forward = async (url: string, method: string, body?: string, token?: string) => {
      const r = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
        body, signal: AbortSignal.timeout(60_000), redirect: 'error',
      });
      send(r.status, await r.text());
    };

    try {
      const url = new URL(req.url ?? '/', 'http://web');
      const path = url.pathname;
      const file = PAGES[path] ?? (path.startsWith('/assets/') ? path.slice('/assets/'.length) : '');
      if (req.method === 'GET' && FILES.has(file)) {
        return void send(200, FILES.get(file)!, TYPES[extname(file)] ?? 'application/octet-stream', {
          'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'",
        });
      }
      if (!path.startsWith('/api/')) throw new HttpError(404, 'not_found');
      // Только JSON: чужая страница не отправит такой запрос без CORS-проверки (защита от CSRF вместе с SameSite).
      if (req.method !== 'GET' && !req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'json_only');

      const chat = path.match(/^\/api\/chat\/([A-Za-z0-9_-]{1,64})\/messages$/);
      if (req.method === 'GET' && chat) return void await forward(`${agentUrl}/chat/${chat[1]}/messages${url.search}`, 'GET');
      if (req.method === 'POST' && path === '/api/chat') return void await forward(`${agentUrl}/chat`, 'POST', await readBody(req));
      // Витрина мамы: каталог открыт, из мандата только лимиты для подписей на ценниках, без истории покупок.
      if (req.method === 'GET' && path === '/api/products') return void await forward(`${shopsUrl}/products${url.search}`, 'GET');
      if (req.method === 'GET' && path === '/api/limits') {
        const r = await fetch(`${controlUrl}/mandate`, { headers: { authorization: `Bearer ${ownerToken}` }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
        if (!r.ok) throw new Error(`control ${r.status}`);
        const m = await r.json();
        if (!m) return void json(200, { mandate: false });
        return void json(200, { mandate: true, budget: m.budget, perPurchaseLimit: m.perPurchaseLimit, remaining: Math.max(0, m.budget - m.spent), categories: m.categories, validUntil: m.validUntil });
      }

      // Заказы мамы без входа: только название, количество и статус, без сумм, подписей и журнала.
      if (req.method === 'GET' && path === '/api/orders') {
        const r = await fetch(`${controlUrl}/purchases`, { headers: { authorization: `Bearer ${ownerToken}` }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
        if (!r.ok) throw new Error(`control ${r.status}`);
        const orders = ((await r.json()).purchases ?? []).filter((p: any) => ['paid', 'refunding', 'refunded'].includes(p.status))
          .slice(-6).reverse().map((p: any) => ({ purchaseId: p.purchaseId, name: p.product.name, quantity: p.quantity, status: p.status, dispute: p.dispute?.status ?? null }));
        return void json(200, { orders });
      }
      // Жалоба открывается без входа, но денег не двигает: возврат одобряет ребёнок.
      const problem = path.match(/^\/api\/orders\/([A-Za-z0-9_-]{1,64})\/problem$/);
      if (req.method === 'POST' && problem) {
        const r = await fetch(`${controlUrl}/purchases/${problem[1]}/dispute`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
          body: await readBody(req, 300_000), signal: AbortSignal.timeout(10_000), redirect: 'error',
        });
        return void json(r.status, r.ok ? { ok: true } : await r.json()); // саму покупку без входа не отдаём
      }

      if (req.method === 'POST' && path === '/api/login') {
        let password = '';
        try { password = String(JSON.parse(await readBody(req)).password ?? ''); } catch {}
        if (!same(password, childPassword)) {
          await new Promise((r) => setTimeout(r, 500)); // замедляем перебор пароля
          throw new HttpError(401, 'wrong_password');
        }
        const sid = randomBytes(24).toString('base64url');
        sessions.add(sid);
        return void json(200, { ok: true }, { 'set-cookie': `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400` });
      }

      // Дальше только ребёнок.
      if (!isChild(req)) throw new HttpError(401, 'login_required');
      if (req.method === 'GET' && path === '/api/session') return void json(200, { ok: true });
      if (req.method === 'GET' && path === '/api/agent-key') return void await forward(`${agentUrl}/key`, 'GET');
      if (req.method === 'GET' && ['/api/mandate', '/api/purchases', '/api/events'].includes(path)) {
        return void await forward(`${controlUrl}${path.slice(4)}${url.search}`, 'GET', undefined, ownerToken);
      }
      const dossier = path.match(/^\/api\/purchases\/([A-Za-z0-9_-]{1,64})\/dossier$/);
      if (req.method === 'GET' && dossier) return void await forward(`${controlUrl}/purchases/${dossier[1]}/dossier`, 'GET', undefined, ownerToken);
      if (req.method === 'PUT' && path === '/api/mandate') return void await forward(`${controlUrl}/mandate`, 'PUT', await readBody(req), ownerToken);
      const decide = path.match(/^\/api\/purchases\/([^/]+)\/(confirm|reject|refund|dispute-decline)$/);
      if (req.method === 'POST' && decide && ID.test(decide[1])) {
        return void await forward(`${controlUrl}/purchases/${decide[1]}/${decide[2]}`, 'POST', await readBody(req), ownerToken);
      }
      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError) return void json(e.status, { error: { code: e.code, message: e.code } });
      console.error(e);
      json(502, { error: { code: 'upstream_error', message: 'upstream_error' } });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  createWeb({
    agentUrl: env.AGENT_URL ?? 'http://localhost:4002', controlUrl: env.CONTROL_URL ?? 'http://localhost:4003', shopsUrl: env.SHOPS_URL ?? 'http://localhost:4001',
    ownerToken: env.OWNER_TOKEN ?? '', childPassword: env.CHILD_PASSWORD ?? '',
  }).listen(Number(env.WEB_PORT) || 3000, env.WEB_HOST ?? '127.0.0.1', () => console.log('web: http://localhost:3000'));
}
