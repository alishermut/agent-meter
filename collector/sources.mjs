import { loadConfig } from './lib/config.mjs';
import { loadPrices } from './lib/prices.mjs';
import { discoverClaude } from './parsers/claude.mjs';
import { discoverCodex } from './parsers/codex.mjs';
import { discoverGrok } from './parsers/grok.mjs';
import { discoverPi } from './parsers/pi.mjs';
import { discoverAntigravity } from './parsers/antigravity.mjs';
import { requireHome } from './parsers/common.mjs';

export function allSources({ home, env = process.env, config, prices }) {
  requireHome(home);
  config ??= loadConfig({ env });
  prices ??= loadPrices({ overrides: config.prices ?? {} });
  const options = { home, env, config, table: prices };
  return [...discoverClaude(options), ...discoverCodex(options), ...discoverGrok(options), ...discoverPi(options),
    ...discoverAntigravity(options)];
}
