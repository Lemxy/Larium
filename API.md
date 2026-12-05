# Формат API между частями

## Общее

- HTTP + JSON. Порты: `web` 3000, `shops` 4001, `agent` 4002, `control` 4003, `payment` 4004.
- Деньги: целые тетри (`15000` = 150 GEL). Даты: ISO 8601.
- Ошибка: код 4xx/5xx и `{"error": {"code": "...", "message": "..."}}`.
- Категории: `grocery`, `pharmacy_otc`, `household`, `pharmacy_rx` (всегда вне мандата), `other`.

Кто кого вызывает:

```
web     -> agent    чат
web     -> control  мандат, подтверждение, журнал
agent   -> shops    поиск (только чтение)
agent   -> control  заявка на покупку
control -> shops    проверка товара, заказ
control -> payment  платёж, возврат
shops   -> control  callback: товара нет
payment -> control  callback: статус платежа
```

MCP-сервер с инструментами `search_products`, `request_purchase`, `get_purchase` живёт в `agent/`
и оборачивает HTTP.

## Безопасность

- Чтение (`GET /mandate`, `/purchases`, `/events`) требует `OWNER_TOKEN` или `AGENT_TOKEN`.
- Подозрительный текст в описании товара: `rejected`, `suspicious_description`, событие `payment_blocked`.
- Агент передаёт только `shopId`, `productId`, `quantity`. Цену, категорию и получателя `control`
  берёт сам из магазина и своих настроек. Текст из описания товара на сумму и получателя не влияет.
- Менять мандат и подтверждать покупку может только запрос с `Authorization: Bearer <OWNER_TOKEN>`.
  Это токен ребёнка, у `agent` его нет.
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

`POST /orders` `{"purchaseId", "shopId", "productId", "quantity"}` -> `{"orderId", "status": "accepted"}`.
Повтор с тем же `purchaseId` не создаёт второй заказ.

Если товара не оказалось: `POST control/callbacks/shop`
`{"purchaseId", "orderId", "status": "out_of_stock"}`.

## web

Сайт отдаёт `/` (чат мамы) и `/child` (панель ребёнка) и проксирует `/api/*`. `OWNER_TOKEN` хранит сервер сайта.
`POST /api/login` `{"password"}` ставит cookie `sid` (HttpOnly, SameSite=Strict). Без неё закрыты
`/api/mandate`, `/api/purchases`, `/api/purchases/{id}/confirm|reject`, `/api/events`.
`/api/chat` и `/api/chat/{sessionId}/messages` открыты. Запросы кроме GET только с `content-type: application/json`.

## control

`GET /mandate`, `PUT /mandate` (только `OWNER_TOKEN`)

```json
{"budget": 30000, "perPurchaseLimit": 15000,
 "categories": ["grocery", "pharmacy_otc", "household"], "validUntil": "2026-12-31",
 "spent": 650, "ap2": {"vct": "mandate.payment.open.1", "constraints": [], "iat": 0}}
```

`PUT` принимает первые четыре поля и создаёт новый мандат: `spent` начинается с нуля.
`spent` и `ap2` только для чтения.

`POST /purchases` (агент)

```json
{"requestId": "uuid", "shopId": "shop1", "productId": "p42", "quantity": 1, "reason": "почему выбран",
 "deliverBy": "2026-12-11"}
```

Ответ и `GET /purchases/{id}`:

```json
{"purchaseId": "...", "status": "needs_confirmation", "total": 650,
 "reasonCode": "over_limit", "product": {}}
```

`deliverBy` необязателен. Покупка также содержит `shopId`, `productId`, `quantity`, `reason`,
`paymentMandate` и `paymentReceipt` (или `null`). `GET /purchases` отвечает `{"purchases": [...]}`.

Повтор с тем же `requestId` возвращает ту же покупку.

| `status` | Значение |
|---|---|
| `needs_confirmation` | дороже лимита или остатка бюджета, ждём ребёнка |
| `rejected` | причина в `reasonCode`: категория, срок мандата, нет в наличии, доставка позже срока, изменилась цена, отказ |
| `paying` | платёж отправлен |
| `paid` | оплачено, заказ принят |
| `failed` | банк отклонил, деньги не списаны |
| `refunding` | товара нет, идёт возврат |
| `refunded` | деньги вернулись |

`POST /purchases/{id}/confirm`, `POST /purchases/{id}/reject` (только `OWNER_TOKEN`).

`GET /purchases` список для сайта.

`GET /events?after=<id>` audit log и уведомления:

```json
{"events": [{"id": 17, "at": "2026-12-05T14:00:00Z", "type": "payment_blocked",
  "purchaseId": "...", "message": "..."}]}
```

## agent

`POST /chat` `{"sessionId", "message"}` -> `{"ok": true}`

`GET /chat/{sessionId}/messages?after=<id>`

```json
{"messages": [{"id": 3, "role": "agent", "text": "...", "purchaseId": "..."}]}
```

Сайт опрашивает раз в 1-2 секунды. Так агент может сам написать о возврате и предложить замену.

## payment (сайту и магазинам не нужен)

`POST /payments` `{"purchaseId", "amount", "description"}`. Для каждой операции `payment` создаёт свой случайный `transferExternalId` и хранит его у себя.
Платёж и возврат отвечают `{"status": "success" | "failed" | "pending"}`.
Для `pending` потом приходит `POST control/callbacks/payment`
`{"purchaseId", "operation": "payment" | "refund", "status"}`.
`POST /payments/{purchaseId}/refund`, `GET /payments/{purchaseId}`, `GET /balance`.

## AP2

Мандаты сделаны в духе AP2 v0.2 (`control/ap2.ts`): открытый `mandate.payment.open.1`
с ограничениями `payment.amount_range`, `payment.budget`, `payment.execution_date` и своим
`ge.larium.allowed_categories`; на каждый платёж закрытый `mandate.payment.1` и квитанция.
Это **не полное соответствие**: нет SD-JWT, подписей ES256, `cnf`, `checkout_jwt` и подписанных квитанций.
Подтверждение человеком при превышении лимита это наш шаг, AP2 его не описывает.

## Запуск

`npm start` в корне поднимает все сервисы, `npm test` запускает тесты, `npm run e2e` сквозную проверку.
Сначала `npm install` в `agent/`. Секреты из `.env` каждый сервис получает только свои (`env.ts`).

## Позже

Пополнение через Solana: описать после того, как заработает основной сценарий.
