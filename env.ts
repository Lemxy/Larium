// Каждый сервис получает только свои секреты: у агента нет токена ребёнка и ключей банка.
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

export const SECRETS: Record<string, string[]> = {
  shop: ['SHOP_TOKEN'],
  control: ['OWNER_TOKEN', 'AGENT_TOKEN', 'SHOP_TOKEN', 'INTERNAL_TOKEN'],
  payment: ['TBC_CLIENT_ID', 'TBC_CLIENT_SECRET', 'INTERNAL_TOKEN'],
  agent: ['DEEPSEEK_API_KEY', 'AGENT_TOKEN', 'AGENT_KEY_FILE'], // путь к ключу тоже режется фильтром по слову KEY
  web: ['OWNER_TOKEN', 'GEMINI_API_KEY'], // Gemini смотрит только фото жалоб
};
const SECRET = /TOKEN|KEY|SECRET|CLIENT_ID|PASSWORD/i;

export function envFor(service: string, all: Record<string, string | undefined>) {
  return Object.fromEntries(Object.entries(all).filter(([name]) => !SECRET.test(name) || SECRETS[service].includes(name)));
}

export const loadEnv = () => ({
  ...process.env,
  ...parseEnv(readFileSync(new URL('.env', import.meta.url), 'utf8')),
});
