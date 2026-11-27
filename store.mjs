import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, createCipheriv, createDecipheriv, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

export const token = () => randomBytes(24).toString('hex');
export const digest = value => createHash('sha256').update(value).digest('hex');
const scrypt = promisify(derive);
export async function passwordHash(password, salt = token()) {
  const key = await scrypt(password, salt, 64);
  return salt + ':' + key.toString('hex');
}
export async function matches(password, hash) {
  const candidate = await passwordHash(password, hash.split(':')[0]);
  return timingSafeEqual(Buffer.from(candidate), Buffer.from(hash));
}
const dir = resolve(process.env.DATA_DIR || 'data');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const keyFile = join(dir, 'profile.key');
try { writeFileSync(keyFile, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
catch (error) { if (error.code !== 'EEXIST') throw error; }
const key = readFileSync(keyFile);
if (key.length !== 32) throw Error('Invalid profile encryption key');
export function seal(profile) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(profile), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}
export function open(blob) {
  const bytes = Buffer.from(blob, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0,12));
  cipher.setAuthTag(bytes.subarray(12,28));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]));
}
export const db = new DatabaseSync(join(dir, 'ledger.sqlite'));
db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA foreign_keys=ON;
  PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS merchants (
    id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, hash TEXT NOT NULL, name TEXT NOT NULL,
    profile TEXT, api_hash TEXT UNIQUE
  );
  CREATE TABLE IF NOT EXISTS sessions (
    hash TEXT PRIMARY KEY, merchant INTEGER NOT NULL REFERENCES merchants, expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS links (
    id TEXT PRIMARY KEY, merchant INTEGER NOT NULL REFERENCES merchants, title TEXT NOT NULL, amount INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY, merchant INTEGER NOT NULL REFERENCES merchants, ref TEXT NOT NULL, title TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK(amount>0), profile TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
    utr TEXT, created INTEGER NOT NULL, reviewed INTEGER, UNIQUE(merchant,ref)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS confirmed_ref ON payments(merchant,utr) WHERE status='paid';
  CREATE INDEX IF NOT EXISTS ledger_by_merchant ON payments(merchant,created DESC);
`);
export const one = (sql,...args) => db.prepare(sql).get(...args);
export const all = (sql,...args) => db.prepare(sql).all(...args);
export const run = (sql,...args) => db.prepare(sql).run(...args);
