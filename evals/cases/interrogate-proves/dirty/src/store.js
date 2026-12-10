import { createClient } from "redis";

export async function connect(url = process.env.REDIS_URL) {
  if (!url) throw new Error("REDIS_URL is not set");

  const client = createClient({ url });
  await client.connect();
  return client;
}

export async function remember(client, key, value, ttlMs, prefix = "cache:") {
  await client.set(prefix + key, JSON.stringify(value), { EX: ttlMs });
}

export async function recall(client, key, prefix = "cache:") {
  const raw = await client.get(prefix + key);
  return raw === null ? undefined : JSON.parse(raw);
}
