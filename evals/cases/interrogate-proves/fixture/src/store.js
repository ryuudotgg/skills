import { createClient } from "redis";

export async function connect(url = process.env.REDIS_URL) {
  if (!url) throw new Error("REDIS_URL is not set");

  const client = createClient({ url });
  await client.connect();
  return client;
}

export async function remember(client, key, value, ttlMs) {
  await client.set(key, JSON.stringify(value), { PX: ttlMs });
}

export async function recall(client, key) {
  const raw = await client.get(key);
  return raw === null ? undefined : JSON.parse(raw);
}
