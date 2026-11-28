// Minimal R2Bucket-compatible shim over a Map, for tests only.
// Production runs on real R2; src/ never imports this file.

export interface StoredObject {
  bytes: Uint8Array;
  contentType?: string;
}

export interface TestBucket {
  r2: R2Bucket;
  objects: Map<string, StoredObject>;
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === 'string') return new TextEncoder().encode(value);
  throw new Error(`r2-shim: unsupported put() value type: ${typeof value}`);
}

export function testBucket(): TestBucket {
  const objects = new Map<string, StoredObject>();
  const bucket = {
    async put(key: string, value: unknown, options?: { httpMetadata?: { contentType?: string } }) {
      objects.set(key, { bytes: toBytes(value), contentType: options?.httpMetadata?.contentType });
      return { key };
    },
    async get(key: string) {
      const hit = objects.get(key);
      if (!hit) return null;
      return {
        key,
        size: hit.bytes.length,
        httpMetadata: hit.contentType ? { contentType: hit.contentType } : {},
        body: new Blob([hit.bytes as BlobPart]).stream(),
      };
    },
  };
  return { r2: bucket as unknown as R2Bucket, objects };
}
