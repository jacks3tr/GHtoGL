'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const docsDir = path.join(__dirname, '..', 'docs');

const ctx = {
  Uint8Array, Uint16Array, Uint32Array, Int32Array, Float64Array,
  TextEncoder, TextDecoder, atob, btoa,
  crypto: globalThis.crypto,
};
ctx.self = ctx;
vm.createContext(ctx);

for (const file of ['vendor/nacl-fast.min.js', 'vendor/blake2b.js', 'seal.js']) {
  vm.runInContext(fs.readFileSync(path.join(docsDir, file), 'utf8'), ctx, { filename: file });
}

// 1. Vendored BLAKE2b matches Node crypto and RFC 7693 test vectors.
{
  const input = new Uint8Array(64);
  for (let i = 0; i < 64; i++) input[i] = i;
  const got64 = Buffer.from(ctx.blake2b(input, null, 64)).toString('hex');
  const expected64 = crypto.createHash('blake2b512').update(input).digest('hex');
  assert.strictEqual(got64, expected64, 'blake2b-512 mismatch');

  const got24 = Buffer.from(ctx.blake2b(input, null, 24)).toString('hex');
  assert.strictEqual(got24, 'aa054507b4916837a6d2b35b1ce7c525facdb7868ed55a8a', 'blake2b-24 mismatch');
}

// 2. sealSecret matches libsodium crypto_box_seal round-trip for ASCII, UTF-8, and empty values.
{
  const recipient = ctx.nacl.box.keyPair();
  const recipientPubB64 = Buffer.from(recipient.publicKey).toString('base64');

  for (const secret of ['', 'glpat-example-1234', 'github_pat_utf8_✓_🚀']) {
    const sealedB64 = ctx.sealSecret(secret, recipientPubB64);
    const sealed = Buffer.from(sealedB64, 'base64');
    const expectedLen = 32 + 16 + Buffer.byteLength(secret, 'utf8');
    assert.strictEqual(sealed.length, expectedLen, 'unexpected sealed box length');

    const epk = new Uint8Array(sealed.subarray(0, 32));
    const ciphertext = new Uint8Array(sealed.subarray(32));
    const material = new Uint8Array(64);
    material.set(epk, 0);
    material.set(recipient.publicKey, 32);
    const nonce = ctx.blake2b(material, null, 24);
    const opened = ctx.nacl.box.open(ciphertext, nonce, epk, recipient.secretKey);
    assert.ok(opened !== null, 'failed to open sealed box');
    assert.strictEqual(new TextDecoder().decode(opened), secret, 'decrypted plaintext mismatch');
  }

  // Ephemeral keys must produce distinct ciphertexts.
  const a = ctx.sealSecret('same-secret', recipientPubB64);
  const b = ctx.sealSecret('same-secret', recipientPubB64);
  assert.notStrictEqual(a, b, 'sealed boxes must use fresh ephemeral keys');
}

// 3. Invalid public key length is rejected.
assert.throws(
  () => ctx.sealSecret('x', Buffer.alloc(16).toString('base64')),
  /Unexpected public key length/,
);

console.log('ok   - seal.js crypto tests passed');
