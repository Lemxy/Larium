# Формат API между частями

## Общее

- HTTP + JSON. Порты: `web` 3000, `shops` 4001, `agent` 4002, `control` 4003, `payment` 4004.
- Деньги: целые тетри (`15000` = 150 GEL). Даты: ISO 8601.
- Ошибка: код 4xx/5xx и `{"error": {"code": "...", "message": "..."}}`.
- Категории: `grocery`, `pharmacy_otc`, `household`, `pharmacy_rx` (всегда вне мандата), `other`.

Кто кого вызывает:

```
web     -> agent    чат, ключ агента для cnf
web     -> control  мандат, подтверждение, журнал
agent   -> shops    поиск, подписанная корзина (POST /checkout)
agent   -> control  заявка на покупку с checkout_jwt и закрытым мандатом; запрос и подтверждение пополнения
agent   -> Solana   Devnet JSON-RPC, только чтение: поиск транзакции пополнения по reference
payment -> Solana   Devnet JSON-RPC: перепроверка транзакции перед зачислением
control -> shops    проверка товара, ключ магазина, заказ
control -> payment  платёж, возврат, ключ payment, баланс, пополнения
shops   -> control  callback: товара нет
payment -> control  callback: статус платежа с квитанцией
```

MCP-сервер с инструментами `search_products`, `request_purchase`, `get_purchase`, `request_topup`, `check_topup` живёт в `agent/`
и оборачивает HTTP.

## Безопасность

- Чтение (`GET /mandate`, `/purchases`, `/events`) требует `OWNER_TOKEN` или `AGENT_TOKEN`.
- Подозрительный текст в описании товара: `rejected`, `suspicious_description` (команды) или `hidden_text`
  (невидимые символы, подмена букв), событие `payment_blocked`.
- Модель выбирает только `shopId`, `productId`, `quantity`. Цену и получателя фиксирует подпись магазина
  (`checkout_jwt`), закрытый мандат над ней подписывает ключ агента из `cnf`; категорию и живую цену `control`
  берёт у магазина сам. Текст из описания товара на сумму и получателя не влияет.
- Менять мандат и подтверждать покупку может только запрос с `Authorization: Bearer <OWNER_TOKEN>`
  и подписью ключа ребёнка. Токен ребёнка у `agent` нет, ключ ребёнка есть только в его браузере.
- `agent -> control`: `AGENT_TOKEN`. `shops -> control`: `SHOP_TOKEN`.
  `control <-> payment`: `INTERNAL_TOKEN`. Все токены в `.env`.

## shops

`GET /products?q=<текст>` ищет по названию. Один сервис отвечает за все магазины и различает их по `shopId`.
`deliveryDate` обязателен, если пользователь называет срок.

```json
{"products": [{
  "shopId": "shop1", "shopName": "საბურთალოს მარკეტი", "productId": "p42", "name": "წიწიბურა 1 კგ", "description": "...",
  "category": "grocery", "price": 650, "inStock": true, "deliveryDate": "2026-12-08"
}]}
```

`GET /products/{shopId}/{productId}` возвращает один товар в том же виде.

`POST /checkout` `{"shopId", "productId", "quantity"}` -> `{"checkout_jwt"}`: ES256 подпись магазина над
`{merchant, items: [{productId, name, quantity, price}], total: {amount, currency}, iat, exp}`. Ключ: `GET /jwks`.

`POST /orders` `{"purchaseId", "shopId", "productId", "quantity"}` -> `{"orderId", "status": "accepted"}`.
Повтор с тем же `purchaseId` не создаёт второй заказ.

`GET /orders/{purchaseId}` -> `{"orderId", "stage"}`, этап доставки для мамы: `ordered`, `collected`, `packed`,
`shipped`, `delivered`. МОК: этапы идут сами, по 30 секунд на этап, чтобы их было видно на демо.

