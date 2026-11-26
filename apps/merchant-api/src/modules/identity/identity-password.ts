import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(argon2);
const label = '$argon2id$v=19$m=65536,t=3,p=1$';
const base64 = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/u, '');

async function passwordKey(password: string, salt: Buffer): Promise<Buffer> {
  return derive('argon2id', {
    message: Buffer.from(password, 'utf8'),
    nonce: salt,
    parallelism: 1,
    tagLength: 32,
    memory: 65536,
    passes: 3,
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await passwordKey(password, salt);
  return label + base64(salt) + '$' + base64(key);
}

export async function matchesPassword(
  password: string,
  encoded: string,
): Promise<boolean> {
  if (!encoded.startsWith(label)) return false;
  const parts = encoded.slice(label.length).split('$');
  const [encodedSalt, encodedKey] = parts;
  if (parts.length !== 2 || !encodedSalt || !encodedKey) return false;
  const salt = Buffer.from(encodedSalt, 'base64');
  const key = Buffer.from(encodedKey, 'base64');
  if (
    salt.length !== 16 ||
    key.length !== 32 ||
    base64(salt) !== encodedSalt ||
    base64(key) !== encodedKey
  )
    return false;
  return timingSafeEqual(key, await passwordKey(password, salt));
}
