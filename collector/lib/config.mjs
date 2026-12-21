import fs from 'node:fs';
import path from 'node:path';
import { configPath, ensureDataDir } from './paths.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function loadConfig({ env = process.env } = {}) {
  let config;
  try { config = JSON.parse(fs.readFileSync(configPath(env), 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    config = {};
  }
  if (!object(config)) throw new TypeError('config.json must contain an object');
  const result = { ...config };
  if (config.accountAliases !== undefined && (!object(config.accountAliases)
    || Object.values(config.accountAliases).some(v => typeof v !== 'string'))) throw new TypeError('accountAliases must map ids to ids');
  for (const key of ['claudeAccounts', 'accountNames', 'prices']) {
    if (config[key] !== undefined && !object(config[key])) throw new TypeError(`${key} must be an object`);
    result[key] = config[key] ?? {};
  }
  // codexPlanAccounts: Codex plan type -> account id, e.g. {"self_serve_business_prolite": "codex-work"}.
  if (config.codexPlanAccounts !== undefined && (!object(config.codexPlanAccounts)
    || Object.values(config.codexPlanAccounts).some(v => typeof v !== 'string'))) throw new TypeError('codexPlanAccounts must map plan types to account ids');
  // codexCreditsAccount: account id for Codex events of an unmapped plan that report company credits, e.g. "codex-work".
  if (config.codexCreditsAccount !== undefined && typeof config.codexCreditsAccount !== 'string') throw new TypeError('codexCreditsAccount must be an account id');
  // hiddenLimits: account ids whose Limits card is not shown (and, for Claude, not checked), e.g. ["claude-global"].
  if (config.hiddenLimits !== undefined && (!Array.isArray(config.hiddenLimits) || config.hiddenLimits.some(v => typeof v !== 'string')))
    throw new TypeError('hiddenLimits must be a list of account ids');
  return result;
}

// accountAliases merges ids that name the same account on different machines (one machine tags Globex by its
// organization as claude-globex, another by its folder as claude-global). Follows chains; stops on a cycle.
export function canonicalAccount(config, id) {
  const aliases = config?.accountAliases ?? {};
  const seen = new Set();
  while (typeof id === 'string' && Object.hasOwn(aliases, id) && typeof aliases[id] === 'string' && aliases[id] && !seen.has(id)) {
    seen.add(id); id = aliases[id];
  }
  return id;
}

// Only the account mapping is copied. The legacy file is always read-only, and
// an existing nonempty mapping in our configuration takes precedence.
export function importAiusageAccounts({ home, env = process.env }) {
  if (typeof home !== 'string' || !home) throw new TypeError('An explicit home directory is required');
  const config = loadConfig({ env });
  if (Object.keys(config.claudeAccounts).length) return config;
  let accounts;
  try {
    accounts = JSON.parse(fs.readFileSync(path.join(home, '.aiusage', 'config.json'), 'utf8'))?.claudeAccounts;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return config;
    throw error;
  }
  if (!object(accounts) || !Object.keys(accounts).length) return config;
  const merged = { ...config, claudeAccounts: accounts };
  ensureDataDir(env);
  fs.writeFileSync(configPath(env), JSON.stringify(merged, null, 2) + '\n');
  return merged;
}
// { alias: canonical } for every alias whose chain ends somewhere else, for grouping in queries.
export function resolvedAliases(config) {
  const result = {};
  for (const alias of Object.keys(config?.accountAliases ?? {})) {
    const target = canonicalAccount(config, alias);
    if (typeof target === 'string' && target && target !== alias) result[alias] = target;
  }
  return result;
}