`POST /claims` `{"purchaseId", "kind", "note", "approval", "evidence": {"photo": bool, "inspection": {...} | null}}`
-> `{"decision_jwt"}`: претензия по заказу. Решение подписано ключом магазина:
`{iss: shopId, purchase_id, decision: "accepted" | "rejected", reason, iat}`. Повтор получает то же решение.
МОК: «не привезли» принимается; «испорчено» только если по заключению видны товар и повреждение и фото не с экрана
(`reason`: `damage_confirmed`, `no_delivery_proof`, `checked_by_staff`, `no_photo`, `photo_from_screen`,
`photo_not_matching`, `no_damage_visible`).

Если товара не оказалось: `POST control/callbacks/shop`
`{"purchaseId", "orderId", "status": "out_of_stock"}`.

### Как подключить настоящий магазин

Агент и control не знают, что магазины мок: они видят только эти вызовы. Настоящему магазину нужно:

1. Отдавать каталог: `GET /products?q=` и `GET /products/{shopId}/{productId}` в формате выше, с категорией из
   нашего списка (`grocery`, `pharmacy_otc`, `pharmacy_rx`, `household`, `other`). Категорию назначает магазин,
   не агент: от неё зависит, пустит ли control покупку.
2. Подписывать корзину своим постоянным ключом (`POST /checkout`, ES256) и публиковать его в `GET /jwks`.
   Без этой подписи control не платит: цену и получателя он берёт из корзины, а не от агента.
3. Принимать заказ (`POST /orders`), идемпотентно по `purchaseId`.
4. Сообщать control, если товара нет, с `SHOP_TOKEN`.
5. По желанию отдавать этап доставки (`GET /orders/{purchaseId}`); без него у заказа просто нет шкалы.
6. Решать претензии (`POST /claims`) своим правилом и подписывать решение тем же ключом.

Магазину не нужны ни мандат, ни банковские ключи, ни доступ к `payment/`: деньги двигает только control.

Чего пока нет: сервис `shops` один на все магазины и с одним ключом, адрес у control и агента тоже один
(`SHOPS_URL`). Для нескольких настоящих магазинов control должен хранить адрес и ключ каждого `shopId`, а
агент искать по всем. Настоящему магазину нужно реализовать этот API на своей стороне, это договорённость с ним;
за время хакатона её не было, поэтому в демо три мок-магазина.

## web

Сайт отдаёт `/` (витрина и чат мамы) и `/child` (панель ребёнка) и проксирует `/api/*`. `OWNER_TOKEN` хранит сервер сайта.
Аккаунты (одна установка = одна семья, таблица `users` в `web/web.db`):
`POST /api/register` `{"role": "parent"|"child", "login", "password", "code"}` -> `{"role"}` и cookie. Ребёнку `code`
родителя обязателен. Ошибки: `bad_code`, `parent_exists`, `child_exists`, `login_taken`, `bad_login`, `weak_password`.
`POST /api/login` `{"login", "password"}` -> `{"role"}`, ошибка `wrong_password`. `POST /api/logout` `{"role"}`.
`GET /api/me/parent` -> `{"login", "code", "child"}`, `GET /api/me/child` -> `{"login", "parent"}`.
Cookie `sid_parent` и `sid_child` (HttpOnly, SameSite=Strict). Страницы `/`, `/profile` (родитель) и `/child`, `/child/profile` (ребёнок) без своей cookie ведут на `/login`.
Только родитель: `/api/chat`, `/api/chat/{sessionId}/messages`, `GET /api/orders` (последние 6 заказов
`{"number", "items": [...]}`, в товаре `purchaseId`, название, количество, статус, статус жалобы `dispute` или `null`,
этап доставки `stage` из `shops` или `null`; без сумм), `POST /api/orders/{id}/problem` (жалоба), `GET /api/products?q=` (каталог `shops`) и `GET /api/limits` ->
`{"mandate": true, "budget", "remaining", "categories", "validUntil"}` или `{"mandate": false}`: только бюджет и категории из мандата, без покупок и подписей.
Только ребёнок: `/api/mandate`, `/api/purchases`, `/api/purchases/{id}/confirm|reject|dossier|claim|dispute-decline`,
`/api/events`, `GET /api/agent-key` (ключ агента для `cnf`).
Сайт ходит в `shops` по `SHOPS_URL`. Запросы кроме GET только с `content-type: application/json`.

## control

