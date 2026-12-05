# Larium

A shopping agent for elderly parents in Georgia, paid for and supervised by their adult child abroad.
The parent writes in Georgian ("წიწიბურა და წნევის წამალი გამითავდა", "I ran out of buckwheat and blood
pressure pills"). The agent searches several shops, compares prices and delivery dates, explains its choice
and pays by itself while the purchase fits the mandate the child set: budget, per-purchase limit, allowed
categories, expiry date. Anything above the limit waits for the child's confirmation. A separate service
without any LLM checks every payment and writes an audit log.

National AI Hackathon 2026 (GAIA), Agentic Payments and AI E-commerce.
Tracks: 01 Mandates & Human Control, 04 Georgian Shopping Agent.

## The problem

Many Georgian families have a child working abroad and parents at home. Money arrives by transfer or in cash.
The parents rarely shop online, nobody compares pharmacy and shop prices for them, and they are an easy
target for fraud. The child wants to pay for groceries and over-the-counter medicine without approving every
loaf of bread, but must stay in control of anything unusual.

Larium splits the job: the LLM understands Georgian and chooses products; plain code decides whether money
moves. A prompt injection or a model mistake can make the agent ask for a wrong purchase, but it cannot make
control pay for it.

## Architecture

```mermaid
flowchart LR
  parent([Parent: chat in Georgian]) --> web
  child([Child: mandate, confirm, audit log]) --> web
  web["web/: site server"] -->|POST /chat| agent
  web -->|OWNER_TOKEN, after child's password| control
  subgraph agent["agent/ (LLM)"]
    loop[Groq gpt-oss-120b tool loop] -->|stdio| mcp[MCP server]
  end
  mcp -->|search, read only| shops["shops/ (mock catalogs)"]
  mcp -->|AGENT_TOKEN: shopId, productId, quantity| control
  control["control/ (no LLM): mandate, rules, audit log, SQLite"] -->|price, category, order| shops
  control -->|INTERNAL_TOKEN| payment["payment/: TBC BIS sandbox, SQLite"]
  payment -->|status callback| control
  shops -->|out_of_stock callback| control
  payment --> tbc[(TBC BIS sandbox)]
```

| Service | Port | What it does |
|---|---|---|
| `agent/` | 4002 | Chat API. Runs the model loop; tools are reached only through its own MCP server (`agent/mcp.ts`). |
| `control/` | 4003 | Holds the mandate, decides `paying` / `needs_confirmation` / `rejected`, starts payments, refunds, audit log. |
| `payment/` | 4004 | Transfers through TBC BIS sandbox, idempotency, status polling, refunds. |
| `shops/` | 4001 | Three fictional shops (two markets, one pharmacy) from `shops/catalog.json`, orders, out-of-stock callback. |
| `web/` | 3000 | Parent's chat at `/`, child's panel at `/child` (mandate, confirm, purchases, audit log). Holds `OWNER_TOKEN` server-side. |

The API between parts is in [API.md](API.md).

### A purchase, step by step

1. The model calls `search_products` and then `request_purchase` with `shopId`, `productId`, `quantity`.
   It never sends a price, a recipient or an amount.
2. `control` fetches the product from the shop itself and checks, in this order: mandate exists and is not
   expired, suspicious text in name or description, category allowed, in stock, delivery date before the
   deadline. Any failure means `rejected`; no human can override it.
3. Then limits: above the per-purchase limit or the remaining budget means `needs_confirmation`.
   The child confirms or rejects. On confirm, control fetches the product again and refuses if the price changed.
4. Otherwise control writes a closed payment mandate and calls `payment`, which sends a TBC transfer.
5. On success control places the order. If the shop later reports `out_of_stock`, control refunds through
   `payment`, and the agent tells the parent and suggests a replacement in stock.
6. Every step is an event in the audit log (`GET /events`). The agent watches purchase statuses and tells the
   parent about confirmations, declines and refunds without being asked.

## How the AI part works

- Model: `openai/gpt-oss-120b` on Groq, OpenAI-compatible tool calling, temperature 0.
  The call lives in one function in `agent/agent.ts`, so the provider can be swapped there.
- Tools (MCP, `@modelcontextprotocol/sdk`, stdio): `search_products`, `request_purchase`, `get_purchase`.
  The chat service is the MCP client; the MCP server is the only path from the agent to shops and control.
  It has no access to `payment/`.
- The model handles the Georgian request, splits it into items, turns "until Friday" into a date (the code gives
  it a calendar in Tbilisi time) and picks the cheapest suitable product in stock across shops.
- Code, not the model, writes everything about money: status lines, amounts in GEL and the comparison
  ("compared 2 options from 2 shops, this one is the cheapest"). The model's Georgian is weaker than its
  tool use, and a payment status must be exact. Items the model found but did not buy are listed too, so
  nothing silently disappears from the answer.
- `requestId` for idempotency is derived by code from the turn and product, so a repeated tool call in one
  turn cannot buy twice.

## Protocols and standards

**MCP** connects the agent to shops and control (see above).

**AP2-style mandates** (`control/ap2.ts`). We chose AP2 because our problem is exactly what AP2 is about:
what a user has authorised an agent to pay for, and proof of it. ACP and UCP focus on the checkout between
agent and merchant, which in our case is a mock.

- The child's settings are an open payment mandate `mandate.payment.open.1` with the AP2 constraints
  `payment.amount_range` (per-purchase limit), `payment.budget`, `payment.execution_date` and our own
  `ge.larium.allowed_categories` (AP2 has no category constraint). Control makes its decisions by reading these
  constraints, not a separate copy of the limits.
- Each payment gets a closed mandate `mandate.payment.1` (payee, amount in GEL, instrument, `transaction_id`)
  and a payment receipt with `Success` or `Error`.
- **Not full AP2:** no SD-JWT, no ES256 signatures, no `cnf` key binding, no `checkout_jwt`, and receipts
  are not signed. `transaction_id` is a hash of our purchase fields, not of a `checkout_jwt`; the receipt is
  computed when read. Human confirmation above the limit is our addition; AP2 does not describe it.

**TBC Open Banking ideas.** We could not use TBC Open Banking PIS (even the test environment needs a company
certificate issued after a review), but the design follows it: customer consent is our mandate, strong
customer authentication is the child's confirmation, and deferred or recurring payments match a monthly mandate.

## What is real and what is mocked

| Part | Status |
|---|---|
| LLM (Groq `gpt-oss-120b`) | Real API calls |
| MCP client and server | Real, `@modelcontextprotocol/sdk` over stdio |
| Bank transfers | Real calls to **TBC BIS sandbox** (`test-api.tbcbank.ge`): OAuth client credentials, `POST /bab/v1/transfers/single`, status checks. The sandbox itself returns mocked answers. |
| Bank decline | **Mocked.** The sandbox accepts any amount, so `DEMO_DECLINE_AMOUNT` makes `payment/` treat one amount as declined without calling the bank. |
| Refund | A reverse transfer from the shop's test account to the family's. Real sandbox call, but a real refund would be the merchant's job. |
| Balance | `GET /balance` shows a different sandbox test account: the sandbox does not return the family account's balance. |
| Payment callbacks | BIS has no callbacks, so `payment/` polls transfer status and calls control itself. |
| Shops | **Mocked.** Fictional shops in `shops/catalog.json`, illustrative prices. Rice is set to go out of stock after an order, to show the refund. |
| Solana top-up | **Not implemented yet.** Planned: a Solana Pay request with a unique reference, paid in Devnet USDC, found and checked by the agent. |

No real money, real cards or production keys are used. `payment/` refuses to start with any bank URL other
than the TBC sandbox.

## Security and stability

- **The child's token never reaches a browser.** The site server keeps `OWNER_TOKEN`; the child's panel opens
  only after `CHILD_PASSWORD` and uses an `HttpOnly`, `SameSite=Strict` cookie. The parent's chat cannot confirm
  purchases. Non-GET requests must be JSON, so another page cannot post to the site. Static files come from a fixed list.
- **The agent cannot pay.** It has no bank keys and no owner token; it reaches control only with
  `AGENT_TOKEN`, which can request purchases and read statuses. Changing the mandate and confirming need
  `OWNER_TOKEN` (the child's). Each service gets only its own secrets from `.env` (`env.ts`, tested).
- **Prompt injection.** Product text is untrusted. The main defence is structural: price, category and
  recipient come from the shop and from control, never from the model. On top, control rejects products whose
  text looks like instructions (`suspicious_description`, event `payment_blocked`).
- **Prescription medicine** (`pharmacy_rx`) can never be in a mandate. In the demo, asking for blood pressure
  pills shows this: the agent finds them, control refuses, the parent is told why.
- **No double charge.** `payment/` writes the transfer row before calling the bank, so retries and parallel
  calls send one transfer. This matters because the sandbox does not reject a repeated `transferExternalId`.
  Control checks the budget and inserts the purchase without an `await` in between, so parallel requests
  cannot overspend together.
- **Unknown outcome is not failure.** A timeout leaves the purchase `paying`; `payment/` later finds the
  transfer by its external id and sends a callback. Money is never marked as not taken when it might have been.
- **Price changed while waiting** for the child: the confirmation does not pay.
- **Declined payment:** status `failed`, budget not spent, the parent is told the money was not taken.

## Trade-offs and known limitations

- AP2 without signatures (see above): signing needs key management for the child's device, which did not fit
  in two days. Next step: SD-JWT mandates signed on the child's side and verified by control.
- Secrets are separated by environment variables per process, not by OS users or containers: the agent's
  process could technically read `.env`. In production each service would run in its own container.
- Saving a new or edited mandate starts spending from zero.
- The delivery deadline is checked only if the model passes `deliverBy`; the system prompt asks it to.
- The injection filter is a short list of patterns, see the main defence above.
- Prices are compared per item, ignoring pack size. Replacements are searched by the first word of the name.
- After a restart, a purchase can stay `paying` if control stopped before calling `payment/`. Chats and the
  list of watched purchases live in memory.
- A transfer the bank never finds stays `pending`; this needs manual review.
- If the shop does not answer an order, control refunds, although the shop might have accepted it.
- No database migrations.
- The parent's chat has no login: whoever opens the site can write to the agent (spending is still bound by
  the mandate). All services listen on 127.0.0.1; to put the site online, add a password in the reverse proxy.
- Child sessions live in memory: after a restart the child logs in again.
- The site loads its fonts from Google Fonts; offline it falls back to Sylfaen.
- Georgian reply templates were not checked by a native speaker.
- Groq's per-minute limit can cause short pauses; the agent retries after `retry-after`.

**Scaling.** Control and payment are small services over SQLite; for many families they would move to Postgres
with a row per family mandate. The model call is stateless and can be scaled or swapped. The polling of bank
status would become a queue.

## Running it

Requirements: Node.js 26 (runs `.ts` directly; uses `node:sqlite`), a Groq API key, a TBC developer portal
app with the products "BIS - Accounts - Test" and "BIS - Transfers - Test".

```sh
cd agent && npm install && cd ..
cp .env.example .env
```

Fill `.env`: `TBC_BASE_URL=https://test-api.tbcbank.ge`, the app's Key and Secret as `TBC_CLIENT_ID` and
`TBC_CLIENT_SECRET`, `GROQ_API_KEY`, four different random strings for `OWNER_TOKEN`, `AGENT_TOKEN`,
`SHOP_TOKEN`, `INTERNAL_TOKEN`, a `CHILD_PASSWORD` for the child's panel, and optionally `DEMO_DECLINE_AMOUNT=1313`
(the price of sugar in the mock shop).

```sh
npm test       # unit and HTTP tests, no network, no .env needed
npm start      # all services; open http://localhost:3000 (parent) and http://localhost:3000/child (child)
npm run e2e    # full run with real Groq and TBC sandbox, checks every scenario, exit code 1 on failure
```

`npm run e2e` starts all services with temporary databases and goes through: purchase within the limit,
prescription medicine refused, purchase above the limit confirmed by the child, bank decline, out of stock after
payment with refund and replacement offer, injection in a product description, delivery too late, status of an
earlier purchase.

The API can also be driven by hand:

```sh
curl -X PUT localhost:4003/mandate -H "authorization: Bearer $OWNER_TOKEN" -H "content-type: application/json" \
  -d '{"budget":30000,"perPurchaseLimit":15000,"categories":["grocery","pharmacy_otc","household"],"validUntil":"2026-12-31"}'
curl -X POST localhost:4002/chat -H "content-type: application/json" -d '{"sessionId":"demo","message":"მიყიდე წიწიბურა"}'
curl localhost:4002/chat/demo/messages
curl localhost:4003/events -H "authorization: Bearer $OWNER_TOKEN"
```

Money is in tetri (`15000` = 150 GEL).

## Repository

```
agent/    chat service, model loop (loop.ts), MCP server (mcp.ts), e2e run
control/  mandate and payment rules, AP2-style documents, audit log
payment/  TBC BIS sandbox client, idempotent transfers, refunds; probe.ts records what the sandbox accepts
web/      site server and pages (no build step, plain JS)
shops/    mock shops and catalog.json
```

Team: Lemxy (code), 0APL (design).
