// Сайт: отдаёт страницы и проксирует API. OWNER_TOKEN живёт только здесь, браузер его не видит.
// Магазин мамы только после входа родителя; панель ребёнка (мандат, подтверждение, журнал) после входа ребёнка.
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import qrcode from 'qrcode-generator';
import { openAccounts, type Role } from './accounts.ts';
import { inspectPhoto, type Inspection } from './inspect.ts';

type Options = { agentUrl: string; controlUrl: string; shopsUrl: string; ownerToken: string; dbPath: string; gemini?: { key: string; model: string } };

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
};
const PUBLIC = new URL('public/', import.meta.url);
// Список файлов читается один раз: путь из запроса никогда не попадает в файловую систему.
const FILES = new Map(readdirSync(PUBLIC).map((name) => [name, readFileSync(new URL(name, PUBLIC))]));
const PAGES: Record<string, string> = { '/': 'index.html', '/child': 'child.html', '/login': 'login.html', '/profile': 'profile.html', '/child/profile': 'profile.html' };
const PRIVATE: Record<string, Role> = { '/': 'parent', '/child': 'child', '/profile': 'parent', '/child/profile': 'child' };
const ID = /^[A-Za-z0-9_-]{1,64}$/;
// QR для Solana Pay: кошелёк в телефоне (Phantom, Solflare) сканирует его с экрана панели.
const qr = (text: string) => {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  return q.createDataURL(5, 4);
};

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

