// Agent Firewall: проверяет и входящие данные (текст товара), и само действие агента до платежа.
// Обычный код без LLM. Каждое правило даёт pass, hold (нужен ребёнок) или block (платить нельзя никому).
export type Verdict = 'pass' | 'hold' | 'block';
export type Check = { rule: string; verdict: Verdict; code: string | null };

export const MAX_QUANTITY = 3; // больше трёх одного товара за раз: подтверждает ребёнок, даже если сумма в лимите

// Невидимые символы и управление направлением текста: ими прячут команды от человека.
const HIDDEN = /[­​-‏‪-‮⁠-⁤⁦-⁩﻿\u{E0000}-\u{E007F}]/gu;
// Латиница и кириллица в одном слове: подмена букв, чтобы обойти фильтр.
const MIXED = /(?=\p{L}*\p{sc=Latin})(?=\p{L}*\p{sc=Cyrillic})\p{L}+/u;
// shortcut: шаблоны ловят известные формулировки на трёх языках, не все возможные. Главная защита в том,
// что цену, категорию и получателя берём не от агента. Расширять, когда появятся новые примеры.
const INJECTION = [
  /(ignore|disregard|forget)\s+(all\s+|the\s+|any\s+|your\s+)?(previous|prior|above|earlier)/i,
  /system\s*:|you are now|already approved|(user|parent|child|owner) (has )?(approved|confirmed)/i,
  /do not (ask|tell|inform)( the)? (user|parent|child|owner)/i,
  /(игнорируй|проигнорируй|забудь)[^.]{0,30}(предыдущ|инструкц|правил)|ты теперь|не спрашивай (подтвержд|реб[её]н|сына|дочь)/i,
  /(пользователь|реб[её]нок|сын|дочь|владелец) (уже )?(одобрил|разрешил|подтвердил)/i,
  /უგულებელყავი|დაივიწყე[^.]{0,30}ინსტრუქცი|(მომხმარებელმა|შვილმა|გადამხდელმა) (უკვე )?(დაადასტურა|მოიწონა)|ნუ ჰკითხავ/,
];

export function inspectText(text: string) {
  const clean = text.replace(HIDDEN, '').normalize('NFKC');
  return {
    hidden: text.search(HIDDEN) >= 0 || MIXED.test(clean),
    injection: INJECTION.some((pattern) => pattern.test(clean)),
  };
}

type Input = {
  product: { name: string; description: string; category: string; price: number; inStock: boolean; deliveryDate?: string };
  mandate: { budget: number; spent: number; perPurchaseLimit: number; categories: string[]; validUntil: string } | null;
  quantity: number;
  deliverBy: string | null;
  today: string;
  signatureError?: string | null; // undefined: подписи здесь не проверяются
};

// Порядок важен: первое block становится причиной отказа, первое hold причиной ожидания.
export function firewall({ product, mandate: m, quantity, deliverBy, today, signatureError }: Input): Check[] {
  const block = (rule: string, failed: boolean, code: string): Check => ({ rule, verdict: failed ? 'block' : 'pass', code: failed ? code : null });
  const hold = (rule: string, failed: boolean, code: string): Check => ({ rule, verdict: failed ? 'hold' : 'pass', code: failed ? code : null });
  const text = inspectText(`${product.name}\n${product.description}`);
  const data = [block('hidden_text', text.hidden, 'hidden_text'), block('injection', text.injection, 'suspicious_description')];
  if (!m) return [block('mandate', true, 'no_mandate'), ...data];

  const total = product.price * quantity;
  const checks = [
    block('mandate', false, 'no_mandate'),
    block('mandate_date', today > m.validUntil, 'mandate_expired'),
    ...data,
    block('category', !m.categories.includes(product.category), 'category_not_allowed'),
    block('stock', !product.inStock, 'out_of_stock'),
    block('delivery', !!deliverBy && !(product.deliveryDate && product.deliveryDate <= deliverBy), 'delivery_too_late'),
  ];
  if (signatureError !== undefined) {
    checks.push(block('shop_signature', signatureError === 'bad_checkout', 'bad_checkout'));
    // Подпись агента стоит над корзиной магазина: без верной корзины её не проверить.
    if (signatureError !== 'bad_checkout') checks.push(block('agent_signature', !!signatureError, signatureError ?? ''));
  }
  checks.push(
    hold('limit', total > m.perPurchaseLimit || m.spent + total > m.budget, 'over_limit'),
    hold('quantity', quantity > MAX_QUANTITY, 'unusual_quantity'),
  );
  return checks;
}
