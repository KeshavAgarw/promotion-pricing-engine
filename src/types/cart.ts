export interface CartLine {
  readonly id: string;
  readonly productId: string;
  readonly category: string;
  readonly quantity: number;
  readonly unitPriceMinor: number;
}

export interface Cart {
  readonly lines: readonly CartLine[];
}

export interface CartUnit {
  readonly id: string;
  readonly lineId: string;
  readonly productId: string;
  readonly category: string;
  readonly unitPriceMinor: number;
}
