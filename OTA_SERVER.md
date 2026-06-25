# OTA server integration (`@particle/tachyon-image`)

How a Particle cloud/release server integrates the A/B OTA image format. The
server owns transport, storage, auth, and device targeting; **all image logic
comes from this library** (one implementation shared with the composer, the CLI,
and the on-device service). No image parsing/validation/signature code should be
re-implemented server-side.

> Status: this is the integration contract. The reference flow below is exercised
> by `src/server/index.test.ts` (a mocked server consumer). Wire it into the real
> server repo when that lands.

## Install

```jsonc
// server package.json
"dependencies": { "@particle/tachyon-image": "^0.1.0" }
```

## 1. Ingest an uploaded image (validate + verify)

```ts
import { server } from '@particle/tachyon-image';
import { readFileSync } from 'node:fs';

const publicKey = readFileSync('/etc/particle/keys/particle-ota-pub.pem');
const { manifest, report, signatureOk } = await server.ingestImage(zipPath, { publicKey });

if (!signatureOk || !report.ok) {
  // reject the upload; report.checks[] has per-check errors
  throw new Error('image failed validation: ' + JSON.stringify(report.checks.filter(c => !c.ok)));
}
// persist: manifest (metadata index) + the zip blob (object storage)
```

`ingestImage` runs the same checks as composer CI: manifest-first, ed25519/JCS
signature, per-partition hashes, slot symmetry, sizes-fit, declared `emittable`
formats. Store `manifest.version`, `region`, `variant`, `platform`,
`format.slots_present`, and the per-partition `payload_sha256` for delta queries.

## 2. Serve a per-slot OTA view to a device

A device reports its **inactive** slot and asks for an update. The server returns
the OTA-image subset and the payload entry names to stream:

```ts
const view = server.otaViewForSlot(manifest, deviceInactiveSlot); // 'a' | 'b'
// view.manifest  -> the slimmed particle_image_v1 (just that slot's efi+system)
// view.entries   -> ['system_b.img', 'efi_b.img'] — stream these from the stored zip
```

Stream the original zip's manifest-first ordering so the device verifies before
writing. For **delta**, compare `payload_sha256` of `view.manifest.partitions[*]`
against the hashes the device reports and send only the differing entries.

## 3. Trust model

- The server is NOT a trust anchor. Authenticity comes from the **signed
  manifest** (ed25519 over the JCS canonical form) + per-partition `payload_sha256`,
  verified on the device against its baked-in public key. The server should still
  verify on ingest (`signatureOk`) to reject bad uploads early.
- Serve over TLS, but never rely on TLS alone — a compromised CDN still cannot
  push an accepted image without the Particle private key.

## API surface used

| Function | Purpose |
|---|---|
| `server.ingestImage(zipPath, { publicKey })` | parse + validate + verify an uploaded image |
| `server.otaViewForSlot(manifest, slot)` | slimmed manifest + payload entry names for a slot |
| `readManifestFromZip` / `listImageZip` | low-level zip access if you need it |
| `validateManifest` | the raw validator (custom flows) |
| `expand` | format expansion (factory / ota-image / ota-boot) |

See `OTA.md` (composer repo) for the end-to-end design and the `particle_image_v1`
schema.
