/**
 * Shared validator — used by composer CI, the cloud server, and the CLI so the
 * checks live in one place. Operates on a parsed particle_image_v1 manifest;
 * optionally also checks the embedded signature and the zip entry order.
 */
import { createPublicKey, KeyObject } from 'node:crypto';
import { verifyManifest } from '../signing/sign';
import { MANIFEST_ENTRY_NAME, type ParticleImageV1, type ManifestPartition } from '../manifest/particleImageV1';
import type { FormatKind } from '../model/types';

export interface CheckResult {
  name: string;
  ok: boolean;
  errors: string[];
}
export interface ValidateReport {
  ok: boolean;
  checks: CheckResult[];
}
export interface ValidateOptions {
  publicKey?: string | Buffer | KeyObject;
  /** entry names in stored order (from listImageZip) to verify manifest-first. */
  zipEntryNames?: string[];
  /** require payload_sha256 on program ops. Default true; false for a no-hash dir inspection. */
  requireHashes?: boolean;
}

function check(name: string, fn: () => string[]): CheckResult {
  let errors: string[];
  try {
    errors = fn();
  } catch (e) {
    errors = [(e as Error).message];
  }
  return { name, ok: errors.length === 0, errors };
}

function programOps(p: ManifestPartition) {
  return p.ops.filter((o): o is Extract<ManifestPartition['ops'][number], { op: 'program' }> => o.op === 'program');
}

export function validateManifest(m: ParticleImageV1, opts: ValidateOptions = {}): ValidateReport {
  const checks: CheckResult[] = [];
  const bySlot = (slot: 'a' | 'b') => m.partitions.filter((p) => p.slot === slot);

  checks.push(
    check('manifest-first', () => {
      if (!opts.zipEntryNames) return [];
      return opts.zipEntryNames[0] === MANIFEST_ENTRY_NAME
        ? []
        : [`first entry is '${opts.zipEntryNames[0]}', expected '${MANIFEST_ENTRY_NAME}'`];
    }),
  );

  checks.push(
    check('signature', () => {
      if (!opts.publicKey) return [];
      if (m.signing.profile === 'none') return [];
      return verifyManifest(m, opts.publicKey) ? [] : ['manifest signature does not verify against the supplied key'];
    }),
  );

  checks.push(
    check('groups-present', () => {
      if (m.format.kind !== 'factory') return [];
      const required = ['BOOT', 'FIRMWARE', 'A', 'B', 'NVM'];
      const have = new Set(m.partitions.map((p) => p.group));
      const missing = required.filter((g) => !have.has(g as ManifestPartition['group']));
      return missing.length ? [`factory image missing groups: ${missing.join(', ')}`] : [];
    }),
  );

  checks.push(
    check('slot-symmetry', () => {
      const errs: string[] = [];
      const a = bySlot('a');
      const b = bySlot('b');
      const bByBase = new Map(b.map((p) => [p.label.replace(/_b$/, ''), p]));
      for (const pa of a) {
        const base = pa.label.replace(/_a$/, '');
        const pb = bByBase.get(base);
        if (!pb) {
          errs.push(`slot A partition '${pa.label}' has no slot B peer`);
          continue;
        }
        if (pa.size !== undefined && pb.size !== undefined && pa.size !== pb.size) {
          errs.push(`'${pa.label}'/'${pb.label}' size mismatch (${pa.size} vs ${pb.size})`);
        }
        if (pa.type_guid && pb.type_guid && pa.type_guid === pb.type_guid) {
          errs.push(`'${pa.label}'/'${pb.label}' share a type GUID (${pa.type_guid}); A/B slots must differ`);
        }
      }
      return errs;
    }),
  );

  checks.push(
    check('sizes-fit', () => {
      const errs: string[] = [];
      for (const p of m.partitions) {
        if (!p.num_partition_sectors || !p.size) continue;
        const cap = p.num_partition_sectors * m.sector_size;
        for (const op of programOps(p)) {
          if (op.uncompressed_size && op.uncompressed_size > cap) {
            errs.push(`'${p.label}': image ${op.uncompressed_size}B exceeds partition ${cap}B`);
          }
        }
      }
      return errs;
    }),
  );

  checks.push(
    check('program-hashes', () => {
      const errs: string[] = [];
      const requireHashes = opts.requireHashes !== false;
      for (const p of m.partitions) {
        for (const op of programOps(p)) {
          if (!op.source && !op.chunks) errs.push(`'${p.label}': program op has neither source nor chunks`);
          if (requireHashes && op.source && !op.payload_sha256) {
            errs.push(`'${p.label}': program op missing payload_sha256`);
          }
        }
      }
      return errs;
    }),
  );

  checks.push(
    check('emittable', () => {
      const errs: string[] = [];
      const groups = new Set(m.partitions.map((p) => p.group));
      const need: Record<FormatKind, string[]> = {
        factory: ['BOOT', 'FIRMWARE', 'A', 'B'],
        factory_blank: ['BOOT', 'FIRMWARE', 'A', 'B', 'NVM'],
        'ota-image': ['A'],
        'ota-boot': ['BOOT', 'FIRMWARE', 'A'],
      };
      for (const kind of m.format.emittable) {
        const missing = (need[kind] ?? []).filter((g) => !groups.has(g as ManifestPartition['group']));
        if (missing.length) errs.push(`declared emittable '${kind}' but missing groups: ${missing.join(', ')}`);
      }
      return errs;
    }),
  );

  return { ok: checks.every((c) => c.ok), checks };
}

/** Resolve a PEM string/buffer to a KeyObject (helper for the CLI). */
export function loadPublicKey(pem: string | Buffer): KeyObject {
  return createPublicKey(pem);
}
