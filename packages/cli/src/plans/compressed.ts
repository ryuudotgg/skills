import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { BLOB_MAX } from "@renga/core";

const LEVEL = 3;

const WINDOW_LOG = Math.log2(BLOB_MAX);

export function compressed(content: Uint8Array): Uint8Array {
  const frame = zstdCompressSync(content, {
    params: { [constants.ZSTD_c_compressionLevel]: LEVEL },
  });

  return frame.length < content.length ? new Uint8Array(frame) : content;
}

export function inflated(plain: Uint8Array, most: number): Uint8Array | undefined {
  try {
    const content = zstdDecompressSync(plain, {
      maxOutputLength: Math.min(most, BLOB_MAX),
      params: { [constants.ZSTD_d_windowLogMax]: WINDOW_LOG },
    });

    return new Uint8Array(content);
  } catch {
    return undefined;
  }
}
