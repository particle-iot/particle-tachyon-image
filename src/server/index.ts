/**
 * Server-side consumer helpers. A cloud/release server that hosts Particle images
 * uses these to (1) ingest+validate an uploaded image and (2) serve a per-slot
 * OTA view to a device. It is a thin composition of the lib's parse/validate/
 * expand primitives — the server owns transport/storage, not image logic.
 *
 * See OTA_SERVER.md for the integration contract.
 */
import { KeyObject } from 'node:crypto';
import { readManifestFromZip, listImageZip } from '../zip';
import { validateManifest, type ValidateReport } from '../validate';
import { expand } from '../format/expand';
import { verifyManifest } from '../signing/sign';
import type { ParticleImageV1 } from '../manifest/particleImageV1';
import type { Slot } from '../model/types';

export interface IngestResult {
  manifest: ParticleImageV1;
  report: ValidateReport;
  signatureOk: boolean;
}

/** Ingest an uploaded image zip: read the manifest, verify signature, validate. */
export async function ingestImage(zipPath: string, opts: { publicKey: string | Buffer | KeyObject }): Promise<IngestResult> {
  const manifest = await readManifestFromZip(zipPath);
  const zipEntryNames = (await listImageZip(zipPath)).map((e) => e.name);
  const report = validateManifest(manifest, { publicKey: opts.publicKey, zipEntryNames });
  const signatureOk = manifest.signing.profile === 'none' ? true : verifyManifest(manifest, opts.publicKey);
  return { manifest, report, signatureOk };
}

/**
 * Produce the OTA-image view a server would hand a device asking to update a
 * given slot — the manifest subset + the exact payload entry names to stream.
 */
export function otaViewForSlot(manifest: ParticleImageV1, slot: Slot): { manifest: ParticleImageV1; entries: string[] } {
  const view = expand(manifest, { kind: 'ota-image', slot });
  const entries: string[] = [];
  for (const p of view.partitions) {
    for (const op of p.ops) {
      if (op.op === 'program') {
        if (op.source) entries.push(op.source);
        for (const c of op.chunks ?? []) entries.push(c.source);
      }
    }
  }
  return { manifest: view, entries };
}
