import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportPrivate, hex, randomId, signingKeys, wrappingKeys } from "@renga/core";
import { keyStore, KeyStoreError, type DeviceKeys, type Enrollment } from "./keys.ts";
import { withLock } from "../lock.ts";
import { removeTemporary } from "../test/process.ts";

const STUB = `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const stdin = argv[0] === "-i" ? await Bun.stdin.text() : "";
const logged = stdin.replace(/-w (\\S+)/, (_, key) => "-w <key:" + Bun.hash(key).toString(16) + ">");
appendFileSync(process.env.STUB_LOG, JSON.stringify({ argv, stdin: logged }) + "\\n");
process.on("exit", () => {
  if (process.env.STUB_DONE) appendFileSync(process.env.STUB_DONE, JSON.stringify(argv) + "\\n");
});

const login = join(process.env.STUB_ITEMS, "login.keychain-db");
if (argv[0] === "login-keychain") {
  console.log('    "' + login + '"');
  process.exit(0);
}

const forced = process.env.STUB_EXIT;
if (forced) {
  console.error("security: stub failure");
  process.exit(Number(forced));
}

const words = argv[0] === "-i" ? stdin.trim().split(/\\s+/) : argv;
if (process.env.STUB_FAIL && new RegExp(process.env.STUB_FAIL).test(words.join(" "))) {
  console.error("security: stub failure");
  process.exit(36);
}

if (words.at(-1).replace(/^"(.*)"$/, "$1") !== login) {
  console.error("security: no keychain named");
  process.exit(50);
}

const flag = (name) => words[words.indexOf(name) + 1];
const item = join(process.env.STUB_ITEMS, flag("-s"), flag("-a").replace("/", "."));
mkdirSync(join(process.env.STUB_ITEMS, flag("-s")), { recursive: true });

if (words[0] === "add-generic-password") {
  await Bun.sleep(Number(process.env.STUB_ADD_DELAY ?? 0));
  if (existsSync(item)) {
    console.error("add-generic-password: returned -25299");
    process.exit(45);
  }

  writeFileSync(item, process.env.STUB_ADD_AS ?? flag("-w"));
  process.exit(0);
}

if (!existsSync(item)) {
  console.error("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.");
  process.exit(44);
}

if (words[0] === "find-generic-password") console.log(readFileSync(item, "utf8"));
if (words[0] === "delete-generic-password") rmSync(item);
`;

type Call = { argv: string[]; stdin: string };

const digest = (text: string) => Bun.hash(text).toString(16);

function encodings(keys: DeviceKeys): string[] {
  return [keys.sign, keys.wrap].flatMap((key) => {
    const pkcs8 = exportPrivate(key);
    const buffer = Buffer.from(pkcs8);
    return [
      buffer.toString("latin1"),
      buffer.toString("base64"),
      buffer.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""),
      hex(pkcs8),
    ];
  });
}

function same(enrollment: Enrollment, keys: DeviceKeys): boolean {
  if (enrollment === "not enrolled") return false;

  return (
    hex(exportPrivate(enrollment.sign)) === hex(exportPrivate(keys.sign)) &&
    hex(exportPrivate(enrollment.wrap)) === hex(exportPrivate(keys.wrap))
  );
}