`GET /mandate` (`OWNER_TOKEN` или `AGENT_TOKEN`), `PUT /mandate` (только `OWNER_TOKEN`)

```json
{"budget": 30000,
 "categories": ["grocery", "pharmacy_otc", "household"], "validUntil": "2026-12-31",
 "spent": 650, "ap2": {"vct": "mandate.payment.open.1", "constraints": [], "iat": 0}}
```

`PUT /mandate` принимает `{"mandate": "<JWS>", "key": <JWK>}`: открытый мандат AP2 (`mandate.payment.open.1`
с четырьмя ограничениями и `cnf.jwk`, ключом агента из `GET agent/key`), подписанный ES256 ключом ребёнка. `key` (публичный, EC P-256) нужен только в первый раз:
он регистрируется и дальше не меняется. `iat` нового мандата больше, чем у действующего. Новый мандат: `spent` с нуля.
`GET` отвечает четырьмя полями выше, а также `spent`, `ap2` (документ), `signature` (JWS), `ownerKey` и `agentKey`.
Нужны `budget` и хотя бы одна категория. Лимита на одну покупку нет.
Ошибки: `bad_key`, `bad_signature` (403), `bad_mandate`, `stale_mandate` (409).

`POST /purchases` (агент)

```json
{"requestId": "uuid", "shopId": "shop1", "productId": "p42", "quantity": 1, "reason": "почему выбран",
 "deliverBy": "2026-12-11", "checkout_jwt": "<JWS магазина>", "payment_mandate": "<JWS агента>", "orderRef": "turn-id"}
```

`orderRef` необязателен: его ставит код агента (id хода чата), не модель. Покупки с одним `orderRef` получают один
`orderNo`, так мама видит их одним заказом с номером.

Ответ и `GET /purchases/{id}`:

```json
{"purchaseId": "...", "status": "needs_confirmation", "total": 650,
 "reasonCode": "over_budget", "product": {}}
```

`deliverBy` необязателен. `checkout_jwt` (действует 1 час) берёт у магазина MCP-сервер агента (`POST shops/checkout`),
`payment_mandate` это закрытый мандат `mandate.payment.1` с `transaction_id = sha256(checkout_jwt)`, подписанный ключом
агента из `cnf`. Неверная подпись: `rejected` с `bad_checkout` или `bad_payment_mandate`, событие `payment_blocked`.
Покупка также содержит `orderRef`, `orderNo`, `shopId`, `productId`, `quantity`, `reason`, `deliverBy`, `checkout`, `paymentMandate`,
`paymentMandateJws`, `paymentReceipt`, `refundReceipt`, `confirmation` (подписи или `null`). `GET /purchases` отвечает `{"purchases": [...]}`.

Повтор с тем же `requestId` возвращает ту же покупку.

| `status` | Значение |
|---|---|
| `needs_confirmation` | ждём ребёнка: `over_budget` (дороже остатка бюджета) или `unusual_quantity` (больше 3 штук) |
| `rejected` | причина в `reasonCode`: `no_mandate`, `mandate_expired`, `hidden_text`, `suspicious_description`, `category_not_allowed`, `out_of_stock`, `delivery_too_late`, `bad_checkout`, `bad_payment_mandate`; при подтверждении ещё `product_changed`, `checkout_expired`, `owner_rejected` |
| `paying` | платёж отправлен |
| `paid` | оплачено, заказ принят |
| `failed` | деньги не списаны: `reasonCode: "declined"` (банк отклонил) или `insufficient_funds` (на виртуальном балансе семьи не хватает, причина берётся из подписанной квитанции) |
| `refunding` | идёт возврат, причина в `reasonCode`: `out_of_stock` (товара нет), `order_failed` (магазин не принял заказ), `dispute` (жалоба) |
| `refunded` | деньги вернулись |

`POST /purchases/{id}/confirm` `{"confirmation": "<JWS>"}`: подпись ключа ребёнка над
`{"vct": "ge.larium.confirmation.1", "purchase_id", "amount": {"amount", "currency": "GEL"}, "iat"}`, не старше 10 минут.
`POST /purchases/{id}/reject` без подписи. Оба только с `OWNER_TOKEN`.
У покупки есть `confirmation` (JWS или `null`) и `paymentReceipt` (поля квитанции и `jws`, подписанный payment).

