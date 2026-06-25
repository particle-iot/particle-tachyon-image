import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseImageManifestV1, edlOf, buildImageManifestV1 } from './imageManifestV1';

const FIX = join(__dirname, '..', '..', 'test', 'fixtures', 'factory');

describe('image_manifest_v1 (real factory manifest.json)', () => {
  const raw = readFileSync(join(FIX, 'manifest.json'), 'utf8');

  it('parses the real factory manifest and extracts the EDL block', () => {
    const m = parseImageManifestV1(raw);
    expect(m.platform).toBe('qcm6490');
    const { platform, edl } = edlOf(m);
    expect(platform).toBe('qcm6490');
    expect(edl.firehose).toMatch(/firehose/);
    // LUN0 uses rawprogram_unsparse0.xml in the real factory
    expect(edl.program_xml).toContain('rawprogram_unsparse0.xml');
    expect(edl.patch_xml.length).toBe(edl.program_xml.length);
  });

  it('round-trips structurally (parse -> build -> parse)', () => {
    const m = parseImageManifestV1(raw);
    const m2 = parseImageManifestV1(buildImageManifestV1(m));
    expect(m2).toEqual(m);
  });
});
