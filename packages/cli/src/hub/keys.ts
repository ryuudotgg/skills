import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { withLock } from "../lock.ts";
import {
  equal,
  exportPrivate,
  fromHex,
  hex,
  importSigning,
  importWrapping,
  signingKeys,
  wrappingKeys,
  type Bytes,
  type Id,
  type SigningKeys,
  type WrappingKeys,
} from "@renga/core";

export type DeviceKeys = { readonly sign: SigningKeys; readonly wrap: WrappingKeys };

export type Enrollment = DeviceKeys | "not enrolled";

export type KeyStore = {
  readonly create: (device: Id) => Promise<DeviceKeys>;
  readonly read: (device: Id) => Promise<Enrollment>;
  readonly delete: (device: Id) => Promise<void>;
};

export class KeyStoreError extends Error {
  override name = "KeyStoreError";
}

const SLOTS = ["sign", "wrap"] as const;

type Slot = (typeof SLOTS)[number];

type Backend = {
  readonly name: string;
  readonly add: (device: Id, slot: Slot, pkcs8: Bytes) => Promise<"added" | "exists">;
  readonly find: (device: Id, slot: Slot) => Promise<Bytes | undefined>;
  readonly remove: (device: Id, slot: Slot) => Promise<void>;
};

const SERVICE = "renga";

const FORMER_SERVICE = "skills-hub";

const ITEM_NOT_FOUND = 44;

const DUPLICATE_ITEM = 45;

const read = new Map<string, Promise<Enrollment>>();

function account(device: Id, slot: Slot): string {
  return `${device}/${slot}`;
}

