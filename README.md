# Larium

A shopping agent for elderly parents in Georgia, paid for and supervised by their adult child abroad.
The parent writes in Georgian ("წიწიბურა და წნევის წამალი გამითავდა", "I ran out of buckwheat and blood
pressure pills"). The agent searches several shops, compares prices and delivery dates, explains its choice
and pays by itself while the purchase fits the mandate the child set: budget, allowed
categories, expiry date. Anything above the remaining budget waits for the child's confirmation. A separate service
without any LLM checks every payment and writes an audit log.

National AI Hackathon 2026 (GAIA), Agentic Payments and AI E-commerce.
Tracks: 01 Mandates & Human Control, 02 Agent Security, 04 Georgian Shopping Agent,
05 Post-purchase Refunds & Disputes.

**The two roles.** The site names them by what they do: **Buyer** (მყიდველი), the parent who orders, and
**Payer** (გადამხდელი), the adult son or daughter who pays, sets the limits and confirms. In this README and in
the code, "parent" means the Buyer and "child" means the Payer, an adult.

## The problem

Many Georgian families have a child working abroad and parents at home. Money arrives by transfer or in cash.
The parents rarely shop online, nobody compares pharmacy and shop prices for them, and they are an easy
target for fraud. The child wants to pay for groceries and over-the-counter medicine without approving every
loaf of bread, but must stay in control of anything unusual.

Larium splits the job: the LLM understands Georgian and chooses products; plain code decides whether money
moves. A prompt injection or a model mistake can make the agent ask for a wrong purchase, but it cannot make
control pay for it.

## Screenshots

Shops, products, prices and delivery dates are made up.

The parent asks in Georgian for buckwheat and blood pressure pills. The buckwheat is bought, the prescription
medicine is refused.

![Parent's shop page with the chat](docs/screenshots/parent.png)

A purchase above the remaining budget waits for the child, with every firewall check listed.

![Child's panel with a pending purchase and the firewall report](docs/screenshots/child-confirm.png)

A "not delivered" dispute with its case file. The child signs the claim and sends it to the shop, or does not send it.

![Child's panel with an open dispute](docs/screenshots/child-dispute.png)

## Architecture

```mermaid
flowchart LR
  parent([Parent: chat in Georgian]) --> web
  child([Child: mandate, confirm, audit log]) --> web
  web["web/: site server"] -->|POST /chat| agent
  web -->|OWNER_TOKEN, after child's login| control
  subgraph agent["agent/ (LLM)"]
    loop[DeepSeek tool loop] -->|stdio| mcp[MCP server]
  end
  mcp -->|search, signed checkout| shops["shops/ (mock catalogs)"]
  mcp -->|AGENT_TOKEN: ids, checkout_jwt, signed closed mandate| control
  control["control/ (no LLM): mandate, rules, signatures, audit log, SQLite"] -->|price, category, key, order| shops
  control -->|INTERNAL_TOKEN| payment["payment/: TBC BIS sandbox, SQLite"]
  payment -->|status callback| control
  shops -->|out_of_stock callback| control
  payment --> tbc[(TBC BIS sandbox)]
  child -->|Solana Pay QR, test USDC| devnet[(Solana Devnet)]
  mcp -->|find top-up by reference| devnet
  payment -->|re-check before credit| devnet
```

| Service | Port | What it does |
|---|---|---|
| `agent/` | 4002 | Chat API. Runs the model loop; tools are reached only through its own MCP server (`agent/mcp.ts`). |
| `control/` | 4003 | Holds the mandate, decides `paying` / `needs_confirmation` / `rejected`, starts payments, refunds, audit log. |
| `payment/` | 4004 | Transfers through TBC BIS sandbox, idempotency, status polling, refunds. Virtual family balance and Solana Pay top-ups on Devnet. |
| `shops/` | 4001 | Three fictional shops (two markets, one pharmacy) from `shops/catalog.json`, orders, out-of-stock callback. |
| `web/` | 3000 | Parent's shop page with price tags, cart and chat at `/`, parent's profile at `/profile` (orders with delivery stages, the child's rules in plain words), child's panel at `/child` (mandate, confirm, purchases, audit log). Holds `OWNER_TOKEN` server-side. |

The API between parts is in [API.md](API.md).

### A purchase, step by step

1. The model calls `search_products` and then `request_purchase` with `shopId`, `productId`, `quantity` only.
   The model never writes a price, a recipient or an amount.
2. The MCP server (code, not the model) gets a `checkout_jwt` signed by the shop, builds the closed payment
   mandate over it and signs it with the agent's key, then sends both to control.
3. `control` fetches the product from the shop itself and checks, in this order: mandate exists and is not
   expired, suspicious text in name or description, category allowed, in stock, delivery date before the
   deadline, then the shop's and the agent's signatures against the live price. Any failure means `rejected`;
   no human can override it.
4. Then limits: above the remaining budget, or more than 3 pieces of one item,
   means `needs_confirmation`.
   The child confirms with a signature from their device, or rejects. On confirm, control fetches the product
   again and refuses if the price changed or the shop's checkout (valid 1 hour) expired.
5. Otherwise control calls `payment` with a reference to the closed mandate; `payment` sends a TBC transfer and
   answers with a signed receipt.
6. On success control places the order. If the shop later reports `out_of_stock`, control refunds through
   `payment`, and the agent tells the parent and suggests a replacement in stock.
7. Every step is an event in the audit log (`GET /events`). The agent watches purchase statuses and tells the
   parent about confirmations, declines and refunds without being asked.

## How the AI part works

- Model: `deepseek-flash` (DeepSeek API), OpenAI-compatible tool calling, temperature 0, thinking mode off.
  The call lives in one function in `agent/agent.ts`, so the provider can be swapped there.
- Tools (MCP, `@modelcontextprotocol/sdk`, stdio): `search_products`, `request_purchase`, `get_purchase`,
  `request_topup`, `check_topup`.
  The chat service is the MCP client; the MCP server is the only path from the agent to shops and control.
  It has no access to `payment/`.
- **Solana top-up.** When a purchase fails with `insufficient_funds`, the model calls `request_topup` (code does it if
  the model forgets) and the child gets a Solana Pay request. `check_topup` is the agent's own Devnet work: it finds
  the transaction by `reference` (`getSignaturesForAddress`), checks recipient, token and amount (`getTransaction`)
  and only then hands the signature to control. After `payment/` credits the balance, the agent retries the failed
  purchases itself; they still go through every control check. Mandate limits stay in control, not on chain.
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
  `payment.budget`, `payment.execution_date` and our own
  `ge.larium.allowed_categories` (AP2 has no category constraint). Control makes its decisions by reading these
  constraints, not a separate copy of the limits.
- The open mandate carries `cnf.jwk`: the public key of our agent. Only that agent can spend under it.
- For each purchase the shop signs a `checkout_jwt` (item, quantity, price, `exp`). The agent builds a closed
  mandate `mandate.payment.1` with `transaction_id = sha256(checkout_jwt)`, payee and amount from the checkout,
  and signs it with its key. Control checks both signatures and that they match the request and the live price.
- `payment/` answers every payment and refund with a signed receipt (`Success` or `Error`) whose `reference` is the
  hash of the closed mandate.

```mermaid
flowchart LR
  child([Child's key]) -->|signs open mandate, cnf = agent key| control
  shop([Shop's key]) -->|signs checkout_jwt| agentk
  agentk([Agent's key]) -->|signs closed mandate over checkout_jwt| control
  control -->|pays only if all three verify| payment
  payment([Payment's key]) -->|signs payment and refund receipts| control
```

**Who signs what** (ES256 compact JWS, `control/jws.ts`, no libraries). A signature only proves consent if the
person who consents holds the key, so the keys sit with the parties, not with control:

| Document | Signed by | Checked by | What it stops |
|---|---|---|---|
| Open mandate (limits) | the child's key, created in the browser with WebCrypto, not extractable, kept in IndexedDB | control on `PUT /mandate`; it then decides only by the signed constraints | raising limits with a stolen `OWNER_TOKEN` or a compromised site server; replaying an old mandate to reset spending (`iat` must grow) |
| Confirmation above the budget (`ge.larium.confirmation.1`) | the child's key | control on `confirm`: same purchase, same amount, not older than 10 minutes | confirming from the parent's chat, the agent or the site server |
| Checkout (`checkout_jwt`) | the shop's key (`GET /jwks` on shops) | control: merchant, item, quantity, total equal to the live price, not expired | the agent or anyone in between changing the price or the item |
| Closed payment mandate | the agent's key, the one named in `cnf` (`agent/agent-key.pem`, the MCP server signs) | control: signature, `transaction_id` equals `sha256(checkout_jwt)`, payee and amount match | buying with a stolen `AGENT_TOKEN` but without the agent's key; a different agent spending the mandate |
| Claim to the shop (`ge.larium.refund.1`) and the shop's decision | the child's key for the claim; the shop's key for the decision | control: the claim before it goes to the shop; the decision's signature, shop and purchase id before any refund | a refund the shop never agreed to; a claim sent from the parent's chat, the agent or the site server |
| Payment and refund receipts | `payment/`'s own key (`GET /jwks`) | control, before it marks a purchase `paid`, `failed` or `refunded`: signature, operation, purchase id, amount, `reference` equal to the hash of the closed mandate | a forged callback: without the key it cannot move a purchase to `paid` or `refunded` |

The child's key is registered with the first mandate (trust on first use) and cannot be replaced afterwards.

**Not full AP2:** mandates are plain JSON in compact JWS, not SD-JWT verifiable credentials, so there is no selective
disclosure (between our own services there is nothing to hide). The three mock shops share one key, new on every
start. Human confirmation above the budget is our addition (`ge.larium.confirmation.1`); AP2 does not describe it.

**TBC Open Banking ideas.** We could not use TBC Open Banking PIS (even the test environment needs a company
certificate issued after a review), but the design follows it: customer consent is our mandate, strong
customer authentication is the child's confirmation, and deferred or recurring payments match a monthly mandate.

## What is real and what is mocked

| Part | Status |
|---|---|
| LLM (DeepSeek `deepseek-flash`) | Real API calls |
| Photo check in disputes (Gemini `gemini-flash-latest`) | Real API calls, optional. Without `GEMINI_API_KEY` the child sees the photo only. |
| MCP client and server | Real, `@modelcontextprotocol/sdk` over stdio |
| Bank transfers | Real calls to **TBC BIS sandbox** (`test-api.tbcbank.ge`): OAuth client credentials, `POST /bab/v1/transfers/single`, status checks. The sandbox itself returns mocked answers. |
| Bank decline | **Mocked.** The sandbox accepts any amount, so `DEMO_DECLINE_AMOUNT` makes `payment/` treat one amount as declined without calling the bank. |
| Refund | A reverse transfer from the shop's test account to the family's. Real sandbox call, but a real refund would be the merchant's job. |
| Family balance | **Mocked.** A virtual GEL balance in `payment/` (`MOCK_START_BALANCE` plus top-ups, minus payments, plus refunds), because the sandbox does not return the family account's balance. A purchase the balance cannot cover is refused before the bank (`insufficient_funds`). |
| Payment callbacks | BIS has no callbacks, so `payment/` polls transfer status and calls control itself. |
| Shops | **Mocked.** Fictional shops in `shops/catalog.json`: 77 items, 26 of them in both markets at different prices and delivery dates, so the agent has something to compare. Prices are approximate Tbilisi shelf prices, not taken from any real shop. Rice is set to go out of stock after an order, to show the refund. |
| Order tracking | **Mocked.** The parent sees each paid order move through ordered, collected, packed, shipped, delivered. The mock shop advances one stage every 30 seconds; a real shop would report its own stages. |
| Solana top-up | **Real on Devnet**, never mainnet. `payment/` creates a Solana Pay transfer request with a unique `reference`; the child pays test USDC (Circle's Devnet mint) with Phantom or Solflare by scanning the QR in the panel. The agent itself finds the transaction by `reference` over Devnet JSON-RPC and checks recipient, token and amount; `payment/` checks it again before crediting. |
| USDC to GEL exchange | **Mocked.** A fixed rate of 2.70 GEL per USDC in `payment/solana.ts`. A real product would need a licensed exchange provider here. |

No real money, real cards or production keys are used. `payment/` refuses to start with any bank URL other
than the TBC sandbox.

## Security and stability

- **The child's token never reaches a browser.** The site server keeps `OWNER_TOKEN`; the child's panel opens
  only after the child signs in. The parent's chat cannot confirm purchases. Non-GET requests must be JSON, so another page cannot post to the site. Static files come from a fixed list.
- **Accounts.** The parent registers first and gets an 8-character code; the child can register only with that
  code, which links the two. Passwords are stored as salted scrypt hashes in `web/web.db`. Sessions use
  `HttpOnly`, `SameSite=Strict` cookies, one per role. The shop needs the parent's login, the panel the child's.
  The code, the linked account and sign-out are on the profile page (`/profile`, `/child/profile`).
- **The agent cannot pay.** It has no bank keys and no owner token; it reaches control only with
  `AGENT_TOKEN`, which can request purchases and read statuses, and every request also needs the agent's
  signature with the key named in the mandate's `cnf`. Changing the mandate and confirming need `OWNER_TOKEN`
  (the child's) and the child's device signature. Each service gets only its own secrets from `.env` (`env.ts`, tested).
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
  transfer by its external id and sends a callback. Every final outcome is also repeated as a callback until
  control accepts it, so a purchase is not stuck in `paying` when control stopped waiting for `payment/`. Money is never marked as not taken when it might have been.
- **Price changed while waiting** for the child: the confirmation does not pay.
- **Signatures** (see the table above): the mandate and confirmations need the child's device key, a purchase
  needs the shop's signed checkout and the agent's signed closed mandate, and it becomes `paid` or `refunded` only
  with a receipt signed by `payment/`.
- **Declined payment:** status `failed`, budget not spent, the parent is told the money was not taken.

## Agent Firewall

`control/firewall.ts` is plain code with named rules. It checks the incoming data (product text) and the
agent's action before any payment. Each rule answers `pass`, `hold` (the child must confirm) or `block` (nobody
can override). The child sees the result of every rule next to each purchase.

| Attack | Rule | Result |
|---|---|---|
| Command hidden in a product description, in English, Russian or Georgian | `injection` | block |
| Invisible or text-direction characters, Latin and Cyrillic letters mixed in one word | `hidden_text` | block |
| Agent talked into buying 10 pieces that still fit the budget | `quantity` | hold |
| Agent picks a product above the maximum price the user wrote | agent code, before control | not requested |
| Purchase above the remaining budget | `budget` | hold |
| Prescription medicine or a category outside the mandate | `category` | block |
| Price or item changed between the shop and control | `shop_signature` | block |
| Request from an agent without the key named in the mandate | `agent_signature` | block |

The price cap from the user's words is checked in `agent/loop.ts` (tests in `agent/loop.test.ts`), only for
amounts written in digits. The attacks on text, quantity, budget and category are tests in `control/firewall.test.ts`; the signature
attacks are in `control/control.test.ts`. The text rules are a list of known patterns, so new wording can get
past them; the structural defences (price, category and recipient never come from the model, limits, signatures)
do not depend on them. Splitting one large purchase into several turns is limited only by the budget.

## After the purchase: refunds and disputes

- **Out of stock** after payment: the shop calls control, the money is refunded automatically and the agent
  suggests a replacement.
- **Not delivered or damaged:** the parent reports it from "my orders" on the profile page, with a note and a photo. Control builds a
  dossier (order, shop's signed checkout, payment receipt, the parent's note and photo, audit log entries) for the
  child to review. Next to the photo the child sees what Gemini found (is the ordered item visible, is damage
  visible, does the picture look taken from a screen or the internet) and a flag if the same photo file was used in
  another dispute. The child either signs the claim on their device (`ge.larium.refund.1`) and it goes to the shop
  with Gemini's findings, or does not send it.
- **The shop decides the refund.** It answers with a signed decision; control checks the signature and refunds only
  on `accepted`. **Mocked rule:** the mock shop accepts "not delivered", and accepts "damaged" only if Gemini saw the
  ordered item and the damage and the photo is not from a screen (without Gemini the photo counts as checked by
  staff). A real shop would use its own rule. The parent sees the decision and the reason. The parent's chat
  messages are not part of the dossier.
- **Shop complaints** feed back into buying: the agent's search results carry each shop's number of complaints
  (not counting ones the child did not send or the shop rejected), the model prefers the shop with fewer complaints when prices are close, and the
  reply names shops with complaints.
- The parent sees the last orders (names and statuses) and can open a dispute. A dispute moves no money.

## Trade-offs and known limitations

- No per-purchase limit: we dropped AP2's `payment.amount_range` so the parent never sees a second number. The child
  confirms only what goes past the remaining budget or more than 3 pieces of one item; a single expensive item that
  still fits the budget is bought without asking.
- The child's signing key lives in one browser. A new device or cleared site data means no key: today the fix is
  a new control database. Next step: register a second device, signed by the first.
- AP2 parts we skipped: SD-JWT format and selective disclosure (see above).
- Shops are mocks. A real shop plugs in by implementing a few calls (catalog, signed checkout, order, out-of-stock
  callback, published key, optionally delivery stage), described in [API.md](API.md) under "Как подключить настоящий магазин". The agent and
  control need no changes, except a per-shop address and key, which today is one `SHOPS_URL` for all three mocks.
- The agent's key is a file next to the agent (`agent/agent-key.pem`, git-ignored). If it is lost, the child signs a
  new mandate with the new key in `cnf`.
- Secrets are separated by environment variables per process, not by OS users or containers: the agent's
  process could technically read `.env`. In production each service would run in its own container.
- Saving a new or edited mandate starts spending from zero.
- The delivery deadline is checked only if the model passes `deliverBy`; the system prompt asks it to.
- The injection filter is a list of known patterns, see Agent Firewall above.
- Prices are compared per item, ignoring pack size. Replacements are searched by the first word of the name.
- After a restart, a purchase can stay `paying` if control stopped before calling `payment/`. Chats and the
  list of watched purchases live in memory.
- A transfer the bank never finds stays `pending`; this needs manual review.
- If the shop does not answer an order, control refunds (`order_failed`), although the shop might have accepted it.
- No real database migrations: new columns are added to an old database on start, nothing else changes.
- The shop's signed checkout is valid for 1 hour: a confirmation later than that is refused (`checkout_expired`),
  the parent asks again.
- One installation serves one family (one parent, one child): mandate, purchases and the journal are shared.
  The first person to open a fresh site can register as the parent. There is no password change or recovery,
  and no per-address limit on login attempts, only a delay. All services listen on 127.0.0.1.
- The agent service itself has no login; the site is the only door for the browser.
- Sessions live in memory: after a restart both sign in again.
- The site loads its fonts from Google Fonts; offline it falls back to Sylfaen.
- Georgian reply templates were not checked by a native speaker.
- The agent retries a few times when the DeepSeek API is busy (429, 500, 503); chat text goes to that external API.
- Dispute photos and the parent's note go to the Gemini API when `GEMINI_API_KEY` is set. Its verdict is cached in memory
  and is a hint only. The reused-photo check compares exact files, so a re-saved or cropped copy passes.

**Scaling.** Control and payment are small services over SQLite; for many families they would move to Postgres
with a row per family mandate. The model call is stateless and can be scaled or swapped. The polling of bank
status would become a queue.

## Running it

Requirements: Node.js 26 (runs `.ts` directly; uses `node:sqlite`), a DeepSeek API key, a TBC developer portal
app with the products "BIS - Accounts - Test" and "BIS - Transfers - Test".

```sh
cd agent && npm install && cd ..
cd web && npm install && cd ..
cp .env.example .env
```

The agent's signing key is created on the first start in `agent/agent-key.pem` (git-ignored; `AGENT_KEY_FILE`
changes the path). Fill `.env`: `TBC_BASE_URL=https://test-api.tbcbank.ge`, the app's Key and Secret as `TBC_CLIENT_ID` and
`TBC_CLIENT_SECRET`, `DEEPSEEK_API_KEY`, four different random strings for `OWNER_TOKEN`, `AGENT_TOKEN`,
`SHOP_TOKEN`, `INTERNAL_TOKEN`, and optionally `DEMO_DECLINE_AMOUNT=1313`
(the price of sugar in the mock shop).

Solana top-up (Devnet only): set `SOLANA_RECIPIENT` to the address of a Devnet wallet you control (it receives
the top-ups; no private key is needed). `MOCK_START_BALANCE` is the family's starting balance in tetri (default 50000);
set it low, for example `1000`, to show a top-up. The payer needs a wallet (Phantom or Solflare) switched to Devnet,
test USDC from faucet.circle.com (Solana Devnet) and a little devnet SOL for fees from faucet.solana.com.

```sh
npm test       # unit and HTTP tests, no network, no .env needed
npm start      # all services; open http://localhost:3000, register the parent, then the child with the parent's code
npm run e2e    # full run with real DeepSeek and TBC sandbox, checks every scenario, exit code 1 on failure
```

`npm run e2e` starts all services with temporary databases and goes through: purchase within the budget,
a mandate without the child's key refused, a closed mandate signed by another key blocked, prescription medicine refused, purchase above the remaining budget (a confirmation
with a wrong key refused, then confirmed by the child), signed receipt, bank decline, out of stock after
payment with refund and replacement offer, injection in a product description, delivery too late, status of an
earlier purchase, a dispute refunded with the child's signature.

The API can also be driven by hand (set the mandate on the child's page first: it must be signed):

```sh
curl -X POST localhost:4002/chat -H "content-type: application/json" -d '{"sessionId":"demo","message":"მიყიდე წიწიბურა"}'
curl localhost:4002/chat/demo/messages
curl localhost:4003/events -H "authorization: Bearer $OWNER_TOKEN"
```

Money is in tetri (`15000` = 150 GEL).

## Repository

```
agent/    chat service, model loop (loop.ts), MCP server (mcp.ts), e2e run
control/  mandate and payment rules, AP2-style documents (ap2.ts), ES256 signatures (jws.ts), audit log
payment/  TBC BIS sandbox client, idempotent transfers, refunds; probe.ts records what the sandbox accepts
web/      site server and pages (no build step, plain JS)
shops/    mock shops and catalog.json
```

Team: Lemxy.
