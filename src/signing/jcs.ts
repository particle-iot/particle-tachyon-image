/**
 * Deterministic JSON canonicalization for signing. A pragmatic RFC 8785 (JCS)
 * subset sufficient for our manifest: object keys sorted lexicographically by
 * UTF-16 code unit, no insignificant whitespace, arrays in order. Our manifest
 * values are strings / integers / booleans / nested objects / arrays — no
 * floats or exotic numbers — so JSON.stringify of a key-sorted structure is a
 * stable canonical form across the TS consumers (composer CLI, cli, device).
 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalize(v)).join(',') + ']';
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return (
      '{' +
      keys.map((k) => JSON.stringify(k) + ':' + canonicalize(obj[k])).join(',') +
      '}'
    );
  }
  throw new Error(`canonicalize: unsupported value type ${typeof value}`);
}
