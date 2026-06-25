import { describe, it, expect } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { canonicalize } from './jcs';
import { signManifest, verifyManifest, signingBytes } from './sign';
import type { ParticleImageV1 } from '../manifest/particleImageV1';

function sampleManifest(): ParticleImageV1 {
  return {
    $schema: 'x',
    schema_version: 1,
    platform: 'qcm6490',
    sector_size: 4096,
    format: { kind: 'factory', emittable: ['factory'], slots_present: ['a', 'b'], groups: { A: ['system_a'] } },
    partitions: [
      { label: 'system_a', lun: 0, slot: 'a', role: 'system', group: 'A', ops: [{ op: 'erase' }] },
    ],
    signing: { profile: 'test', algorithm: 'ed25519', digest_algorithm: 'sha256', canonicalization: 'jcs' },
  };
}

describe('jcs canonicalize', () => {
  it('sorts object keys and is whitespace-free', () => {
    expect(canonicalize({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalize({ a: [3, { y: 1, x: 2 }] })).toBe('{"a":[3,{"x":2,"y":1}]}');
  });
  it('omits undefined keys', () => {
    expect(canonicalize({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});

describe('ed25519 manifest signing', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');

  it('signs and verifies', () => {
    const m = signManifest(sampleManifest(), privateKey);
    expect(m.signing.signature).toBeTruthy();
    expect(verifyManifest(m, publicKey)).toBe(true);
  });

  it('signing bytes ignore the signature field value', () => {
    const m = sampleManifest();
    const a = signingBytes(m).toString();
    m.signing.signature = 'whatever';
    const b = signingBytes(m).toString();
    expect(a).toBe(b);
  });

  it('rejects a tampered manifest', () => {
    const m = signManifest(sampleManifest(), privateKey);
    m.partitions[0].label = 'system_b'; // tamper after signing
    expect(verifyManifest(m, publicKey)).toBe(false);
  });

  it('rejects a wrong key', () => {
    const m = signManifest(sampleManifest(), privateKey);
    const other = generateKeyPairSync('ed25519').publicKey;
    expect(verifyManifest(m, other)).toBe(false);
  });
});
