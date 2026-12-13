const encoder = new TextEncoder();

function compareKeys(a, b) {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  if (x.length !== y.length) return x.length - y.length;
  for (let i = 0; i < x.length; i++) {
    if (x[i] !== y[i]) return x[i] - y[i];
  }
  return 0;
}

// Version 1 mirrors PostgreSQL 17 jsonb output for the operation domain.
function jsonb(value) {
  if (Array.isArray(value)) return '[' + value.map(item => jsonb(item ?? null)).join(', ') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort(compareKeys).map(key =>
      JSON.stringify(key) + ': ' + jsonb(value[key])).join(', ') + '}';
  }
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new TypeError('Version 1 payloads use integer numbers');
  }
  return JSON.stringify(value);
}

export function signatureMessage(op) {
  const prefix = [1, op.school, op.year, op.id, op.device, op.seq].map(jsonb).join(', ');
  return '[' + prefix + ', ' + op.time + '.000000, ' + jsonb(op.payload) + ']';
}

export function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function fromBase64url(value) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0));
}

export async function sign(key, message) {
  return base64url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(message)));
}

function derInteger(bytes) {
  let offset = 0;
  while (offset < bytes.length - 1 && bytes[offset] === 0) offset++;
  const integer = Array.from(bytes.subarray(offset));
  if (integer[0] & 0x80) integer.unshift(0);
  return [2, integer.length, ...integer];
}

export function rawToDer(raw) {
  if (raw.length !== 64) throw new TypeError('Invalid P-256 signature length');
  const integers = [...derInteger(raw.subarray(0, 32)), ...derInteger(raw.subarray(32))];
  return Uint8Array.from([0x30, integers.length, ...integers]);
}