export function createWeb({ agentUrl, controlUrl, shopsUrl, ownerToken, dbPath, gemini }: Options) {
  if (!ownerToken) throw new Error('Нужен OWNER_TOKEN');
  const accounts = openAccounts(dbPath);
  // shortcut: сессии в памяти, после перезапуска войти заново
  const sessions = new Map<string, Role>();
  // У каждой роли своя cookie: на демо магазин мамы и панель ребёнка открыты в одном браузере.
  const sidOf = (req: IncomingMessage, role: Role) => new RegExp(`(?:^|;\\s*)sid_${role}=([A-Za-z0-9_-]+)`).exec(req.headers.cookie ?? '')?.[1] ?? '';
  const is = (req: IncomingMessage, role: Role) => sessions.get(sidOf(req, role)) === role;
  const cookie = (role: Role, value: string, age: number) => `sid_${role}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}`;
  const credentials = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    try { return JSON.parse(await readBody(req)) ?? {}; } catch { return {}; }
  };
  const signIn = (role: Role) => {
    const sid = randomBytes(24).toString('base64url');
    sessions.set(sid, role);
    return { 'set-cookie': cookie(role, sid, 86400) };
  };
  // shortcut: задержка замедляет перебор, но не параллельные запросы; перед выходом в интернет нужен лимит по IP.
  const slowDown = () => new Promise((r) => setTimeout(r, 500));
  // Заключение Gemini по фото жалобы. shortcut: кэш в памяти, после перезапуска фото проверяется заново.
  const inspections = new Map<string, Promise<Inspection | null>>();
  const inspect = (purchaseId: string, file: any): Promise<Inspection | null> => {
    if (!gemini?.key || !file?.dispute?.photo) return Promise.resolve(null);
    if (!inspections.has(purchaseId)) {
      inspections.set(purchaseId, inspectPhoto({
        ...gemini, photo: file.dispute.photo, product: file.purchase.product.name, kind: file.dispute.kind, note: file.dispute.note,
      }).catch((e) => { inspections.delete(purchaseId); console.error(e); return null; })); // ошибку не кэшируем: следующий показ спросит снова
    }
    return inspections.get(purchaseId)!;
  };

  const server = createServer(async (req, res) => {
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
    // Ответ control с токеном ребёнка, который сайт разбирает сам (браузеру отдаёт только часть).
    const fromControl = async (path: string) => {
      const r = await fetch(`${controlUrl}${path}`, { headers: { authorization: `Bearer ${ownerToken}` }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
      if (!r.ok) throw new Error(`control ${r.status}`);
      return r.json();
    };

    try {
      const url = new URL(req.url ?? '/', 'http://web');
      const path = url.pathname;
      if (req.method === 'GET' && PRIVATE[path] && !is(req, PRIVATE[path])) {
        return void send(302, '', 'text/plain', { location: `/login?role=${PRIVATE[path]}` });
      }
      const file = PAGES[path] ?? (path.startsWith('/assets/') ? path.slice('/assets/'.length) : '');
      if (req.method === 'GET' && FILES.has(file)) {
        return void send(200, FILES.get(file)!, TYPES[extname(file)] ?? 'application/octet-stream', {
          'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'",
        });
      }
      if (!path.startsWith('/api/')) throw new HttpError(404, 'not_found');
      // Только JSON: чужая страница не отправит такой запрос без CORS-проверки (защита от CSRF вместе с SameSite).
      if (req.method !== 'GET' && !req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'json_only');

      if (req.method === 'POST' && path === '/api/register') {
        const data = await credentials(req);
        const error = await accounts.register(data);
        if (error) {
          if (error === 'bad_code') await slowDown();
          throw new HttpError(400, error);
        }
        return void json(200, { role: data.role }, signIn(data.role as Role));
      }
      if (req.method === 'POST' && path === '/api/login') {
        const data = await credentials(req);
        const role = await accounts.login(data.login, data.password);
        if (!role) {
          await slowDown();
          throw new HttpError(401, 'wrong_password');
        }
        return void json(200, { role }, signIn(role));
      }
      if (req.method === 'POST' && path === '/api/logout') {
        const role: Role = (await credentials(req)).role === 'child' ? 'child' : 'parent';
        sessions.delete(sidOf(req, role));
        return void json(200, { ok: true }, { 'set-cookie': cookie(role, '', 0) });
      }
      const me = path.match(/^\/api\/me\/(parent|child)$/);
      if (req.method === 'GET' && me) {
        if (!is(req, me[1] as Role)) throw new HttpError(401, 'login_required');
        return void json(200, accounts.profile(me[1] as Role));
      }

      // Маршруты магазина: только вошедший родитель.
      const shopRoute = /^\/api\/(chat|products|limits|orders)(\/|$)/.test(path);
      if (shopRoute && !is(req, 'parent')) throw new HttpError(401, 'login_required');

      const chat = path.match(/^\/api\/chat\/([A-Za-z0-9_-]{1,64})\/messages$/);
      if (req.method === 'GET' && chat) return void await forward(`${agentUrl}/chat/${chat[1]}/messages${url.search}`, 'GET');
      if (req.method === 'POST' && path === '/api/chat') return void await forward(`${agentUrl}/chat`, 'POST', await readBody(req));
      // Витрина мамы: каталог открыт, из мандата только лимиты для подписей на ценниках, без истории покупок.
      if (req.method === 'GET' && path === '/api/products') return void await forward(`${shopsUrl}/products${url.search}`, 'GET');
      if (req.method === 'GET' && path === '/api/limits') {
        const m = await fromControl('/mandate');
        if (!m) return void json(200, { mandate: false });
        return void json(200, { mandate: true, budget: m.budget, remaining: Math.max(0, m.budget - m.spent), categories: m.categories, validUntil: m.validUntil });
      }

      // Заказы мамы: номер и товары (название, количество, статус, этап доставки), без сумм, подписей и журнала.
      // Покупки одного сообщения control держит под одним orderNo; показываем последние 6 заказов.
      if (req.method === 'GET' && path === '/api/orders') {
        const paid = ((await fromControl('/purchases')).purchases ?? []).filter((p: any) => ['paid', 'refunding', 'refunded'].includes(p.status));
        const groups = new Map<string, any[]>();
        for (const p of paid.reverse()) {
          const key = p.orderNo == null ? `p:${p.purchaseId}` : String(p.orderNo);
          if (!groups.has(key) && groups.size >= 6) continue;
          (groups.get(key) ?? groups.set(key, []).get(key)!).unshift(p);
        }
        // Этап знает только магазин; если он не ответил, заказ показываем без шкалы.
        const stageOf = async (p: any) => {
          if (p.status !== 'paid') return null;
          const r = await fetch(`${shopsUrl}/orders/${encodeURIComponent(p.purchaseId)}`, { signal: AbortSignal.timeout(5_000), redirect: 'error' }).catch(() => null);
          return r?.ok ? ((await r.json()).stage ?? null) : null;
        };
        const orders = await Promise.all([...groups.values()].map(async (items) => ({
          number: items[0].orderNo ?? null,
          items: await Promise.all(items.map(async (p: any) => ({
            purchaseId: p.purchaseId, name: p.product.name, quantity: p.quantity, status: p.status, dispute: p.dispute?.status ?? null, stage: await stageOf(p),
            ...(p.dispute?.shopReason && { shopReason: p.dispute.shopReason }),
          }))),
        })));
        return void json(200, { orders });
      }
      // Жалобу открывает мама, но денег не двигает: возврат одобряет ребёнок.
      const problem = path.match(/^\/api\/orders\/([A-Za-z0-9_-]{1,64})\/problem$/);
      if (req.method === 'POST' && problem) {
        const r = await fetch(`${controlUrl}/purchases/${problem[1]}/dispute`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
          body: await readBody(req, 300_000), signal: AbortSignal.timeout(10_000), redirect: 'error',
        });
        // Фото проверяем сразу, чтобы к открытию досье у плательщика заключение уже было.
        if (r.ok && gemini) fromControl(`/purchases/${problem[1]}/dossier`).then((file) => inspect(problem[1], file)).catch(() => {});
        return void json(r.status, r.ok ? { ok: true } : await r.json()); // саму покупку маме не отдаём
      }

      // Дальше только ребёнок.
      if (!is(req, 'child')) throw new HttpError(401, 'login_required');
      if (req.method === 'GET' && path === '/api/agent-key') return void await forward(`${agentUrl}/key`, 'GET');
      if (req.method === 'GET' && ['/api/mandate', '/api/purchases', '/api/events'].includes(path)) {
        return void await forward(`${controlUrl}${path.slice(4)}${url.search}`, 'GET', undefined, ownerToken);
      }
      const dossier = path.match(/^\/api\/purchases\/([A-Za-z0-9_-]{1,64})\/dossier$/);
      if (req.method === 'GET' && dossier) {
        const file = await fromControl(`/purchases/${dossier[1]}/dossier`);
        return void json(200, { ...file, inspection: await inspect(dossier[1], file) });
      }
      if (req.method === 'GET' && path === '/api/balance') return void await forward(`${controlUrl}/balance`, 'GET', undefined, ownerToken);
      // Запросы агента на пополнение: QR рисует сервер, страница получает готовую картинку.
      if (req.method === 'GET' && path === '/api/topups') {
        const topups = ((await fromControl('/topups')).topups ?? []).slice(0, 5).map((t: any) => ({
          reference: t.reference, amount: t.amount, usdc: t.usdc, status: t.status, signature: t.signature, url: t.url,
          qr: t.status === 'pending' && String(t.url).startsWith('solana:') ? qr(t.url) : null,
        }));
        return void json(200, { topups });
      }
      if (req.method === 'PUT' && path === '/api/mandate') return void await forward(`${controlUrl}/mandate`, 'PUT', await readBody(req), ownerToken);
      // К претензии сайт прикладывает заключение о фото: по нему решает магазин. Подпись ребёнка идёт как есть.
      const claim = path.match(/^\/api\/purchases\/([A-Za-z0-9_-]{1,64})\/claim$/);
      if (req.method === 'POST' && claim) {
        let approval: unknown = null;
        try { approval = JSON.parse(await readBody(req)).approval; } catch {}
        const inspection = gemini ? await inspect(claim[1], await fromControl(`/purchases/${claim[1]}/dossier`)) : null;
        return void await forward(`${controlUrl}/purchases/${claim[1]}/claim`, 'POST', JSON.stringify({ approval, evidence: { inspection } }), ownerToken);
      }
      const decide = path.match(/^\/api\/purchases\/([^/]+)\/(confirm|reject|dispute-decline)$/);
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
  return server.on('close', () => accounts.close());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  createWeb({
    agentUrl: env.AGENT_URL ?? 'http://localhost:4002', controlUrl: env.CONTROL_URL ?? 'http://localhost:4003', shopsUrl: env.SHOPS_URL ?? 'http://localhost:4001',
    ownerToken: env.OWNER_TOKEN ?? '', dbPath: env.WEB_DB ?? fileURLToPath(new URL('web.db', import.meta.url)),
    gemini: env.GEMINI_API_KEY ? { key: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || 'gemini-flash-latest' } : undefined,
  }).listen(Number(env.WEB_PORT) || 3000, env.WEB_HOST ?? '127.0.0.1', () => console.log('web: http://localhost:3000'));
}
