import { test } from "node:test";
import assert from "node:assert/strict";
import { Cache } from "../src/cache.js";

test("serves an entry before its deadline", () => {
  const cache = new Cache();
  cache.set("a", 1, 1000, 0);
  assert.equal(cache.get("a", 999), 1);
});

test("expires an entry at its deadline", () => {
  const cache = new Cache();
  cache.set("a", 1, 1000, 0);
  assert.equal(cache.get("a", 1000), undefined);
});