`GET /purchases` список для сайта. У покупки есть `dispute` (`{kind, note, status, createdAt, hasPhoto, shopReason}` или `null`).
`status` жалобы: `open`, `sent` (ждём ответа магазина), `approved` (магазин принял, идёт возврат), `shop_rejected`
(магазин отказал, причина в `shopReason`), `declined` (ребёнок не отправил), `closed` (товара не оказалось, деньги
возвращаются и так; событие `dispute_closed`).

Жалоба после доставки (всё только с `OWNER_TOKEN`):
- `POST /purchases/{id}/dispute` `{"kind": "not_delivered" | "damaged", "note", "photo"}`: только на `paid`, одна на покупку.
  `photo` необязателен: `data:image/jpeg;base64,...` до 250 000 знаков.
- `GET /purchases/{id}/dossier` -> `{"purchase", "dispute", "events"}`: досье с фото и записями журнала. В `dispute.photoReusedIn` покупки, в жалобах на которые был тот же файл фото.
  Сайт добавляет к ответу `inspection`: `{matches, damage: "yes"|"no"|"unclear", screen: bool, summary}` от Gemini или `null`.
- `POST /purchases/{id}/claim` `{"approval": "<JWS>", "evidence": {"inspection": {...} | null}}`: подпись ключа ребёнка над
  `{"vct": "ge.larium.refund.1", "purchase_id", "amount", "iat"}`. control отправляет претензию магазину (`POST /claims`),
  проверяет подпись решения и только при `accepted` начинает возврат: `refunding` и `refunded` с `reasonCode: "dispute"`.
  Магазин не ответил или подпись неверна: `502 shop_unavailable`, жалоба снова `open`. Сайт сам кладёт в `evidence`
  заключение Gemini.
- `POST /purchases/{id}/dispute-decline`: не отправлять жалобу магазину.

`GET /events?after=<id>` audit log и уведомления:

```json
{"events": [{"id": 17, "at": "2026-12-05T14:00:00Z", "type": "payment_blocked",
  "purchaseId": "...", "message": "..."}]}
```

Баланс и пополнение через Solana (control только пропускает в payment и пишет журнал):
- `GET /balance` (`OWNER_TOKEN` или `AGENT_TOKEN`) -> `{"balance": 50000, "currency": "GEL", "mock": "..."}`.
- `POST /topups` `{"amount": 2700}` (агент, тетри, до 100000) -> запрос пополнения (поля ниже), событие `topup_requested`.
- `GET /topups` -> `{"topups": [...]}`, `GET /topups/{reference}` (`OWNER_TOKEN` или `AGENT_TOKEN`).
- `POST /topups/{reference}/confirm` `{"signature": "<подпись транзакции Devnet>"}` (агент): payment перепроверяет
  транзакцию и зачисляет лари, событие `topup_credited`. Не подошла: 409 `topup_not_verified`, событие `topup_rejected`.
  Повтор для зачисленного запроса ничего не меняет.

## agent

`POST /chat` `{"sessionId", "message"}` -> `{"ok": true}`

`GET /key` -> `{"jwk"}`: публичный ключ агента для `cnf` мандата. Закрытый ключ в `agent/agent-key.pem`.

`GET /chat/{sessionId}/messages?after=<id>`

```json
{"messages": [{"id": 3, "role": "agent", "text": "...", "purchaseId": "..."}]}
```

Сайт опрашивает раз в 1-2 секунды. Так агент может сам написать о возврате и предложить замену.

## payment (сайту и магазинам не нужен)

`POST /payments` `{"purchaseId", "amount", "description", "reference"}`, где `reference` это хеш закрытого мандата. Для каждой операции `payment` создаёт свой случайный `transferExternalId` и хранит его у себя.
Платёж и возврат отвечают `{"status": "success" | "failed" | "pending", "receipt": "<JWS>" | null}`.
Квитанция подписана ключом payment (ES256) и содержит `operation`, `payment_id`, `reference`, `amount`, `status` (`Success`/`Error`).
Публичный ключ: `GET /jwks`.
Итог каждой операции (и `pending`, когда он прояснится) payment ещё раз шлёт в `POST control/callbacks/payment`,
пока control не ответит 200: control мог не дождаться ответа. Повтор безопасен. Тело:
`{"purchaseId", "operation": "payment" | "refund", "status", "receipt"}`. Без верной квитанции control статус не меняет.
`POST /payments/{purchaseId}/refund`, `GET /payments/{purchaseId}`.

