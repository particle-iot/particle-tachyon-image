/**
 * ed25519 manifest signing + verification.
 *
 * The signature covers the JCS-canonical bytes of the manifest with
 * `signing.signature` blanked to "". Node's native crypto handles ed25519
 * (algorithm = null), so no third-party crypto dependency.
 */
import { createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify, KeyObject } from 'node:crypto';
import { canonicalize } from './jcs';
import type { ParticleImageV1 } from '../manifest/particleImageV1';

/** The exact bytes that get signed: JCS(manifest with signing.signature=""). */
export function signingBytes(manifest: ParticleImageV1): Buffer {
  const clone = JSON.parse(JSON.stringify(manifest)) as ParticleImageV1;
  clone.signing = { ...clone.signing, signature: '' };
  return Buffer.from(canonicalize(clone), 'utf8');
}

function toPrivateKey(key: string | Buffer | KeyObject): KeyObject {
  return key instanceof KeyObject ? key : createPrivateKey(key);
}
function toPublicKey(key: string | Buffer | KeyObject): KeyObject {
  return key instanceof KeyObject ? key : createPublicKey(key);
}

/** Sign in place: sets manifest.signing.signature (base64) and returns the manifest. */
export function signManifest(
  manifest: ParticleImageV1,
  privateKey: string | Buffer | KeyObject,
): ParticleImageV1 {
  const sig = cryptoSign(null, signingBytes(manifest), toPrivateKey(privateKey));
  manifest.signing.signature = sig.toString('base64');
  return manifest;
}

/** Verify the embedded signature against a public key. Returns true/false. */
export function verifyManifest(
  manifest: ParticleImageV1,
  publicKey: string | Buffer | KeyObject,
): boolean {
  const sigB64 = manifest.signing?.signature;
  if (!sigB64) return false;
  try {
    return cryptoVerify(
      null,
      signingBytes(manifest),
      toPublicKey(publicKey),
      Buffer.from(sigB64, 'base64'),
    );
  } catch {
    return false;
  }
}