async function security(
  env: NodeJS.ProcessEnv,
  args: readonly string[],
  stdin?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const executable = Bun.which("security", { PATH: env.PATH ?? "" });
  if (executable === null) throw new KeyStoreError("security is not on PATH");

  const child = Bun.spawn([executable, ...args], {
    env,
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  return { code, stdout, stderr };
}

function failed(verb: string, code: number, stderr: string): KeyStoreError {
  const reason = stderr.trim().split("\n")[0] ?? "";
  return new KeyStoreError(
    `security ${verb} failed with exit ${code}${reason ? `: ${reason}` : ""}`,
  );
}

async function loginKeychain(env: NodeJS.ProcessEnv): Promise<string> {
  const { code, stdout, stderr } = await security(env, ["login-keychain"]);
  if (code !== 0) throw failed("login-keychain", code, stderr);

  const path = stdout.trim().replace(/^"(.*)"$/, "$1");
  if (path === "" || /["\n]/.test(path))
    throw new KeyStoreError(`security login-keychain printed no usable path: ${path}`);

  return path;
}

function keychain(env: NodeJS.ProcessEnv, service: string, target: () => Promise<string>): Backend {
  return {
    name: `keychain:${service}`,
    async add(device, slot, pkcs8) {
      const secret = hex(pkcs8);
      const command = `add-generic-password -s ${service} -a ${account(device, slot)} -w ${secret} "${await target()}"\n`;
      const { code, stderr } = await security(env, ["-i"], command);
      if (code === 0) return "added";
      if (code === DUPLICATE_ITEM) return "exists";

      throw failed("add-generic-password", code, stderr.replaceAll(secret, "<key>"));
    },
    async find(device, slot) {
      const args = [
        "find-generic-password",
        "-s",
        service,
        "-a",
        account(device, slot),
        "-w",
        await target(),
      ];

      const { code, stdout, stderr } = await security(env, args);
      if (code === ITEM_NOT_FOUND) return undefined;
      if (code !== 0) throw failed("find-generic-password", code, stderr);

      return fromHex(stdout.trim());
    },
    async remove(device, slot) {
      const args = [
        "delete-generic-password",
        "-s",
        service,
        "-a",
        account(device, slot),
        await target(),
      ];

      const { code, stderr } = await security(env, args);
      if (code !== 0 && code !== ITEM_NOT_FOUND)
        throw failed("delete-generic-password", code, stderr);
    },
  };
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error ? String(error.code) : undefined;
}

function owned(directory: string): void {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new KeyStoreError(
      `${directory} is not a private directory of this user, so it is not used`,
    );
}

function files(root: string): Backend {
  const directory = (device: Id) => join(root, device);
  const path = (device: Id, slot: Slot) => join(directory(device), `${slot}.key`);

  return {
    name: `file:${root}`,
    async add(device, slot, pkcs8) {
      mkdirSync(directory(device), { recursive: true, mode: 0o700 });
      owned(directory(device));

      let descriptor: number;
      try {
        descriptor = openSync(path(device, slot), "wx", 0o600);
      } catch (error) {
        if (errorCode(error) === "EEXIST") return "exists";
        throw error;
      }

      try {
        writeFileSync(descriptor, pkcs8);
      } catch (error) {
        rmSync(path(device, slot), { force: true });
        throw error;
      } finally {
        closeSync(descriptor);
      }

      return "added";
    },
    async find(device, slot) {
      let descriptor: number;
      try {
        descriptor = openSync(path(device, slot), "r");
      } catch (error) {
        if (errorCode(error) === "ENOENT") return undefined;
        throw error;
      }

      try {
        owned(directory(device));

        if ((fstatSync(descriptor).mode & 0o077) !== 0)
          throw new KeyStoreError(
            `${path(device, slot)} is open to other users, so it is not read`,
          );

        return new Uint8Array(readFileSync(descriptor));
      } finally {
        closeSync(descriptor);
      }
    },
    async remove(device, slot) {
      rmSync(path(device, slot), { force: true });

      try {
        rmdirSync(directory(device));
      } catch (error) {
        if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTEMPTY") throw error;
      }
    },
  };
}

type Stores = { readonly current: Backend; readonly former?: Backend };

function stores(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, root: string): Stores {
  const mode = env.HUB_KEYS ?? "";
  if (mode !== "" && mode !== "file") throw new KeyStoreError(`HUB_KEYS takes file, not ${mode}`);
  if (mode !== "" || platform !== "darwin") return { current: files(root) };

  let login: Promise<string> | undefined;
  const target = () => (login ??= loginKeychain(env));
  return {
    current: keychain(env, SERVICE, target),
    former: keychain(env, FORMER_SERVICE, target),
  };
}

type Pair = { readonly [slot in Slot]?: Bytes };

type Complete = { readonly [slot in Slot]: Bytes };

type Found = { readonly current: Pair; readonly former: Pair };

type Move = {
  readonly keys: Complete | undefined;
  readonly add: readonly Slot[];
  readonly remove: readonly Slot[];
};

async function find(store: Backend | undefined, device: Id): Promise<Pair> {
  if (store === undefined) return {};
  const [sign, wrap] = await Promise.all(SLOTS.map((slot) => store.find(device, slot)));
  return { sign, wrap };
}

async function look(stores: Stores, device: Id): Promise<Found> {
  const current = await find(stores.current, device);
  if (!complete(current)) return { current, former: await find(stores.former, device) };

  const former = await find(stores.former, device).catch(() => ({}));
  return { current, former };
}

function complete(pair: Pair): Complete | undefined {
  const { sign, wrap } = pair;
  return sign && wrap ? { sign, wrap } : undefined;
}

function matches(left: Bytes | undefined, right: Bytes | undefined): boolean {
  return left !== undefined && right !== undefined && equal(left, right);
}

function plan({ current, former }: Found, device: Id): Move {
  const kept = complete(current);
  if (kept) {
    const left = SLOTS.filter((slot) => former[slot]);
    const copies = left.every((slot) => matches(former[slot], kept[slot]));
    return { keys: kept, add: [], remove: copies ? left : [] };
  }

  const moving = complete(former);
  if (!moving) return { keys: undefined, add: [], remove: [] };

  if (SLOTS.some((slot) => current[slot] && !matches(current[slot], moving[slot])))
    throw new KeyStoreError(
      `device ${device} holds a half pair under ${SERVICE} that differs from its ${FORMER_SERVICE} keys`,
    );

  return { keys: moving, add: SLOTS.filter((slot) => !current[slot]), remove: SLOTS };
}

async function carry(stores: Stores, device: Id): Promise<Complete | undefined> {
  const { current, former } = stores;
  const move = plan(await look(stores, device), device);
  const { keys } = move;
  if (keys === undefined || former === undefined) return keys;

  const added: Slot[] = [];
  try {
    for (const slot of move.add)
      if ((await current.add(device, slot, keys[slot])) === "added") added.push(slot);

    const written = await find(current, device);

    if (SLOTS.some((slot) => !matches(written[slot], keys[slot])))
      throw new KeyStoreError(
        `device ${device} keys did not read back from ${SERVICE}, so ${FORMER_SERVICE} keeps them`,
      );
  } catch (error) {
    await Promise.allSettled(added.map((slot) => current.remove(device, slot)));
    throw error;
  }

  for (const slot of move.remove) await former.remove(device, slot);

  return keys;
}

async function parse(store: Backend, device: Id, keys: Complete): Promise<DeviceKeys> {
  try {
    return { sign: await importSigning(keys.sign), wrap: await importWrapping(keys.wrap) };
  } catch {
    throw new KeyStoreError(`the ${store.name} keys of device ${device} do not parse`);
  }
}

async function write(store: Backend, device: Id, keys: DeviceKeys): Promise<void> {
  const added: Slot[] = [];
  try {
    for (const slot of SLOTS) {
      if ((await store.add(device, slot, exportPrivate(keys[slot]))) === "exists")
        throw new KeyStoreError("device keys exist");

      added.push(slot);
    }
  } catch (error) {
    for (const slot of added) await store.remove(device, slot);
    throw error;
  }
}

export function keyStore(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): KeyStore {
  if (!env.HOME) throw new KeyStoreError("HOME is not set");

  const root = join(env.HOME, ".agents", "hub");
  const both = stores(env, platform, root);
  const store = both.current;
  const cached = (device: Id) => `${store.name}\n${device}`;
  async function exclusive<T>(device: Id, run: () => Promise<T>): Promise<T> {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return withLock(join(root, `${device}.lock`), `device ${device} keys`, run);
  }

  async function locked(device: Id, run: () => Promise<void>): Promise<void> {
    try {
      await exclusive(device, run);
    } finally {
      read.delete(cached(device));
    }
  }

  async function enrolled(device: Id): Promise<Enrollment> {
    const found = await look(both, device);
    const kept = complete(found.current);
    const settled = !both.former || (kept !== undefined && plan(found, device).remove.length === 0);

    const keys = settled ? kept : await exclusive(device, () => carry(both, device));
    if (keys === undefined) return "not enrolled";

    return parse(store, device, keys);
  }

  return {
    async create(device) {
      const keys: DeviceKeys = { sign: await signingKeys(), wrap: await wrappingKeys() };
      await locked(device, async () => {
        const former = await find(both.former, device);
        if (SLOTS.some((slot) => former[slot])) throw new KeyStoreError("device keys exist");
        await write(store, device, keys);
      });

      return keys;
    },
    read(device) {
      const key = cached(device);
      const known = read.get(key);
      if (known) return known;

      const loading = enrolled(device);
      read.set(key, loading);
      loading.catch(() => {
        if (read.get(key) === loading) read.delete(key);
      });

      return loading;
    },
    delete(device) {
      return locked(device, async () => {
        for (const backend of [both.former, both.current])
          if (backend) for (const slot of SLOTS) await backend.remove(device, slot);
      });
    },
  };
}
