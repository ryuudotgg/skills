import { reserve } from "./reservations.js";

export async function processMail(message, reservations, send, now = Date.now()) {
  if (!reserve(reservations, message.id, now)) return "ack";

  try {
    await send(message);
    return "ack";
  } catch {
    return "retry";
  }
}
