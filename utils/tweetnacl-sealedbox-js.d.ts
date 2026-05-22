/**
 * Type declaration for tweetnacl-sealedbox-js (no upstream @types package).
 * Minimal surface — only the `seal` function used in utils/encryption.ts.
 *
 * Upstream API:
 *   sealedbox.seal(message: Uint8Array, publicKey: Uint8Array) => Uint8Array
 *   sealedbox.open(ciphertext: Uint8Array, publicKey: Uint8Array, secretKey: Uint8Array) => Uint8Array | null
 */
declare module 'tweetnacl-sealedbox-js' {
  function seal(message: Uint8Array, publicKey: Uint8Array): Uint8Array;
  function open(
    ciphertext: Uint8Array,
    publicKey: Uint8Array,
    secretKey: Uint8Array,
  ): Uint8Array | null;

  const sealedbox: {
    seal: typeof seal;
    open: typeof open;
  };

  export default sealedbox;
}
