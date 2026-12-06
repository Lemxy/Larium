// Чат-сервис агента. Запуск: npm start (из папки agent).
import { createHash, createPrivateKey, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { newSigningKey, publicJwk } from '../control/jws.ts';
import { calendar, CHECK_ORDERS, creditedText, describe, gel, runTurn, SYSTEM, topupText, type Llm, type Message, type Tool } from './loop.ts';

const env = process.env;
if (!env.DEEPSEEK_API_KEY || !env.AGENT_TOKEN) throw new Error('Нужны DEEPSEEK_API_KEY и AGENT_TOKEN');
const control = env.CONTROL_URL ?? 'http://localhost:4003';

// Вызов модели только здесь: чтобы сменить провайдера, меняется одна функция.
const llm: Llm = async (messages, tools) => {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.DEEPSEEK_API_KEY}`, 'content-type': 'application/json' },
      // Режим размышлений выключен: с ним DeepSeek требует возвращать reasoning_content в каждом шаге цикла.
      body: JSON.stringify({ model: env.DEEPSEEK_MODEL || 'deepseek-flash', thinking: { type: 'disabled' }, temperature: 0, messages, tools }),
      signal: AbortSignal.timeout(60_000),
    });
    if ([429, 500, 503].includes(res.status)) {
      await new Promise((r) => setTimeout(r, (Number(res.headers.get('retry-after')) || 3) * 1000));
      continue;
    }
    if (!res.ok) throw new Error(`DeepSeek ${res.status}: ${await res.text()}`);
    return ((await res.json()) as any).choices[0].message;
  }
  throw new Error('DeepSeek: сервис не отвечает');
};

// Ключ агента: им MCP-сервер подписывает закрытые мандаты. Ребёнок вписывает его публичную часть в cnf мандата,
// поэтому ключ постоянный и лежит в файле (в .gitignore).
const keyFile = env.AGENT_KEY_FILE ?? fileURLToPath(new URL('agent-key.pem', import.meta.url));
if (!existsSync(keyFile)) writeFileSync(keyFile, newSigningKey().export({ format: 'pem', type: 'pkcs8' }) as string, { mode: 0o600 });
const agentKeyPem = readFileSync(keyFile, 'utf8');
const agentJwk = publicJwk(createPrivateKey(agentKeyPem));

const mcp = new Client({ name: 'larium-agent', version: '0.1.0' });
await mcp.connect(new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('mcp.ts', import.meta.url))],
  env: { AGENT_TOKEN: env.AGENT_TOKEN, CONTROL_URL: control, SHOPS_URL: env.SHOPS_URL ?? 'http://localhost:4001', AGENT_SIGNING_KEY: agentKeyPem },
}));
const tools: Tool[] = (await mcp.listTools()).tools.map((t) => {
  const parameters: any = structuredClone(t.inputSchema);
  delete parameters.properties?.requestId; // модель его не видит, см. loop.ts
  parameters.required = parameters.required?.filter((k: string) => k !== 'requestId');
  return { type: 'function', function: { name: t.name, description: t.description, parameters } };
});
const callTool = async (name: string, args: any) => {
  const result: any = await mcp.callTool({ name, arguments: args });
  return result.content[0].text as string;
};

// shortcut: чаты в памяти, после перезапуска пропадают; перенести в SQLite, если понадобится.
type Session = {
  messages: { id: number; role: string; text: string; purchaseId?: string }[];
  history: Message[]; queue: Promise<unknown>; bought: Map<string, string>;
};
const sessions = new Map<string, Session>();
const watched = new Map<string, { sessionId: string; status: string }>();
// Пополнения, которых ждём: после оплаты ребёнком агент сам продолжает покупки, не прошедшие из-за баланса.
const topups = new Map<string, { sessionId: string; retry: any[]; since: number }>();

const session = (id: string) => {
  let s = sessions.get(id);
  if (!s) sessions.set(id, (s = { messages: [], history: [], queue: Promise.resolve(), bought: new Map() }));
  return s;
};
const say = (s: Session, role: string, text: string, purchaseId?: string) =>
  s.messages.push({ id: s.messages.length + 1, role, text, purchaseId });

async function turn(sessionId: string, text: string) {
  const s = session(sessionId);
  const history: Message[] = [...s.history, { role: 'user', content: text }];
  const earlier = [...s.bought].slice(-10).map(([id, name]) => `${id}: ${name}`).join('; ');
  const system = `${SYSTEM}\n${calendar()}${earlier ? `\nEarlier purchases (id: product): ${earlier}` : ''}`;
  try {
    let { reply, purchases, topups: asked } = await runTurn({
      llm, callTool, tools, turnId: randomUUID(),
      messages: [{ role: 'system', content: system }, ...history],
    });
    const short = purchases.filter((p) => p.status === 'failed' && p.reasonCode === 'insufficient_funds');
    // Если модель не попросила пополнение сама, просит код: иначе мама останется без покупки и без объяснения.
    if (short.length && !asked.length) {
      const total = short.reduce((sum, p) => sum + p.total, 0);
      try {
        const t = JSON.parse(await callTool('request_topup', { amount: Math.min(100_000, Math.ceil(total / 100) * 100) }));
        if (t.reference) {
          asked = [t];
          reply += `\n${topupText(t)}`;
        }
      } catch (e) {
        console.error('topup:', e); // ответ о покупках важнее: отдаём его без запроса на пополнение
      }
    }
    for (const t of asked) topups.set(t.reference, { sessionId, retry: short, since: Date.now() });
    for (const p of purchases) {
      watched.set(p.purchaseId, { sessionId, status: p.status });
      s.bought.set(p.purchaseId, p.product.name);
    }
    s.history = [...history, { role: 'assistant', content: reply }].slice(-6);
    say(s, 'agent', reply, purchases.length === 1 ? purchases[0].purchaseId : undefined);
  } catch (e) {
    console.error(e);
    say(s, 'agent', `ბოდიში, ტექნიკური შეცდომა მოხდა. ${CHECK_ORDERS}`);
  }
}
const enqueue = (id: string, job: () => Promise<unknown>) => {
  const s = session(id);
  s.queue = s.queue.then(job).catch((e) => console.error(e));
};

// Замену только предлагаем: ищем тот же первый корень названия, без покупки.
async function suggest(sessionId: string, p: any) {
  const { products } = JSON.parse(await callTool('search_products', { q: p.product.name.split(' ')[0] }));
  const best = products
    .filter((x: any) => x.inStock && x.category === p.product.category && !(x.shopId === p.shopId && x.productId === p.productId))
    .sort((a: any, b: any) => a.price - b.price)[0];
  const text = best ? `შემიძლია შემოგთავაზოთ: ${best.name}, ${gel(best.price)}. თუ გინდათ, მომწერეთ.` : 'შემცვლელი ვერ ვიპოვე.';
  const s = session(sessionId);
  s.history = [...s.history, { role: 'assistant', content: text }].slice(-6);
  say(s, 'agent', text);
}

// Статусы меняются и без чата (подтверждение, возврат): сообщаем готовыми фразами.
const NOTIFY = ['paid', 'failed', 'rejected', 'refunded'];
async function watch() {
  for (const [purchaseId, w] of watched) {
    const res = await fetch(`${control}/purchases/${purchaseId}`, { headers: { authorization: `Bearer ${env.AGENT_TOKEN}` } });
    if (!res.ok) continue;
    const p: any = await res.json();
    if (p.status === w.status || !NOTIFY.includes(p.status)) continue;
    w.status = p.status;
    say(session(w.sessionId), 'agent', describe(p), purchaseId);
    if (p.status === 'refunded' && p.reasonCode === 'out_of_stock') enqueue(w.sessionId, () => suggest(w.sessionId, p));
  }
}
// Агент сам проверяет Devnet (check_topup ищет транзакцию по reference), зачисление делает payment.
async function watchTopups() {
  for (const [reference, w] of topups) {
    // shortcut: неоплаченный запрос забываем через сутки, сам запрос в payment остаётся pending.
    if (Date.now() - w.since > 24 * 3600_000) { topups.delete(reference); continue; }
    const t = JSON.parse(await callTool('check_topup', { reference }));
    if (t.status !== 'credited' || !topups.delete(reference)) continue;
    const s = session(w.sessionId);
    say(s, 'agent', creditedText(t, w.retry.length > 0));
    for (const p of w.retry) {
      const again = JSON.parse(await callTool('request_purchase', {
        requestId: createHash('sha256').update(`${reference}:${p.shopId}:${p.productId}`).digest('hex').slice(0, 40),
        shopId: p.shopId, productId: p.productId, quantity: p.quantity, reason: p.reason ?? '', deliverBy: p.deliverBy ?? null,
        orderRef: p.orderRef ?? undefined,
      }));
      if (!again.purchaseId) { say(s, 'agent', `${p.product.name}: ვერ ვიყიდე. ${CHECK_ORDERS}`); continue; }
      watched.set(again.purchaseId, { sessionId: w.sessionId, status: again.status });
      s.bought.set(again.purchaseId, again.product.name);
      say(s, 'agent', describe(again), again.purchaseId);
    }
  }
}
const loop = async () => {
  await watch().catch((e) => console.error('watch:', String(e)));
  await watchTopups().catch((e) => console.error('topups:', String(e)));
  setTimeout(loop, 2000);
};
loop();

createServer(async (req, res) => {
  const send = (status: number, data: unknown) =>
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
  try {
    const url = new URL(req.url ?? '/', 'http://agent');
    if (req.method === 'GET' && url.pathname === '/key') return void send(200, { jwk: agentJwk });
    const match = url.pathname.match(/^\/chat\/([A-Za-z0-9_-]{1,64})\/messages$/);
    if (req.method === 'GET' && match) {
      const after = Number(url.searchParams.get('after')) || 0;
      return void send(200, { messages: sessions.get(match[1])?.messages.filter((m) => m.id > after) ?? [] });
    }
    // content-type обязателен: чужая страница не сможет отправить такой запрос без CORS-проверки.
    if (req.method === 'POST' && url.pathname === '/chat' && req.headers['content-type']?.startsWith('application/json')) {
      let text = '';
      for await (const chunk of req.setEncoding('utf8')) {
        text += chunk;
        if (text.length > 10_000) return void send(413, { error: { code: 'too_large', message: 'too_large' } });
      }
      let body: any;
      try { body = JSON.parse(text); } catch { body = null; }
      const { sessionId, message } = body ?? {};
      if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)
        || typeof message !== 'string' || !message.trim() || message.length > 1000) {
        return void send(400, { error: { code: 'bad_request', message: 'Нужны sessionId и message (до 1000 символов)' } });
      }
      say(session(sessionId), 'user', message);
      enqueue(sessionId, () => turn(sessionId, message));
      return void send(200, { ok: true });
    }
    send(404, { error: { code: 'not_found', message: 'not_found' } });
  } catch (e) {
    console.error(e);
    send(500, { error: { code: 'error', message: 'error' } });
  }
}).listen(4002, '127.0.0.1', () => console.log('agent: http://localhost:4002'));
