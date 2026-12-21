export type Route = "pool" | "scanner" | "portfolio" | "standalone";
export interface Item {
  symbol: string;
  timestamp?: number;
  lastRestUpdate?: number;
  lastWsUpdate?: number;
  assembledAt?: number;
  price?: number;
  bid?: number;
  ask?: number;
  volume5m?: number;
  volumeAvg5m?: number;
  sources?: readonly string[];
}
export interface View {
  scope: string;
  batchId: number;
  route: Route;
  budgetMs: number;
  status: "warming" | "empty" | "ready" | "error";
  items: readonly Readonly<Item>[];
}
export interface SelectionInput {
  rows: readonly Item[];
  allowed: readonly string[];
  limit: number;
}
