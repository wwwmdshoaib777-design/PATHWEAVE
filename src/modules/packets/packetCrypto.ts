export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;

export class PacketCryptoUnavailableError extends Error {
  constructor(
    message = 'Web Crypto SHA-256 is unavailable in this context. Open PATHWEAVE over HTTPS (or localhost) to verify learning packets.'
  ) {
    super(message);
    this.name = 'PacketCryptoUnavailableError';
  }
}

export function isWebCryptoAvailable(): boolean {
  return (
    typeof globalThis !== 'undefined' &&
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.subtle !== 'undefined' &&
    typeof globalThis.crypto.subtle.digest === 'function'
  );
}

function serializeCanonicalValue(value: unknown, seen: WeakSet<object>): string {
  if (value === null) {
    return 'null';
  }

  const valueType = typeof value;
  if (valueType === 'boolean') {
    return value ? 'true' : 'false';
  }

  if (valueType === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new Error('Packet payload contains a non-finite number (NaN or Infinity).');
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }

  if (valueType === 'string') {
    return JSON.stringify(value);
  }

  if (valueType !== 'object') {
    throw new Error(`Unsupported value type "${valueType}" in canonical packet serialization.`);
  }

  const obj = value as object;
  if (seen.has(obj)) {
    throw new Error('Circular reference detected during canonical packet serialization.');
  }
  seen.add(obj);

  try {
    if (Array.isArray(value)) {
      const serializedItems = value.map((item) =>
        item === undefined ? 'null' : serializeCanonicalValue(item, seen)
      );
      return `[${serializedItems.join(',')}]`;
    }

    if (value instanceof Date) {
      if (!Number.isFinite(value.getTime())) {
        throw new Error('Packet payload contains an invalid Date value.');
      }
      return JSON.stringify(value.toISOString());
    }

    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries: string[] = [];

    for (const key of sortedKeys) {
      const propValue = record[key];
      if (propValue === undefined) {
        continue;
      }
      entries.push(`${JSON.stringify(key)}:${serializeCanonicalValue(propValue, seen)}`);
    }

    return `{${entries.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Deterministic canonical JSON serialization:
 * - Recursively sorts object keys by UTF-16 code unit order.
 * - Omits object properties with value `undefined` to match JSON round-trip output.
 * - Produces compact UTF-8 JSON with zero superfluous whitespace.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === undefined) {
    throw new Error('Cannot canonicalize an undefined packet payload.');
  }
  return serializeCanonicalValue(value, new WeakSet<object>());
}

function bytesToLowerHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value.trim());
}

/**
 * Constant-time hex digest comparison (case-insensitive after strict length check).
 */
export function constantTimeHexEqual(a: string, b: string): boolean {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (left.length !== 64 || right.length !== 64) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < 64; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Computes a lowercase hex SHA-256 digest using Web Crypto `crypto.subtle`.
 * Fails safely with `PacketCryptoUnavailableError` when `crypto.subtle` is absent.
 */
export async function computeSha256Hex(input: string | Uint8Array): Promise<string> {
  if (!isWebCryptoAvailable()) {
    throw new PacketCryptoUnavailableError();
  }

  const encoded = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(encoded.byteLength);
  copy.set(encoded);

  const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return bytesToLowerHex(new Uint8Array(hashBuffer));
}

export async function computeCanonicalSha256(value: unknown): Promise<string> {
  const canonical = canonicalizeJson(value);
  return computeSha256Hex(canonical);
}

export interface Sha256VerificationResult {
  valid: boolean;
  computedDigest: string | null;
  error?: string;
}

export async function verifyCanonicalSha256(
  value: unknown,
  expectedDigest: string
): Promise<Sha256VerificationResult> {
  if (!isValidSha256Hex(expectedDigest)) {
    return {
      valid: false,
      computedDigest: null,
      error: 'Declared SHA-256 integrity hash is malformed.',
    };
  }

  try {
    const computedDigest = await computeCanonicalSha256(value);
    const valid = constantTimeHexEqual(computedDigest, expectedDigest);
    if (!valid) {
      return {
        valid: false,
        computedDigest,
        error: 'SHA-256 integrity check failed. Packet appears corrupted or modified.',
      };
    }
    return { valid: true, computedDigest };
  } catch (error) {
    if (error instanceof PacketCryptoUnavailableError) {
      return {
        valid: false,
        computedDigest: null,
        error: error.message,
      };
    }
    return {
      valid: false,
      computedDigest: null,
      error: 'Unable to compute SHA-256 integrity digest for this packet.',
    };
  }
}

export function formatShortFingerprint(digest: string): string {
  const clean = digest.trim().toUpperCase();
  if (clean.length < 16) {
    return clean;
  }
  return `${clean.slice(0, 8)}…${clean.slice(-8)}`;
}
