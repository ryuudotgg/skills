export function reserve(reservations, id, now) {
  if (reservations.get(id) > now) return false;
  reservations.set(id, now + 30_000);
  return true;
}
