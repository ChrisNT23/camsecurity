import crypto from 'node:crypto';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 32 * 1024 * 1024;

const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) {
        reject(err);
      } else {
        resolve(derivedKey);
      }
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const normalized = password.normalize('NFKC');
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(normalized, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export async function verifyPassword(
  password: string,
  storedHash: string
): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }
  const n = Number.parseInt(parts[1]!, 10);
  const r = Number.parseInt(parts[2]!, 10);
  const p = Number.parseInt(parts[3]!, 10);
  const salt = Buffer.from(parts[4]!, 'hex');
  const expected = Buffer.from(parts[5]!, 'hex');

  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p) || salt.length < 16 || expected.length !== SCRYPT_KEYLEN) {
    return false;
  }

  const normalized = password.normalize('NFKC');
  const derived = await scryptAsync(normalized, salt, expected.length, {
    N: n,
    r,
    p,
    maxmem: SCRYPT_MAXMEM
  });

  return crypto.timingSafeEqual(derived, expected);
}

// Hash ficticio generado en memoria al iniciar para evitar enumeración temporal de usuarios
let dummyHashPromise: Promise<string> | null = null;

export async function verifyDummyPassword(password: string): Promise<void> {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword(crypto.randomBytes(24).toString('hex'));
  }
  const dummy = await dummyHashPromise;
  await verifyPassword(password, dummy);
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generateRandomToken(byteLength = 32): string {
  return crypto.randomBytes(byteLength).toString('base64url');
}

export function generatePairingCode(): { formatted: string; normalized: string } {
  const chars: string[] = [];
  for (let i = 0; i < 8; i++) {
    const idx = crypto.randomInt(0, PAIRING_ALPHABET.length);
    chars.push(PAIRING_ALPHABET[idx]!);
  }
  const normalized = chars.join('');
  const formatted = `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
  return { formatted, normalized };
}

export function normalizePairingCode(input: string): string {
  return input.replace(/[\s\-]/g, '').toUpperCase();
}

export function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    private readonly maxAttempts: number,
    private readonly windowMs: number
  ) {}

  public checkAndRecord(key: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
    this.pruneKey(key, now);
    const timestamps = this.buckets.get(key) ?? [];
    if (timestamps.length >= this.maxAttempts) {
      const oldest = timestamps[0]!;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    timestamps.push(now);
    this.buckets.set(key, timestamps);
    return { allowed: true, retryAfterSec: 0 };
  }

  public isBlocked(key: string, now = Date.now()): { blocked: boolean; retryAfterSec: number } {
    this.pruneKey(key, now);
    const timestamps = this.buckets.get(key) ?? [];
    if (timestamps.length >= this.maxAttempts) {
      const oldest = timestamps[0]!;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return { blocked: true, retryAfterSec };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  public recordFailure(key: string, now = Date.now()): void {
    this.pruneKey(key, now);
    const timestamps = this.buckets.get(key) ?? [];
    timestamps.push(now);
    this.buckets.set(key, timestamps);
  }

  public reset(key: string): void {
    this.buckets.delete(key);
  }

  private pruneKey(key: string, now: number): void {
    const timestamps = this.buckets.get(key);
    if (!timestamps) return;
    const cutoff = now - this.windowMs;
    const valid = timestamps.filter((ts) => ts > cutoff);
    if (valid.length === 0) {
      this.buckets.delete(key);
    } else {
      this.buckets.set(key, valid);
    }
  }
}
