/**
 * Secrets at rest and short-lived signed values.
 *
 * - Slack bot tokens are stored AES-256-GCM encrypted with SECRETS_KEY
 *   (`v1:<base64url(iv | tag | ciphertext)>`). Rotating the key means
 *   reconnecting the workspaces.
 * - OAuth `state` is an HMAC-signed, expiring payload, so the callback knows
 *   which organization and admin started the install without a session.
 * - Teams link codes are short, human-typeable and stored only as a hash.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class SecretBox {
  private readonly key: Buffer;
  private readonly stateKey: Buffer;

  /** `key`: 32 bytes, base64-encoded (`openssl rand -base64 32`). */
  constructor(key: string) {
    const raw = Buffer.from(key, "base64");
    if (raw.length !== 32) throw new Error("SECRETS_KEY must be 32 bytes, base64-encoded");
    this.key = raw;
    // Separate key for signatures, so a ciphertext can never double as a MAC.
    this.stateKey = createHmac("sha256", raw).update("cloudsnip:state").digest();
  }

  seal(plaintext: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return `${VERSION}:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
  }

  open(sealed: string): string {
    const [version, payload] = sealed.split(":", 2);
    if (version !== VERSION || !payload) throw new Error("Unknown secret format");
    const buf = Buffer.from(payload, "base64url");
    const iv = buf.subarray(0, IV_BYTES);
    const tag = buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(buf.subarray(IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
  }

  /** Sign `data` with an expiry. The result is URL-safe. */
  sign(data: Record<string, string>, ttlMs: number, now = Date.now()): string {
    const body = Buffer.from(JSON.stringify({ ...data, exp: now + ttlMs })).toString("base64url");
    return `${body}.${this.mac(body)}`;
  }

  /** The signed data, or null if it was tampered with or has expired. */
  verify(token: string, now = Date.now()): Record<string, string> | null {
    const [body, mac] = token.split(".", 2);
    if (!body || !mac) return null;
    const expected = Buffer.from(this.mac(body));
    const given = Buffer.from(mac);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    try {
      const { exp, ...data } = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      if (typeof exp !== "number" || exp < now) return null;
      return data as Record<string, string>;
    } catch {
      return null;
    }
  }

  private mac(body: string) {
    return createHmac("sha256", this.stateKey).update(body).digest("base64url");
  }
}

/** No 0/O, 1/I/L: codes get read aloud and typed by hand. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** e.g. `K7PM-Q2XD`. About 40 bits; valid for minutes and single use. */
export function generateLinkCode(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** Case, spaces and the dash don't matter when the code is typed back. */
export function hashLinkCode(code: string): string {
  const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return createHash("sha256").update(normalized).digest("hex");
}
