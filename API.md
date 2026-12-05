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
agent   -> control  заявка на покупку с checkout_jwt и закрытым мандатом
control -> shops    проверка товара, ключ магазина, заказ
control -> payment  платёж, возврат, ключ payment
shops   -> control  callback: товара нет
payment -> control  callback: статус платежа с квитанцией
```

MCP-сервер с инструментами `search_products`, `request_purchase`, `get_purchase` живёт в `agent/`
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

Если товара не оказалось: `POST control/callbacks/shop`
`{"purchaseId", "orderId", "status": "out_of_stock"}`.

## web

Сайт отдаёт `/` (витрина и чат мамы) и `/child` (панель ребёнка) и проксирует `/api/*`. `OWNER_TOKEN` хранит сервер сайта.
`POST /api/login` `{"password"}` ставит cookie `sid` (HttpOnly, SameSite=Strict). Без неё закрыты
`/api/mandate`, `/api/purchases`, `/api/purchases/{id}/confirm|reject`, `/api/events`.
Тоже только после входа: `GET /api/session` (проверка входа) и `GET /api/agent-key` (ключ агента для `cnf`).
`/api/chat` и `/api/chat/{sessionId}/messages` открыты.
Открыты для мамы: `GET /api/orders` (последние 6 оплаченных: название, количество, статус) и
`POST /api/orders/{id}/problem` (жалоба). После входа: `/api/purchases/{id}/dossier|refund|dispute-decline`.
Тоже открыты для витрины мамы: `GET /api/products?q=` (каталог `shops`) и `GET /api/limits` ->
`{"mandate": true, "budget", "perPurchaseLimit", "remaining", "categories", "validUntil"}` или `{"mandate": false}`: только лимиты из мандата, без покупок и подписей.
Сайт ходит в `shops` по `SHOPS_URL`. Запросы кроме GET только с `content-type: application/json`.

## control

`GET /mandate` (`OWNER_TOKEN` или `AGENT_TOKEN`), `PUT /mandate` (только `OWNER_TOKEN`)

```json
{"budget": 30000, "perPurchaseLimit": 15000,
 "categories": ["grocery", "pharmacy_otc", "household"], "validUntil": "2026-12-31",
 "spent": 650, "ap2": {"vct": "mandate.payment.open.1", "constraints": [], "iat": 0}}
```

`PUT /mandate` принимает `{"mandate": "<JWS>", "key": <JWK>}`: открытый мандат AP2 (`mandate.payment.open.1`
с четырьмя ограничениями и `cnf.jwk`, ключом агента из `GET agent/key`), подписанный ES256 ключом ребёнка. `key` (публичный, EC P-256) нужен только в первый раз:
он регистрируется и дальше не меняется. `iat` нового мандата больше, чем у действующего. Новый мандат: `spent` с нуля.
`GET` отвечает четырьмя полями выше, а также `spent`, `ap2` (документ), `signature` (JWS), `ownerKey` и `agentKey`.
Ошибки: `bad_key`, `bad_signature` (403), `bad_mandate`, `stale_mandate` (409).

`POST /purchases` (агент)

```json
{"requestId": "uuid", "shopId": "shop1", "productId": "p42", "quantity": 1, "reason": "почему выбран",
 "deliverBy": "2026-12-11", "checkout_jwt": "<JWS магазина>", "payment_mandate": "<JWS агента>"}
```

Ответ и `GET /purchases/{id}`:

```json
{"purchaseId": "...", "status": "needs_confirmation", "total": 650,
 "reasonCode": "over_limit", "product": {}}
```

`deliverBy` необязателен. `checkout_jwt` (действует 1 час) берёт у магазина MCP-сервер агента (`POST shops/checkout`),
`payment_mandate` это закрытый мандат `mandate.payment.1` с `transaction_id = sha256(checkout_jwt)`, подписанный ключом
агента из `cnf`. Неверная подпись: `rejected` с `bad_checkout` или `bad_payment_mandate`, событие `payment_blocked`.
Покупка также содержит `shopId`, `productId`, `quantity`, `reason`, `deliverBy`, `checkout`, `paymentMandate`,
`paymentMandateJws`, `paymentReceipt`, `refundReceipt`, `confirmation` (подписи или `null`). `GET /purchases` отвечает `{"purchases": [...]}`.

Повтор с тем же `requestId` возвращает ту же покупку.

| `status` | Значение |
|---|---|
| `needs_confirmation` | ждём ребёнка: `over_limit` (дороже лимита или остатка) или `unusual_quantity` (больше 3 штук) |
| `rejected` | причина в `reasonCode`: `no_mandate`, `mandate_expired`, `hidden_text`, `suspicious_description`, `category_not_allowed`, `out_of_stock`, `delivery_too_late`, `bad_checkout`, `bad_payment_mandate`; при подтверждении ещё `product_changed`, `checkout_expired`, `owner_rejected` |
| `paying` | платёж отправлен |
| `paid` | оплачено, заказ принят |
| `failed` | банк отклонил, деньги не списаны |
| `refunding` | товара нет, идёт возврат |
| `refunded` | деньги вернулись |

`POST /purchases/{id}/confirm` `{"confirmation": "<JWS>"}`: подпись ключа ребёнка над
`{"vct": "ge.larium.confirmation.1", "purchase_id", "amount": {"amount", "currency": "GEL"}, "iat"}`, не старше 10 минут.
`POST /purchases/{id}/reject` без подписи. Оба только с `OWNER_TOKEN`.
У покупки есть `confirmation` (JWS или `null`) и `paymentReceipt` (поля квитанции и `jws`, подписанный payment).

`GET /purchases` список для сайта. У покупки есть `dispute` (`{kind, note, status, createdAt, hasPhoto}` или `null`).

Жалоба после доставки (всё только с `OWNER_TOKEN`):
- `POST /purchases/{id}/dispute` `{"kind": "not_delivered" | "damaged", "note", "photo"}`: только на `paid`, одна на покупку.
  `photo` необязателен: `data:image/jpeg;base64,...` до 250 000 знаков.
- `GET /purchases/{id}/dossier` -> `{"purchase", "dispute", "events"}`: досье с фото и записями журнала.
- `POST /purchases/{id}/refund` `{"approval": "<JWS>"}`: подпись ключа ребёнка над
  `{"vct": "ge.larium.refund.1", "purchase_id", "amount", "iat"}`. Дальше `refunding` и `refunded` с `reasonCode: "dispute"`.
- `POST /purchases/{id}/dispute-decline`: отклонить жалобу.

`GET /events?after=<id>` audit log и уведомления:

```json
{"events": [{"id": 17, "at": "2026-12-05T14:00:00Z", "type": "payment_blocked",
  "purchaseId": "...", "message": "..."}]}
```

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
Для `pending` потом приходит `POST control/callbacks/payment`
`{"purchaseId", "operation": "payment" | "refund", "status", "receipt"}`. Без верной квитанции control статус не меняет.
`POST /payments/{purchaseId}/refund`, `GET /payments/{purchaseId}`, `GET /balance`.

## AP2

Мандаты сделаны в духе AP2 v0.2 (`control/ap2.ts`): открытый `mandate.payment.open.1`
с ограничениями `payment.amount_range`, `payment.budget`, `payment.execution_date` и своим
`ge.larium.allowed_categories`; на каждый платёж закрытый `mandate.payment.1` и квитанция.
Цепочка ES256 (`control/jws.ts`): ребёнок подписывает открытый мандат с ключом агента в `cnf`, магазин подписывает
`checkout_jwt`, агент подписывает закрытый мандат над ним, payment подписывает квитанции платежа и возврата.
Это **не полное соответствие**: формат не SD-JWT VC, выборочного раскрытия нет.
Подтверждение человеком при превышении лимита это наш шаг, AP2 его не описывает.

## Запуск

`npm start` в корне поднимает все сервисы, `npm test` запускает тесты, `npm run e2e` сквозную проверку.
Сначала `npm install` в `agent/`. Секреты из `.env` каждый сервис получает только свои (`env.ts`).
Ключ агента создаётся при первом запуске в `agent/agent-key.pem` (путь меняет `AGENT_KEY_FILE`), ключи payment
и магазинов создаются сами.

## Позже

Пополнение через Solana: описать после того, как заработает основной сценарий.
