// Partly ported from AIUsage 1.5.19, Copyright (c) the AIUsage authors, MIT.
import { rebuildAggregates, withTransaction } from './db.mjs';
import { resolvePrice } from './prices.mjs';

export function costUsd(price, t, { billThinking = false } = {}) {
  if (!price) return 0;
  // AIUsage bills thinking as output for Claude and the generic (Pi) parser.
  // Codex reasoning is already included in output, so it must not be billed twice.
  return ((t.input ?? 0) * price.input + (t.output ?? 0) * price.output
    + (t.cacheRead ?? 0) * (price.cacheRead ?? 0)
    + (t.cacheWrite5m ?? 0) * (price.cacheWrite5m ?? 0)
    + (t.cacheWrite1h ?? 0) * (price.cacheWrite1h ?? 2 * price.input)
    + (billThinking ? (t.thinking ?? 0) * price.output : 0)) / 1e6;
}

export function repriceAll(db, table) {
  return withTransaction(db, () => {
    const update = db.prepare('UPDATE records SET cost_usd=?,cost_source=? WHERE id=?');
    const rows = db.prepare("SELECT * FROM records WHERE cost_source IN ('pricing','unknown')").all();
    for (const row of rows) {
      const price = resolvePrice(table, row.model);
      const cost = costUsd(price, { input: row.input, output: row.output, cacheRead: row.cache_read,
        cacheWrite5m: row.cache_write_5m, cacheWrite1h: row.cache_write_1h, thinking: row.thinking },
      { billThinking: Boolean(row.bill_thinking) });
      update.run(cost, price ? 'pricing' : 'unknown', row.id);
    }
    rebuildAggregates(db);
    return rows.length;
  });
}
