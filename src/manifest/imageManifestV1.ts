/**
 * Legacy Qualcomm-style `image_manifest_v1` — the manifest.json that ships in
 * the factory zip today and that `particle flash --tachyon` already parses
 * (targets[].qcm6490.edl.{base,firehose,program_xml[],patch_xml[]}). The lib
 * must read AND emit it for back-compat while the new particle_image_v1 rolls out.
 */

export interface EdlTarget {
  base: string;
  firehose: string;
  program_xml: string[];
  patch_xml: string[];
  /**
   * UFS provisioning XML(s) that set the LUN geometry (bNumberLU + per-LUN size).
   * Optional: legacy factory manifests omit it (provisioning was assumed done at
   * manufacture). The new A/B layout changed the LUN geometry, so a `full`/factory
   * flash must re-provision before programming — carried forward as
   * particle_image_v1.provision.
   */
  provision_xml?: string[];
}

export interface ImageManifestV1 {
  $schema?: string;
  release_name?: string;
  version?: string;
  region?: string;
  variant?: string;
  platform?: string;
  board?: string;
  os?: string;
  distribution?: string;
  distribution_version?: string;
  distribution_variant?: string;
  sources?: unknown;
  targets: Array<Record<string, { edl: EdlTarget }>>;
}

export function parseImageManifestV1(json: string | object): ImageManifestV1 {
  const m = typeof json === 'string' ? JSON.parse(json) : json;
  if (!Array.isArray(m.targets) || m.targets.length === 0) {
    throw new Error('image_manifest_v1: missing targets[]');
  }
  return m as ImageManifestV1;
}

/** Extract the single EDL target block (platform-keyed) from the manifest. */
export function edlOf(m: ImageManifestV1): { platform: string; edl: EdlTarget } {
  const target = m.targets[0];
  const platform = Object.keys(target)[0];
  const edl = target[platform]?.edl;
  if (!edl) throw new Error('image_manifest_v1: target has no edl block');
  return { platform, edl };
}

export function buildImageManifestV1(m: ImageManifestV1): string {
  return JSON.stringify(m, null, 4) + '\n';
}
