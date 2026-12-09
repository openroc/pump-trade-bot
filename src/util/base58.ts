/**
 * Minimal base58 (Bitcoin alphabet) codec.
 *
 * Implemented locally so the bot has no extra runtime dependency for
 * decoding Solana secret keys, and so the decode path can reject malformed
 * input before it reaches the keypair code.
 */
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MAP: Record<string, number> = {};
for (let i = 0; i < ALPHABET.length; i++) MAP[ALPHABET[i]] = i;

export function base58Decode(input: string): Uint8Array {
  if (!input.length) return new Uint8Array(0);
  // Leading '1' characters are leading zero bytes; they are not part of the
  // numeric value, so they are counted separately.
  let leadingZeros = 0;
  while (leadingZeros < input.length && input[leadingZeros] === '1') leadingZeros++;
  const rest = input.slice(leadingZeros);

  const bytes: number[] = [];
  for (const ch of rest) {
    const val = MAP[ch];
    if (val === undefined) throw new Error(`invalid base58 character: ${ch}`);
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  // The numeric part is big-endian; the leading zero bytes come first.
  const numeric = bytes.reverse();
  const out = new Uint8Array(leadingZeros + numeric.length);
  out.set(numeric, leadingZeros);
  return out;
}

export function base58Encode(bytes: Uint8Array): string {
  if (!bytes.length) return '';
  const digits: number[] = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '';
  for (let k = 0; k < bytes.length && bytes[k] === 0; k++) out += '1';
  for (let i = digits.length - 1; i >= 0; i--) out += ALPHABET[digits[i]];
  return out;
}
