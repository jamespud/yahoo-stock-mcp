import { venue } from "../providers/venue.js";
import type { SqliteConnection } from "./database.js";

export function yahooIdentityResolver(db: SqliteConnection["db"]) {
  // A local ticker is a Yahoo identifier only when it has no override.
  // Keep both indexed lookups and the columns' NOCASE comparison.
  const lookup = db.prepare(`
    SELECT id FROM instruments
    WHERE yahoo_symbol = ? OR (symbol = ? AND (yahoo_symbol IS NULL OR yahoo_symbol = ''))
    LIMIT 2`);
  const occupied = db.prepare("SELECT 1 FROM instruments WHERE symbol = ?");
  function resolve(symbol: string, expected?: number) {
    const matches = lookup.all(symbol, symbol);
    if (matches.length > 1) throw new Error(`ambiguous Yahoo mapping for ${symbol}`);
    const id = matches.length ? Number(matches[0].id) : undefined;
    if (expected !== undefined && id !== expected) {
      throw new Error(
        `Yahoo mapping mismatch for ${symbol}: expected instrument ${expected}, found ${id ?? "none"}`,
      );
    }
    if (id === undefined && occupied.get(symbol)) {
      throw new Error(`Yahoo mapping conflict: local symbol ${symbol} tracks a different Yahoo symbol`);
    }
    return id;
  }

  return resolve;
}

// Provider requests are scoped by local symbol. Never create a second owner for an alias.
export function assertProviderIdentity(
  db: SqliteConnection["db"],
  scope: string,
  ticker: string,
  investingId?: number,
  exchange?: string | null,
) {
  const local = db.prepare("SELECT id,yahoo_symbol,investing_id,exchange FROM instruments WHERE symbol=?").get(scope);
  const expected = String(local?.yahoo_symbol || scope).toUpperCase();
  if (expected !== ticker.toUpperCase() || yahooIdentityResolver(db)(expected) !== local?.id)
    throw Error("Provider identities changed or ticker already bound: " + scope);
  if (investingId != null) {
    if (typeof exchange !== "string" || !venue(exchange) || (local?.exchange && venue(String(local.exchange)) !== venue(exchange)))
      throw Error("Provider identities changed or exchange missing/mismatched: " + scope);
  }
  if (investingId == null) return;
  if (
    (local?.investing_id != null && local.investing_id !== investingId) ||
    db.prepare("SELECT 1 FROM instruments WHERE investing_id=? AND symbol<>?").get(investingId, scope)
  )
    throw Error("Provider identities changed or Investing ID already bound: " + scope);
}
