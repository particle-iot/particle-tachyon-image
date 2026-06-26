#!/usr/bin/env node
/**
 * particle-image — thin CLI over @particle/tachyon-image.
 *
 *   particle-image generate --factory-dir <dir> --out <zip>
 *       [--emit factory|factory_blank|ota-image|ota-boot] [--slot a|b] [--include-userdata]
 *       [--sign-profile test|prod|none] [--key <ed25519-private.pem>]
 *
 *   particle-image validate <image.zip | factory-dir> [--public-key <pem>]
 *
 * Used by tachyon-composer (generate + CI validate) and reusable anywhere.
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { importFactoryDir } from '../import/factoryDir';
import { expand } from '../format/expand';
import { signManifest } from '../signing/sign';
import { writeImageZip, listImageZip, readManifestFromZip, type PayloadEntry } from '../zip';
import { validateManifest } from '../validate';
import type { FormatKind, Slot } from '../model/types';
import type { ParticleImageV1 } from '../manifest/particleImageV1';

function parseArgs(argv: string[]): { _: string[]; [k: string]: string | boolean | string[] } {
  const out: { _: string[]; [k: string]: string | boolean | string[] } = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

/** Collect the unique payload file names referenced by the manifest's ops. */
function collectPayloads(manifest: ParticleImageV1, dir: string): PayloadEntry[] {
  const names = new Set<string>();
  for (const p of manifest.partitions) {
    for (const op of p.ops) {
      if (op.op === 'program') {
        if (op.source) names.add(op.source);
        for (const c of op.chunks ?? []) names.add(c.source);
      } else if (op.op === 'zero' && op.source) names.add(op.source);
      else if (op.op === 'gpt') names.add(op.source);
    }
  }
  // The UFS provisioning XML is not a partition op but must travel in the image
  // so a `factory` flash can re-provision the LUN geometry before programming.
  if (manifest.provision) names.add(manifest.provision);
  const payloads: PayloadEntry[] = [];
  for (const name of names) {
    const path = join(dir, name);
    if (existsSync(path) && statSync(path).isFile()) payloads.push({ name, path });
  }
  return payloads;
}

async function cmdGenerate(args: ReturnType<typeof parseArgs>): Promise<number> {
  const dir = args['factory-dir'] as string;
  const out = args.out as string;
  if (!dir || !out) {
    console.error('generate: --factory-dir and --out are required');
    return 2;
  }
  const profile = (args['sign-profile'] as ParticleImageV1['signing']['profile']) ?? 'test';
  let manifest = importFactoryDir(dir, { signingProfile: profile, keyId: args['key-id'] as string });

  const emit = (args.emit as FormatKind) ?? 'factory';
  if (emit !== 'factory') {
    manifest = expand(manifest, { kind: emit, slot: args.slot as Slot, includeUserdata: !!args['include-userdata'] });
  }

  if (args.key) {
    manifest = signManifest(manifest, readFileSync(args.key as string));
  } else if (profile !== 'none') {
    console.error(`warning: --sign-profile ${profile} but no --key given; manifest will be unsigned`);
  }

  const payloads = collectPayloads(manifest, dir);
  await writeImageZip(out, manifest, payloads);
  console.error(`wrote ${out}: ${emit}, ${manifest.partitions.length} partitions, ${payloads.length} payloads`);
  return 0;
}

async function cmdValidate(args: ReturnType<typeof parseArgs>): Promise<number> {
  const target = args._[0];
  if (!target) {
    console.error('validate: <image.zip | factory-dir> required');
    return 2;
  }
  const publicKey = args['public-key'] ? readFileSync(args['public-key'] as string) : undefined;

  let manifest: ParticleImageV1;
  let zipEntryNames: string[] | undefined;
  let requireHashes = true;
  if (statSync(target).isDirectory()) {
    // structural inspection by default (skip multi-GB hashing); --hash to be strict.
    const doHash = !!args.hash;
    manifest = importFactoryDir(target, { hashPayloads: doHash });
    requireHashes = doHash;
  } else {
    manifest = await readManifestFromZip(target);
    zipEntryNames = (await listImageZip(target)).map((e) => e.name);
  }

  const report = validateManifest(manifest, { publicKey, zipEntryNames, requireHashes });
  for (const c of report.checks) {
    console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}`);
    for (const e of c.errors) console.log(`        - ${e}`);
  }
  console.log(report.ok ? '\nOK: all checks passed' : '\nFAILED');
  return report.ok ? 0 : 1;
}

async function main(): Promise<number> {
  const [, , cmd, ...rest] = process.argv;
  const args = parseArgs(rest);
  switch (cmd) {
    case 'generate':
      return cmdGenerate(args);
    case 'validate':
      return cmdValidate(args);
    default:
      console.error('usage: particle-image <generate|validate> [options]');
      return 2;
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
