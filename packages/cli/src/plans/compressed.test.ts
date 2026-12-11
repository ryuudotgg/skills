import { expect, test } from "bun:test";
import { zstdCompressSync } from "node:zlib";
import { BLOB_MAX } from "@renga/core";
import { compressed, inflated } from "./compressed.ts";

test("an inflate stops at the size it was promised", () => {
  const small = new Uint8Array(64 * 1024);
  expect(inflated(compressed(small), small.length)).toEqual(small);
  expect(inflated(compressed(small), small.length - 1)).toBeUndefined();

  const bomb = new Uint8Array(zstdCompressSync(new Uint8Array(BLOB_MAX + 1)));
  expect(inflated(bomb, Number.POSITIVE_INFINITY)).toBeUndefined();
});