describe("keychain", () => {
  let temporary: string;
  let env: NodeJS.ProcessEnv;
  const made: DeviceKeys[] = [];

  beforeAll(() => {
    temporary = mkdtempSync(join(tmpdir(), "renga-hub-keys-"));

    const bin = join(temporary, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "security"), STUB, { mode: 0o755 });

    env = {
      HOME: join(temporary, "home"),
      PATH: `${bin}:/usr/bin:/bin`,
      STUB_LOG: join(temporary, "calls.jsonl"),
      STUB_ITEMS: join(temporary, "items"),
    };
  });

  afterAll(async () => {
    const calls = readFileSync(env.STUB_LOG ?? "", "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Call);

    const secrets = made.flatMap(encodings);
    for (const call of calls)
      for (const text of [...call.argv, call.stdin])
        for (const secret of secrets) expect(text.includes(secret)).toBe(false);

    await removeTemporary(temporary);
  });

  function calls(): Call[] {
    if (!existsSync(env.STUB_LOG ?? "")) return [];

    return readFileSync(env.STUB_LOG ?? "", "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Call)
      .filter((call) => call.argv[0] !== "login-keychain");
  }

  const login = () => join(env.STUB_ITEMS ?? "", "login.keychain-db");

  test("macOS without HUB_KEYS adds each key on the stdin of security -i", async () => {
    const device = randomId();
    const before = calls().length;

    const keys = await keyStore(env, "darwin").create(device);
    made.push(keys);

    const adds = calls()
      .slice(before)
      .filter((call) => call.argv[0] === "-i");

    expect(adds).toHaveLength(2);
    expect(adds.map((call) => call.stdin)).toEqual([
      `add-generic-password -s renga -a ${device}/sign -w <key:${digest(hex(exportPrivate(keys.sign)))}> "${login()}"\n`,
      `add-generic-password -s renga -a ${device}/wrap -w <key:${digest(hex(exportPrivate(keys.wrap)))}> "${login()}"\n`,
    ]);
  });

  test("a find-generic-password -w answer round trips the key, read once per process", async () => {
    const device = randomId();
    const keys = await keyStore(env, "darwin").create(device);
    made.push(keys);

    const before = calls().length;
    expect(same(await keyStore(env, "darwin").read(device), keys)).toBe(true);

    const finds = calls().slice(before);
    expect(finds.map((call) => call.argv).sort()).toEqual([
      ["find-generic-password", "-s", "renga", "-a", `${device}/sign`, "-w", login()],
      ["find-generic-password", "-s", "renga", "-a", `${device}/wrap`, "-w", login()],
      ["find-generic-password", "-s", "skills-hub", "-a", `${device}/sign`, "-w", login()],
      ["find-generic-password", "-s", "skills-hub", "-a", `${device}/wrap`, "-w", login()],
    ]);

    expect(same(await keyStore(env, "darwin").read(device), keys)).toBe(true);
    expect(calls().length).toBe(before + 4);
  });

  test("reads at once share one lookup", async () => {
    const device = randomId();
    const store = keyStore(env, "darwin");
    const keys = await store.create(device);
    made.push(keys);

    const before = calls().length;
    const [left, right] = await Promise.all([store.read(device), store.read(device)]);
    expect(same(left, keys) && same(right, keys)).toBe(true);
    expect(calls().length).toBe(before + 4);
  });

  test("a read started before a delete does not bring the keys back", async () => {
    const device = randomId();
    const store = keyStore(env, "darwin");
    made.push(await store.create(device));

    const reading = store.read(device);
    await store.delete(device);
    await reading.catch(() => "the stub raced its own delete");

    expect(await store.read(device)).toBe("not enrolled");
  });

  test("a delete during a create waits, so no half pair is left", async () => {
    const device = randomId();
    const items = join(env.STUB_ITEMS ?? "", "renga");
    const creating = keyStore({ ...env, STUB_ADD_DELAY: "400" }, "darwin").create(device);

    while (!existsSync(join(items, `${device}.sign`))) await Bun.sleep(10);
    await keyStore(env, "darwin").delete(device);
    made.push(await creating);

    expect(existsSync(join(items, `${device}.sign`))).toBe(false);
    expect(existsSync(join(items, `${device}.wrap`))).toBe(false);
  });

  test("exit 44 reads as not enrolled", async () => {
    expect(await keyStore(env, "darwin").read(randomId())).toBe("not enrolled");
    expect(await keyStore({ ...env, STUB_EXIT: "44" }, "darwin").read(randomId())).toBe(
      "not enrolled",
    );
  });

  test("any other exit is an error naming security", async () => {
    const locked = keyStore({ ...env, STUB_EXIT: "36" }, "darwin");

    await expect(locked.read(randomId())).rejects.toThrow(
      new KeyStoreError(
        "security find-generic-password failed with exit 36: security: stub failure",
      ),
    );

    await expect(locked.create(randomId())).rejects.toThrow(
      /^security find-generic-password failed with exit 36/,
    );

    await expect(
      keyStore({ ...env, STUB_FAIL: "^add-generic-password" }, "darwin").create(randomId()),
    ).rejects.toThrow(/^security add-generic-password failed with exit 36/);

    await expect(locked.delete(randomId())).rejects.toThrow(
      /^security delete-generic-password failed with exit 36/,
    );
  });

  test("a second create refuses and leaves the first keys in place", async () => {
    const device = randomId();
    const store = keyStore(env, "darwin");
    const keys = await store.create(device);
    made.push(keys);

    await expect(store.create(device)).rejects.toThrow(new KeyStoreError("device keys exist"));
    expect(same(await store.read(device), keys)).toBe(true);
  });

  async function fresh(): Promise<DeviceKeys> {
    const keys = { sign: await signingKeys(), wrap: await wrappingKeys() };
    made.push(keys);
    return keys;
  }

  function seed(
    service: string,
    device: string,
    keys: DeviceKeys,
    slots: readonly ("sign" | "wrap")[] = ["sign", "wrap"],
  ) {
    mkdirSync(join(env.STUB_ITEMS ?? "", service), { recursive: true });

    for (const slot of slots)
      writeFileSync(
        join(env.STUB_ITEMS ?? "", service, `${device}.${slot}`),
        hex(exportPrivate(keys[slot])),
      );
  }

  function held(service: string, device: string): Record<string, string> {
    const items: Record<string, string> = {};
    for (const slot of ["sign", "wrap"]) {
      const item = join(env.STUB_ITEMS ?? "", service, `${device}.${slot}`);
      if (existsSync(item)) items[slot] = digest(readFileSync(item, "utf8"));
    }

    return items;
  }

  const bytes = (keys: DeviceKeys) => ({
    sign: digest(hex(exportPrivate(keys.sign))),
    wrap: digest(hex(exportPrivate(keys.wrap))),
  });

  test("a read moves keys found only under skills-hub to renga", async () => {
    const device = randomId();
    const keys = await fresh();
    seed("skills-hub", device, keys);

    expect(same(await keyStore(env, "darwin").read(device), keys)).toBe(true);

    expect(held("renga", device)).toEqual(bytes(keys));
    expect(held("skills-hub", device)).toEqual({});
  });

  test("a move stopped before any remove finishes on the next read", async () => {
    const device = randomId();
    const keys = await fresh();
    seed("skills-hub", device, keys);

    const stopped = keyStore(
      { ...env, STUB_FAIL: "^delete-generic-password -s skills-hub" },
      "darwin",
    );

    await expect(stopped.read(device)).rejects.toThrow(/delete-generic-password failed/);
    expect(held("renga", device)).toEqual(bytes(keys));
    expect(held("skills-hub", device)).toEqual(bytes(keys));

    expect(same(await keyStore(env, "darwin").read(device), keys)).toBe(true);
    expect(held("renga", device)).toEqual(bytes(keys));
    expect(held("skills-hub", device)).toEqual({});
  });

  test("a move stopped after one skills-hub key was removed finishes on the next read", async () => {
    const device = randomId();
    const keys = await fresh();
    seed("skills-hub", device, keys);

    const stopped = keyStore(
      { ...env, STUB_FAIL: "^delete-generic-password -s skills-hub -a \\S+/wrap" },
      "darwin",
    );

    await expect(stopped.read(device)).rejects.toThrow(/delete-generic-password failed/);
    expect(held("skills-hub", device)).toEqual({ wrap: bytes(keys).wrap });

    expect(same(await keyStore(env, "darwin").read(device), keys)).toBe(true);
    expect(held("renga", device)).toEqual(bytes(keys));
    expect(held("skills-hub", device)).toEqual({});
  });

  test("a move stopped after only the sign key was added finishes on the next read", async () => {
    const device = randomId();
    const keys = await fresh();
    seed("skills-hub", device, keys);

    const stopped = keyStore(
      {
        ...env,
        STUB_FAIL: "^(add-generic-password -s renga -a \\S+/wrap|delete-generic-password -s renga)",
      },
      "darwin",
    );

    await expect(stopped.read(device)).rejects.toThrow(/add-generic-password failed/);
    expect(held("renga", device)).toEqual({ sign: bytes(keys).sign });
    expect(held("skills-hub", device)).toEqual(bytes(keys));

    expect(same(await keyStore(env, "darwin").read(device), keys)).toBe(true);
    expect(held("renga", device)).toEqual(bytes(keys));
    expect(held("skills-hub", device)).toEqual({});
  });

  test("a new device writes only under renga", async () => {
    const device = randomId();
    const before = calls().length;
    made.push(await keyStore(env, "darwin").create(device));

    const adds = calls()
      .slice(before)
      .filter((call) => call.argv[0] === "-i")
      .map((call) => call.stdin.split(" ").slice(0, 3).join(" "));

    expect(adds).toEqual(["add-generic-password -s renga", "add-generic-password -s renga"]);
    expect(Object.keys(held("renga", device)).sort()).toEqual(["sign", "wrap"]);
    expect(held("skills-hub", device)).toEqual({});
  });

  test("different keys under both services read the renga copy and keep skills-hub", async () => {
    const device = randomId();
    const kept = await fresh();
    const former = await fresh();
    seed("renga", device, kept);
    seed("skills-hub", device, former);

    expect(same(await keyStore(env, "darwin").read(device), kept)).toBe(true);
    expect(held("renga", device)).toEqual(bytes(kept));
    expect(held("skills-hub", device)).toEqual(bytes(former));
  });

  test("an unreadable skills-hub item does not block a complete renga pair", async () => {
    const device = randomId();
    const kept = await fresh();
    seed("renga", device, kept);
    mkdirSync(join(env.STUB_ITEMS ?? "", "skills-hub"), { recursive: true });
    writeFileSync(join(env.STUB_ITEMS ?? "", "skills-hub", `${device}.sign`), "zz");

    expect(same(await keyStore(env, "darwin").read(device), kept)).toBe(true);
    expect(held("renga", device)).toEqual(bytes(kept));
    expect(held("skills-hub", device)).toEqual({ sign: digest("zz") });
  });

  test("a renga half pair that differs from skills-hub is refused, not replaced", async () => {
    const device = randomId();
    const half = await fresh();
    const former = await fresh();
    seed("renga", device, half, ["sign"]);
    seed("skills-hub", device, former);

    await expect(keyStore(env, "darwin").read(device)).rejects.toThrow(
      new KeyStoreError(
        `device ${device} holds a half pair under renga that differs from its skills-hub keys`,
      ),
    );

    expect(held("renga", device)).toEqual({ sign: bytes(half).sign });
    expect(held("skills-hub", device)).toEqual(bytes(former));
  });

  test("a locked keychain leaves the skills-hub keys where they are", async () => {
    const device = randomId();
    const keys = await fresh();
    seed("skills-hub", device, keys);

    await expect(keyStore({ ...env, STUB_EXIT: "36" }, "darwin").read(device)).rejects.toThrow(
      /^security find-generic-password failed with exit 36/,
    );

    expect(held("renga", device)).toEqual({});
    expect(held("skills-hub", device)).toEqual(bytes(keys));
  });

  test("delete removes keys under both services", async () => {
    const device = randomId();
    seed("skills-hub", device, await fresh());
    seed("renga", device, await fresh());

    await keyStore(env, "darwin").delete(device);

    expect(held("renga", device)).toEqual({});
    expect(held("skills-hub", device)).toEqual({});
    expect(await keyStore(env, "darwin").read(device)).toBe("not enrolled");
  });

  test.each([
    ["other bytes", "00", /did not read back from renga, so skills-hub keeps them/],
    ["no hex", "zz", /do not parse/],
  ])(
    "a key that reads back as %s is taken out of renga and skills-hub keeps both",
    async (_, written, error) => {
      const device = randomId();
      const keys = await fresh();
      seed("skills-hub", device, keys);

      await expect(
        keyStore({ ...env, STUB_ADD_AS: written }, "darwin").read(device),
      ).rejects.toThrow(error);

      expect(held("renga", device)).toEqual({});
      expect(held("skills-hub", device)).toEqual(bytes(keys));
      expect(same(await keyStore(env, "darwin").read(device), keys)).toBe(true);
    },
  );

  test("a rollback that cannot remove one key still removes the other", async () => {
    const device = randomId();
    const keys = await fresh();
    seed("skills-hub", device, keys);

    const stopped = keyStore(
      { ...env, STUB_ADD_AS: "00", STUB_FAIL: "^delete-generic-password -s renga -a \\S+/sign" },
      "darwin",
    );

    await expect(stopped.read(device)).rejects.toThrow(/did not read back from renga/);
    expect(Object.keys(held("renga", device))).toEqual(["sign"]);
    expect(held("skills-hub", device)).toEqual(bytes(keys));
  });

  test("a skills-hub pair that matches renga in one slot only stays whole", async () => {
    const device = randomId();
    const kept = await fresh();
    const other = await fresh();

    seed("renga", device, kept);
    seed("skills-hub", device, kept, ["sign"]);
    seed("skills-hub", device, other, ["wrap"]);

    expect(same(await keyStore(env, "darwin").read(device), kept)).toBe(true);
    expect(held("skills-hub", device)).toEqual({ sign: bytes(kept).sign, wrap: bytes(other).wrap });
  });

  test("a read that finds no keys looks again under the device lock", async () => {
    const device = randomId();
    const keys = await fresh();
    const hub = join(env.HOME ?? "", ".agents", "hub");
    mkdirSync(hub, { recursive: true, mode: 0o700 });

    const finished = join(temporary, `${device}.done`);
    const looked = () =>
      existsSync(finished)
        ? readFileSync(finished, "utf8")
            .trim()
            .split("\n")
            .filter((line) => line.includes("find-generic-password")).length
        : 0;

    let reading: Promise<Enrollment> | undefined;
    let done = false;

    await withLock(join(hub, `${device}.lock`), "test", async () => {
      reading = keyStore({ ...env, STUB_DONE: finished }, "darwin").read(device);
      void reading.then(() => (done = true));

      while (looked() < 4) await Bun.sleep(10);
      await Bun.sleep(100);

      expect(done).toBe(false);
      seed("renga", device, keys);
    });

    expect(same(await reading!, keys)).toBe(true);
  });

  test("create refuses a device whose keys are still under skills-hub", async () => {
    const device = randomId();
    seed("skills-hub", device, await fresh());

    await expect(keyStore(env, "darwin").create(device)).rejects.toThrow(
      new KeyStoreError("device keys exist"),
    );

    expect(held("renga", device)).toEqual({});
  });

  test("a delete stopped between the services keeps the renga keys", async () => {
    const device = randomId();
    const kept = await fresh();
    seed("renga", device, kept);
    seed("skills-hub", device, await fresh());

    const stopped = keyStore({ ...env, STUB_FAIL: "^delete-generic-password -s renga" }, "darwin");
    await expect(stopped.delete(device)).rejects.toThrow(/delete-generic-password failed/);

    expect(held("skills-hub", device)).toEqual({});
    expect(same(await keyStore(env, "darwin").read(device), kept)).toBe(true);
  });

  test("delete removes both items and the cached read", async () => {
    const device = randomId();
    const store = keyStore(env, "darwin");
    made.push(await store.create(device));
    await store.read(device);

    await store.delete(device);

    expect(await store.read(device)).toBe("not enrolled");
    await store.delete(device);
  });
});

describe("files", () => {
  let temporary: string;

  const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

  beforeAll(() => {
    temporary = mkdtempSync(join(tmpdir(), "renga-hub-files-"));
  });

  afterAll(async () => {
    await removeTemporary(temporary);
  });

  test("HUB_KEYS=file keeps each device in a 0700 directory of 0600 keys", async () => {
    const home = mkdtempSync(join(temporary, "darwin-"));
    const store = keyStore({ HUB_KEYS: "file", HOME: home, PATH: "/nonexistent" }, "darwin");
    const hub = join(home, ".agents", "hub");
    const first = randomId();
    const second = randomId();

    const keys = await store.create(first);
    expect(mode(join(hub, first))).toBe("700");
    expect(mode(join(hub, first, "sign.key"))).toBe("600");
    expect(mode(join(hub, first, "wrap.key"))).toBe("600");
    expect(same(await store.read(first), keys)).toBe(true);

    await expect(store.create(first)).rejects.toThrow(new KeyStoreError("device keys exist"));
    const kept = readFileSync(join(hub, first, "sign.key"));
    await store.create(second);
    expect(readFileSync(join(hub, first, "sign.key"))).toEqual(kept);

    await store.delete(second);
    expect(existsSync(join(hub, second))).toBe(false);
    expect(readdirSync(join(hub, first)).sort()).toEqual(["sign.key", "wrap.key"]);
    expect(same(await store.read(first), keys)).toBe(true);
  });

  test("other platforms use files without HUB_KEYS", async () => {
    const root = mkdtempSync(join(temporary, "linux-"));
    const device = randomId();
    await keyStore({ HOME: root }, "linux").create(device);

    expect(readdirSync(join(root, ".agents", "hub", device)).sort()).toEqual([
      "sign.key",
      "wrap.key",
    ]);

    expect(await keyStore({ HOME: root }, "linux").read(randomId())).toBe("not enrolled");
  });

  test("a key file open to other users is not read", async () => {
    const root = mkdtempSync(join(temporary, "loose-"));
    const device = randomId();
    await keyStore({ HOME: root }, "linux").create(device);
    chmodSync(join(root, ".agents", "hub", device, "wrap.key"), 0o644);

    await expect(keyStore({ HOME: root }, "linux").read(device)).rejects.toThrow(
      /wrap\.key is open to other users/,
    );
  });

  test("a device directory open to other users is not used", async () => {
    const root = mkdtempSync(join(temporary, "open-"));
    const device = randomId();
    await keyStore({ HOME: root }, "linux").create(device);
    chmodSync(join(root, ".agents", "hub", device), 0o755);

    await expect(keyStore({ HOME: root }, "linux").read(device)).rejects.toThrow(
      /is not a private directory of this user/,
    );

    await expect(keyStore({ HOME: root }, "linux").create(device)).rejects.toThrow(
      /is not a private directory of this user/,
    );
  });

  test("HUB_KEYS takes file only", () => {
    expect(() => keyStore({ HUB_KEYS: "keychain", HOME: temporary }, "darwin")).toThrow(
      new KeyStoreError("HUB_KEYS takes file, not keychain"),
    );
  });
});
