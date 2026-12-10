export const shelves = ["north", "south", "east"];

export function restock(shelf: string, count: number): string {
  return `${shelf}:${count}`;
}
