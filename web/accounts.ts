// Аккаунты сайта: родитель и ребёнок, связанные кодом родителя. Пароли только в виде scrypt-хэша.
// Одна установка = одна семья: мандат, покупки и журнал в control общие, вторую семью пускать некуда.
// shortcut: нет смены и восстановления пароля; несколько семей потребуют familyId в control и agent.
import { randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

export type Role = 'parent' | 'child';
const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
const LOGIN = /^[a-z0-9_.-]{3,32}$/;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // без 0/O и 1/I: код диктуют по телефону

export function openAccounts(path: string) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE IF NOT EXISTS users (role TEXT PRIMARY KEY, login TEXT UNIQUE NOT NULL, salt BLOB NOT NULL, hash BLOB NOT NULL, code TEXT)');
  const byRole = (role: Role) => db.prepare('SELECT * FROM users WHERE role = ?').get(role) as any;
  const byLogin = (login: string) => db.prepare('SELECT * FROM users WHERE login = ?').get(login) as any;
  const clean = (login: unknown) => String(login ?? '').trim().toLowerCase();

  return {
    // Возвращает код ошибки или null.
    async register({ role, login, password, code }: Record<string, unknown>): Promise<string | null> {
      const name = clean(login);
      if (role !== 'parent' && role !== 'child') return 'bad_role';
      if (!LOGIN.test(name)) return 'bad_login';
      if (typeof password !== 'string' || password.length < 8 || password.length > 200) return 'weak_password';
      if (role === 'child' && String(code ?? '').trim().toUpperCase() !== byRole('parent')?.code) return 'bad_code';
      const salt = randomBytes(16);
      const hash = await derive(password, salt, 32);
      // Проверки после await: между ними и INSERT нет пауз, два запроса не проскочат.
      if (byRole(role)) return role === 'parent' ? 'parent_exists' : 'child_exists';
      if (byLogin(name)) return 'login_taken';
      const invite = role === 'parent' ? Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('') : null;
      db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?)').run(role, name, salt, hash, invite);
      return null;
    },
    async login(login: unknown, password: unknown): Promise<Role | null> {
      const user = byLogin(clean(login));
      // Хэш считаем и для неизвестного логина, чтобы время ответа его не выдавало.
      const hash = await derive(String(password ?? '').slice(0, 200), user ? Buffer.from(user.salt) : Buffer.alloc(16), 32);
      return user && timingSafeEqual(hash, Buffer.from(user.hash)) ? user.role : null;
    },
    // Что показать вошедшему: родителю его код, обоим логин второй стороны.
    profile(role: Role) {
      const [parent, child] = [byRole('parent'), byRole('child')];
      return role === 'parent'
        ? { login: parent.login, code: parent.code, child: child?.login ?? null }
        : { login: child.login, parent: parent.login };
    },
    close: () => db.close(),
  };
}
