export function total(items) {
  // Sum the prices
  return items.reduce((sum, item) => sum + item.price, 0);
}
