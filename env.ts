// Каждый сервис получает только свои секреты: у агента нет токена ребёнка и ключей банка.
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

export const SECRETS: Record<string, string[]> = {
  shop: ['SHOP_TOKEN'],
  control: ['OWNER_TOKEN', 'AGENT_TOKEN', 'SHOP_TOKEN', 'INTERNAL_TOKEN'],
  payment: ['TBC_CLIENT_ID', 'TBC_CLIENT_SECRET', 'INTERNAL_TOKEN'],
  agent: ['GROQ_API_KEY', 'GROQ_API_KEY_*', 'AGENT_TOKEN', 'AGENT_KEY_FILE'], // путь к ключу тоже режется фильтром по слову KEY
  web: ['OWNER_TOKEN', 'CHILD_PASSWORD'],
};
const SECRET = /TOKEN|KEY|SECRET|CLIENT_ID|PASSWORD/i;

export function envFor(service: string, all: Record<string, string | undefined>) {
  return Object.fromEntries(Object.entries(all).filter(([name]) => !SECRET.test(name) || SECRETS[service].some((s) => s.endsWith('*') ? name.startsWith(s.slice(0, -1)) : s === name)));
}

export const loadEnv = () => ({
  ...process.env,
  ...parseEnv(readFileSync(new URL('.env', import.meta.url), 'utf8')),
});
