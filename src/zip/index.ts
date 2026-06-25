/**
 * Manifest-first image ZIP. `particle-image.json` is always the FIRST entry,
 * followed by payload entries in flash order — so a sequential reader can verify
 * the manifest before any payload, and decode each partition as it streams. The
 * central directory still allows random-access extraction of a single entry.
 */
import { createWriteStream } from 'node:fs';
import yazl from 'yazl';
import yauzl from 'yauzl';
import { MANIFEST_ENTRY_NAME, parseParticleImageV1, type ParticleImageV1 } from '../manifest/particleImageV1';

export interface PayloadEntry {
  /** entry name inside the zip (matches a partition op `source`) */
  name: string;
  /** already-prepared (compressed/sparse) bytes, or a source file path */
  buffer?: Buffer;
  path?: string;
}

/** Write a manifest-first zip. Entries are written in the given order. */
export function writeImageZip(
  outPath: string,
  manifest: ParticleImageV1,
  payloads: PayloadEntry[],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    const out = createWriteStream(outPath);
    out.on('close', resolve);
    out.on('error', reject);
    zip.outputStream.on('error', reject);
    zip.outputStream.pipe(out);

    // manifest FIRST; store uncompressed (it is small and we want it byte-stable)
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    zip.addBuffer(manifestBuf, MANIFEST_ENTRY_NAME, { compress: false });

    for (const p of payloads) {
      if (p.buffer) zip.addBuffer(p.buffer, p.name, { compress: false });
      else if (p.path) zip.addFile(p.path, p.name, { compress: false });
      else throw new Error(`writeImageZip: entry ${p.name} has no buffer or path`);
    }
    zip.end();
  });
}

export interface ZipEntryInfo {
  name: string;
  uncompressedSize: number;
}

/** List entries in stored (central-directory) order. */
export function listImageZip(zipPath: string): Promise<ZipEntryInfo[]> {
  return new Promise((resolve, reject) => {
    const entries: ZipEntryInfo[] = [];
    yauzl.open(zipPath, { lazyEntries: true }, (err, zf) => {
      if (err || !zf) return reject(err ?? new Error('open failed'));
      zf.on('entry', (e) => {
        entries.push({ name: e.fileName, uncompressedSize: e.uncompressedSize });
        zf.readEntry();
      });
      zf.on('end', () => resolve(entries));
      zf.on('error', reject);
      zf.readEntry();
    });
  });
}

/** Read + parse the first entry as the particle_image_v1 manifest. */
export function readManifestFromZip(zipPath: string): Promise<ParticleImageV1> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zf) => {
      if (err || !zf) return reject(err ?? new Error('open failed'));
      let handled = false;
      zf.on('entry', (e) => {
        if (handled) return;
        handled = true;
        if (e.fileName !== MANIFEST_ENTRY_NAME) {
          return reject(new Error(`first zip entry is '${e.fileName}', expected '${MANIFEST_ENTRY_NAME}'`));
        }
        zf.openReadStream(e, (er, rs) => {
          if (er || !rs) return reject(er ?? new Error('read failed'));
          const chunks: Buffer[] = [];
          rs.on('data', (c) => chunks.push(c as Buffer));
          rs.on('end', () => {
            try {
              resolve(parseParticleImageV1(Buffer.concat(chunks).toString('utf8')));
            } catch (e2) {
              reject(e2);
            }
          });
          rs.on('error', reject);
        });
      });
      zf.on('error', reject);
      zf.readEntry();
    });
  });
}
