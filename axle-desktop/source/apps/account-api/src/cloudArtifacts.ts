export const CLOUD_ARTIFACT_KINDS = ["diff", "git-bundle", "log"] as const;

export type CloudArtifactKind = (typeof CLOUD_ARTIFACT_KINDS)[number];

export interface CloudArtifactUpload {
  readonly kind: CloudArtifactKind;
  readonly name: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface CloudArtifactUploadTarget extends CloudArtifactUpload {
  readonly userId: string;
  readonly storageKey: string;
  /** The same bytes are already stored, so this is a replay with nothing left to write. */
  readonly alreadyCommitted: boolean;
}

export interface CloudArtifactDownload extends CloudArtifactUpload {
  readonly storageKey: string;
}

/** Minimal R2 binding surface used by the account API and its focused tests. */
export interface CloudArtifactBucket {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>,
    options?: {
      readonly customMetadata?: Record<string, string>;
      readonly httpMetadata?: { readonly contentType?: string };
    },
  ): Promise<unknown>;
  get(key: string): Promise<CloudArtifactObject | null>;
  delete(key: string): Promise<void>;
}

export interface CloudArtifactUploadReceipt {
  readonly storageKey: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface CloudArtifactObject {
  readonly body: ReadableStream<Uint8Array>;
  readonly size: number;
  readonly httpMetadata?: { readonly contentType?: string };
  readonly customMetadata?: Record<string, string>;
}

export const CLOUD_ARTIFACT_MAX_BYTES = 100 * 1024 * 1024;

/**
 * R2 refuses streams of unknown length, and passing a request body through a
 * TransformStream discards the length it had. Workers restore it with
 * FixedLengthStream; Node has no such global and no R2 binding that needs it.
 */
export function withKnownLength(
  body: ReadableStream<Uint8Array>,
  sizeBytes: number,
): ReadableStream<Uint8Array> {
  const FixedLength = (
    globalThis as {
      FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array>;
    }
  ).FixedLengthStream;
  return FixedLength === undefined ? body : body.pipeThrough(new FixedLength(sizeBytes));
}

export function cloudArtifactContentType(kind: CloudArtifactKind): string {
  if (kind === "log") return "application/x-ndjson; charset=utf-8";
  if (kind === "diff") return "text/x-diff; charset=utf-8";
  return "application/octet-stream";
}

export function cloudArtifactBucket(value: unknown): CloudArtifactBucket | null {
  if (value === null || typeof value !== "object") return null;
  const candidate = value as Partial<CloudArtifactBucket>;
  if (
    typeof candidate.put !== "function" ||
    typeof candidate.get !== "function" ||
    typeof candidate.delete !== "function"
  ) {
    return null;
  }
  return candidate as CloudArtifactBucket;
}
