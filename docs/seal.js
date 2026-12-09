// Encrypts a value for the GitHub "create or update a repository secret" API,
// which expects a libsodium sealed box (crypto_box_seal) in base64.
// Uses the vendored tweetnacl (nacl) and blakejs (blake2b) globals.
(function (root) {
  'use strict';

  function fromBase64(text) {
    var bin = atob(text);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function toBase64(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  root.sealSecret = function (value, publicKeyBase64) {
    var nacl = root.nacl;
    var recipient = fromBase64(publicKeyBase64);
    if (recipient.length !== nacl.box.publicKeyLength) throw new Error('Unexpected public key length');
    var ephemeral = nacl.box.keyPair();

    // A sealed box derives its nonce from both public keys.
    var material = new Uint8Array(ephemeral.publicKey.length + recipient.length);
    material.set(ephemeral.publicKey, 0);
    material.set(recipient, ephemeral.publicKey.length);
    var nonce = root.blake2b(material, null, nacl.box.nonceLength);

    var boxed = nacl.box(new TextEncoder().encode(value), nonce, recipient, ephemeral.secretKey);
    var sealed = new Uint8Array(ephemeral.publicKey.length + boxed.length);
    sealed.set(ephemeral.publicKey, 0);
    sealed.set(boxed, ephemeral.publicKey.length);
    return toBase64(sealed);
  };
})(typeof self !== 'undefined' ? self : this);
