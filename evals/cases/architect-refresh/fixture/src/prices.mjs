export class PriceList {
  constructor(rows) {
    this.prices = new Map(rows);
  }

  lookup(sku) {
    return this.prices.get(sku);
  }
}