Баланс семьи виртуальный, в лари (**мок**: sandbox не отдаёт баланс семейного счёта):
`MOCK_START_BALANCE` (по умолчанию 50000) + зачисленные пополнения − платежи (`success` и `pending`) + возвраты.
Платёж, который баланс не покрывает, payment отклоняет до банка: `failed`, в квитанции `error: "insufficient_funds"`.
`GET /balance` -> `{"balance", "currency": "GEL", "mock"}`.

Пополнение через Solana Pay, только Devnet (`payment/solana.ts`):
- `POST /topups` `{"amount": 2700}` -> `{"reference", "amount", "usdc", "status": "pending", "signature": null, "createdAt",
  "recipient", "mint", "network": "devnet", "rate": {"tetriPerUsdc": 270, "mock": true}, "url": "solana:<recipient>?amount=10&spl-token=<mint>&reference=<reference>&label=Larium&message=..."}`.
  `reference` это случайный 32-байтный ключ в base58, `usdc` в микро-USDC (6 знаков), по мок-курсу 1 USDC = 2.70 ₾ с округлением вверх.
  Токен: тестовый USDC от Circle `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`. Получатель: `SOLANA_RECIPIENT`; без него 503 `no_recipient`.
- `GET /topups`, `GET /topups/{reference}`.
- `POST /topups/{reference}/confirm` `{"signature"}`: payment сам читает транзакцию (`getTransaction`) и зачисляет,
  если она успешна, содержит `reference`, а у `recipient` баланс токена `mint` вырос не меньше чем на `usdc`.
  Иначе 409 `transfer_not_valid`. Одна транзакция зачисляется один раз (409 `signature_used`). Статус: `pending` -> `credited`.

## AP2

Мандаты сделаны в духе AP2 v0.2 (`control/ap2.ts`): открытый `mandate.payment.open.1`
с ограничениями `payment.budget`, `payment.execution_date` и своим
`ge.larium.allowed_categories`; на каждый платёж закрытый `mandate.payment.1` и квитанция.
Цепочка ES256 (`control/jws.ts`): ребёнок подписывает открытый мандат с ключом агента в `cnf`, магазин подписывает
`checkout_jwt`, агент подписывает закрытый мандат над ним, payment подписывает квитанции платежа и возврата.
Это **не полное соответствие**: формат не SD-JWT VC, выборочного раскрытия нет.
Подтверждение человеком при превышении бюджета это наш шаг, AP2 его не описывает.

## Запуск

`npm start` в корне поднимает все сервисы, `npm test` запускает тесты, `npm run e2e` сквозную проверку.
Сначала `npm install` в `agent/`. Секреты из `.env` каждый сервис получает только свои (`env.ts`).
Ключ агента создаётся при первом запуске в `agent/agent-key.pem` (путь меняет `AGENT_KEY_FILE`), ключи payment
и магазинов создаются сами.

## Пополнение через Solana Pay (Devnet)

1. Платёж не прошёл с `insufficient_funds`: агент вызывает `request_topup` (если модель не вызвала, это делает код агента).
2. Ребёнок видит запрос в панели (`GET web/api/topups`, QR рисует сервер сайта) и платит тестовыми USDC в Devnet
   кошельком Phantom или Solflare.
3. Агент каждые 2 секунды вызывает `check_topup`: сам ищет транзакцию по `reference` (`getSignaturesForAddress`),
   сверяет получателя, токен и сумму (`getTransaction`), затем отдаёт подпись в `POST control/topups/{reference}/confirm`.
4. payment перепроверяет транзакцию и зачисляет виртуальные лари. Агент пишет маме и сам повторяет покупки этого хода.

Лимиты мандата остаются только в control: пополнение меняет баланс, а не бюджет мандата.
