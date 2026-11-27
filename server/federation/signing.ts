import crypto from 'crypto';

/**
 * HMAC request signing between sites.
 *
 * The signature covers sender, receiver, timestamp, method, path and a hash of the body, so a
 * captured request cannot be replayed to another site, to another endpoint, with another body,
 * or outside the allowed clock window.
 */

export const HEADER_FROM = 'x-fed-from';
export const HEADER_TO = 'x-fed-to';
export const HEADER_TIMESTAMP = 'x-fed-timestamp';
export const HEADER_SIGNATURE = 'x-fed-signature';

export interface SignatureInput {
  from: string;
  to: string;
  timestamp: number;
  method: string;
  path: string;
  body: Buffer | string;
}

function canonicalString(input: SignatureInput): string {
  const bodyHash = crypto.createHash('sha256').update(input.body).digest('hex');
  return [input.from, input.to, input.timestamp, input.method.toUpperCase(), input.path, bodyHash].join('\n');
}

export function sign(secret: string, input: SignatureInput): string {
  return crypto.createHmac('sha256', secret).update(canonicalString(input)).digest('hex');
}

export function verify(secret: string, input: SignatureInput, signature: string): boolean {
  const expected = Buffer.from(sign(secret, input), 'hex');
  const actual = Buffer.from(signature, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function signedHeaders(secret: string, input: Omit<SignatureInput, 'timestamp'>): Record<string, string> {
  const timestamp = Date.now();
  return {
    [HEADER_FROM]: input.from,
    [HEADER_TO]: input.to,
    [HEADER_TIMESTAMP]: String(timestamp),
    [HEADER_SIGNATURE]: sign(secret, { ...input, timestamp }),
  };
}
