import * as pgp from 'openpgp';
import { Failure } from './request.mjs';

const limit = 16 * 1024;

export async function encryptHealth(detail, publicKey) {
  const encryptionKeys = await pgp.readKey({ binaryKey: new Uint8Array(publicKey) });
  const result = await pgp.encrypt({
    message: await pgp.createMessage({ text: detail }), encryptionKeys, format: 'binary',
    config: { preferredCompressionAlgorithm: pgp.enums.compression.uncompressed },
  });
  if (result.byteLength > limit) throw new Failure(400,'health_reason_too_long');
  return Buffer.from(result);
}

export async function decryptHealth(ciphertext, armoredKey) {
  const decryptionKeys = await pgp.readPrivateKey({ armoredKey });
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(ciphertext)); controller.close(); },
  });
  try {
    const message = await pgp.readMessage({ binaryMessage: stream });
    const { data } = await pgp.decrypt({ message,decryptionKeys,format:'binary',
      config: { maxDecompressedMessageSize: limit } });
    const reader = data.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Failure(422,'health_reason_too_long');
      }
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure(422,'health_reason_unreadable');
  }
}
