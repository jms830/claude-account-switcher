/**
 * Libsodium sealed-box encryption for GitHub Actions secrets.
 *
 * GitHub requires repository secrets to be sealed-box-encrypted with the
 * repo's public key before submission to the REST API:
 *   PUT /repos/{owner}/{repo}/actions/secrets/{secret_name}
 *
 * The pair `tweetnacl` + `tweetnacl-sealedbox-js` is the JS path explicitly
 * recommended by GitHub's API docs (Actions Secrets section).
 *
 * MV3 SAFETY: Both libraries are pure JS, contain no `eval`/`Function()`,
 * and are bundled into the service worker and popup at build time by WXT.
 * No remote code is loaded at runtime, satisfying Manifest V3 CSP.
 *
 * WXT BEHAVIOR: This module lives at `utils/` (NOT `entrypoints/`) so WXT's
 * entrypoint auto-discovery never tries to register it. It is consumed only
 * via standard TypeScript imports from the background service worker.
 */

import nacl from 'tweetnacl';
import sealedbox from 'tweetnacl-sealedbox-js';

/**
 * Encrypts plaintext with a repo's libsodium public key.
 *
 * @param publicKeyBase64 - base64-encoded 32-byte X25519 public key from
 *                          `GET /repos/{owner}/{repo}/actions/secrets/public-key`
 * @param plaintext       - secret value (e.g. a Claude sessionKey string)
 * @returns                 base64-encoded sealed-box ciphertext, ready to
 *                          submit as `encrypted_value` to GitHub's API
 *
 * VERIFICATION FIXTURE (not a runtime test — for manual verification):
 *   Given GitHub's reference test key from their API docs:
 *     publicKeyBase64 = '2Sg8iYjAxxmI2LvUXpJjkYrMxURPc8r+dB7TJyvvcCU='
 *     plaintext       = 'plain-text-secret'
 *   The output should be:
 *     - base64-decoded length > 48 bytes (16-byte ephemeral pubkey +
 *       16-byte poly1305 tag + 17-byte plaintext)
 *     - valid base64 (matches /^[A-Za-z0-9+/]+=*$/)
 *     - non-deterministic (random ephemeral keypair per call)
 *
 * @see https://docs.github.com/en/rest/actions/secrets#create-or-update-a-repository-secret
 */
export function encryptSecret(publicKeyBase64: string, plaintext: string): string {
  // Sanity-check inputs before crypto calls — fail loudly on misuse.
  if (!publicKeyBase64 || typeof publicKeyBase64 !== 'string') {
    throw new Error('encryptSecret: publicKeyBase64 must be a non-empty string');
  }
  if (typeof plaintext !== 'string') {
    throw new Error('encryptSecret: plaintext must be a string');
  }

  // 1. Decode the base64 public key into raw bytes.
  const keyBytes = Uint8Array.from(atob(publicKeyBase64), (c) => c.charCodeAt(0));
  if (keyBytes.length !== nacl.box.publicKeyLength) {
    throw new Error(
      `encryptSecret: public key must decode to ${nacl.box.publicKeyLength} bytes ` +
        `(got ${keyBytes.length}). Verify it came from the GitHub public-key endpoint.`,
    );
  }

  // 2. Encode the plaintext as UTF-8 bytes.
  const messageBytes = new TextEncoder().encode(plaintext);

  // 3. Sealed-box encrypt (generates ephemeral keypair internally).
  const encryptedBytes = sealedbox.seal(messageBytes, keyBytes);

  // 4. Base64-encode for transport. Use Array.from to avoid call-stack
  //    overflow on String.fromCharCode with large typed arrays.
  return btoa(String.fromCharCode(...Array.from(encryptedBytes)));
}
