import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function planeOrigin(plane) {
  return new URL((plane === 'parent' && process.env.PARENT_ORIGIN) || process.env.PUBLIC_ORIGIN).origin;
}

function mailKey() {
  const hex = process.env.MAIL_LINK_KEY;
  if (!/^[\da-f]{64}$/i.test(hex ?? '')) throw new Error('Missing mail link encryption key');
  return Buffer.from(hex,'hex');
}

export function seal(value) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',mailKey(),nonce);
  const ciphertext = Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
  return Buffer.concat([nonce,cipher.getAuthTag(),ciphertext]).toString('base64url');
}

export function unseal(value) {
  const bytes = Buffer.from(value,'base64url');
  const cipher = createDecipheriv('aes-256-gcm',mailKey(),bytes.subarray(0,12));
  cipher.setAuthTag(bytes.subarray(12,28));
  return Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]).toString('utf8');
}
