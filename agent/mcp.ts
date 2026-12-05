// MCP-сервер агента: единственный путь агента к магазинам и к контролю. К payment доступа нет.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const shops = process.env.SHOPS_URL ?? 'http://localhost:4001';
const control = process.env.CONTROL_URL ?? 'http://localhost:4003';
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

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

server.registerTool('search_products', {
  description: 'Search shop catalogs. Names are in Georgian, so write q as one short Georgian word. Prices are in tetri (100 tetri = 1 GEL).',
  inputSchema: { q: z.string().min(1).max(100) },
}, async ({ q }) => call(`${shops}/products?q=${encodeURIComponent(q)}`));

server.registerTool('request_purchase', {
  description: 'Ask payment control to buy a product. Control decides: it may pay, refuse, or wait for a human.',
  inputSchema: {
    requestId: id, shopId: id, productId: id, quantity: z.number().int().min(1).max(100), reason: z.string().max(500),
    deliverBy: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Delivery deadline, only if the user gave one'),
  },
}, async (args) => call(`${control}/purchases`, args));

server.registerTool('get_purchase', {
  description: 'Get the current status of a purchase.',
  inputSchema: { purchaseId: id },
}, async ({ purchaseId }) => call(`${control}/purchases/${purchaseId}`));

await server.connect(new StdioServerTransport());
