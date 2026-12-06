// MCP-сервер агента: единственный путь агента к магазинам и к контролю. К payment доступа нет.
// В Solana Devnet агент ходит сам, но только читает: ищет транзакцию пополнения по reference.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createPrivateKey } from 'node:crypto';
import { z } from 'zod';
import { closedPaymentMandate } from '../control/ap2.ts';
import { decodeJws, signJws } from '../control/jws.ts';
import { ADDRESS, devnet, findTransfer } from '../payment/solana.ts';

const shops = process.env.SHOPS_URL ?? 'http://localhost:4001';
const control = process.env.CONTROL_URL ?? 'http://localhost:4003';
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const agentKey = createPrivateKey(process.env.AGENT_SIGNING_KEY ?? '');

async function call(url: string, body?: unknown) {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: {
      'content-type': 'application/json',
      ...(url.startsWith(control) && { authorization: `Bearer ${process.env.AGENT_TOKEN}` }),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(40_000),
  });
  const data: any = await res.json();
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], isError: !res.ok };
}

const server = new McpServer({ name: 'larium', version: '0.1.0' });

// Жалобы покупателя по магазинам из журнала control; не отправленные плательщиком и отклонённые магазином не считаем.
async function complaints(): Promise<Record<string, number>> {
  const res = await fetch(`${control}/purchases`, { headers: { authorization: `Bearer ${process.env.AGENT_TOKEN}` }, signal: AbortSignal.timeout(5_000) });
  const count: Record<string, number> = {};
  for (const p of (res.ok ? (await res.json() as any).purchases : null) ?? []) {
    if (p.dispute && !['declined', 'shop_rejected'].includes(p.dispute.status)) count[p.shopId] = (count[p.shopId] ?? 0) + 1;
  }
  return count;
}

server.registerTool('search_products', {
  description: 'Search shop catalogs. Names are in Georgian, so write q as one short Georgian word. Prices are in tetri (100 tetri = 1 GEL). '
    + 'complaints: how many buyer complaints (damaged or not delivered) the shop has.',
  inputSchema: { q: z.string().min(1).max(100) },
}, async ({ q }) => {
  const [result, count] = await Promise.all([call(`${shops}/products?q=${encodeURIComponent(q)}`), complaints().catch(() => ({} as Record<string, number>))]);
  if (result.isError) return result;
  const data = JSON.parse(result.content[0].text);
  for (const p of data.products ?? []) p.complaints = count[p.shopId] ?? 0;
  return { ...result, content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
});

server.registerTool('request_purchase', {
  description: 'Ask payment control to buy a product. Control decides: it may pay, refuse, or wait for a human.',
  inputSchema: {
    requestId: id, shopId: id, productId: id, quantity: z.number().int().min(1).max(100), reason: z.string().max(500),
    deliverBy: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional().describe('Delivery deadline, only if the user gave one'),
    orderRef: id.optional().describe('Set by the system, leave empty'),
  },
}, async (args) => {
  // AP2: берём у магазина подписанную корзину и подписываем над ней закрытый мандат ключом агента из cnf.
  // Подделать цену агент не может: подпись магазина проверяет control.
  const res = await fetch(`${shops}/checkout`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ shopId: args.shopId, productId: args.productId, quantity: args.quantity }),
    signal: AbortSignal.timeout(10_000),
  });
  const { checkout_jwt } = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || typeof checkout_jwt !== 'string') {
    return { content: [{ type: 'text' as const, text: JSON.stringify({ error: 'checkout_failed', status: res.status }) }], isError: true };
  }
  const payment_mandate = signJws(closedPaymentMandate(checkout_jwt, decodeJws(checkout_jwt)), agentKey);
  return call(`${control}/purchases`, { ...args, checkout_jwt, payment_mandate });
});

server.registerTool('get_purchase', {
  description: 'Get the current status of a purchase.',
  inputSchema: { purchaseId: id },
}, async ({ purchaseId }) => call(`${control}/purchases/${purchaseId}`));

server.registerTool('request_topup', {
  description: 'Ask the child (payer) to top up the family balance with a Solana Pay request (test USDC on Devnet). '
    + 'Use it when request_purchase returned reasonCode insufficient_funds. amount is in tetri and must cover the failed purchases.',
  inputSchema: { amount: z.number().int().min(100).max(100_000) },
}, async ({ amount }) => call(`${control}/topups`, { amount }));

server.registerTool('check_topup', {
  description: 'Check whether the child paid a top-up: finds the Solana Devnet transaction by its reference and checks the amount.',
  inputSchema: { reference: z.string().regex(ADDRESS) },
}, async ({ reference }) => {
  const res = await call(`${control}/topups/${reference}`);
  const t = JSON.parse(res.content[0].text);
  if (res.isError || t.status !== 'pending') return res;
  // Агент сам находит транзакцию по reference и сверяет получателя, токен и сумму; payment перепроверит её перед зачислением.
  const found = await findTransfer(devnet, { reference, recipient: t.recipient, mint: t.mint, usdc: t.usdc });
  if ('error' in found) return { content: [{ type: 'text' as const, text: JSON.stringify({ reference, status: 'pending', devnet: found.error }) }] };
  return call(`${control}/topups/${reference}/confirm`, { signature: found.signature });
});

await server.connect(new StdioServerTransport());
