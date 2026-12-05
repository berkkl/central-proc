import type { PriceRates, PriceTier, Session, Tokens } from './types.ts';
import { totals, windows } from './engine/usage.ts';
import { isModelId, modelPrice } from '../web/shared.js';

const rates = (inputPerM: number, cacheReadPerM: number, cacheWritePerM: number, outputPerM: number): PriceRates =>
  ({ inputPerM, cacheReadPerM, cacheWritePerM, outputPerM });

const tiers: Record<PriceTier, PriceRates> = {
  1: rates(.25, .025, .30, 1.25),
  2: rates(1.50, .15, 1.88, 7.50),
  3: rates(2.50, .25, 2.50, 15),
  4: rates(15, 1.50, 18.75, 75),
};
const haiku = rates(1, .10, 1.25, 5);
const families: [RegExp, PriceRates][] = [
  [/\bastra\b/, rates(10, 1, 10, 40)],
  [/\bfable\b/, tiers[4]],
  [/\bneon\b.*\bxhigh\b|\bxhigh\b.*\bneon\b/, rates(5, .50, 5, 20)],
  [/\bopus\b/, rates(5, .50, 6.25, 25)],
  [/\bsol\b/, tiers[3]],
  [/\bneon\b(?!.*\blow\b)/, rates(2, .20, 2, 12)],
  [/\bgrok 4\b.*\bfast\b|\b(?:terra|carbon|fast)\b/, rates(.80, .08, .80, 4)],
  [/\bgrok 4\b/, rates(3, .75, 3, 15)],
  [/\bsonnet\b/, rates(3, .30, 3.75, 15)],
];
const rateFields = ['inputPerM', 'cacheReadPerM', 'cacheWritePerM', 'outputPerM'] as const;
const categories = ['input', 'cacheRead', 'cacheWrite', 'output'] as const;
type Overrides = Record<string, PriceRates>;

export function pricingOverrides(value: unknown): Overrides {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Pricing must be a per-model rate table.');
  const result: Overrides = Object.create(null);
  for (const [model, raw] of Object.entries(value)) {
    if (!isModelId(model) || !raw || typeof raw !== 'object' || Object.keys(raw).length !== rateFields.length
      || !rateFields.every(key => Object.hasOwn(raw, key) && Number.isFinite(raw[key]) && raw[key] >= 0 && raw[key] <= 100_000)
      || raw.cacheReadPerM > raw.inputPerM) throw new Error('Invalid model pricing rates.');
    result[model.toLowerCase()] = Object.fromEntries(rateFields.map(key => [key, raw[key]])) as unknown as PriceRates;
  }
  return result;
}

export function ratesFor(model = '', overrides?: Overrides): PriceRates {
  const id = model.toLowerCase();
  if (overrides && Object.hasOwn(overrides, id)) return overrides[id];
  const family = id.replace(/[^a-z0-9]+/g, ' ');
  if (/\bhaiku\b/.test(family)) return haiku;
  const tier = modelPrice(id).priceTier;
  if (tier === 1) return tiers[1];
  return families.find(([pattern]) => pattern.test(family))?.[1] ?? tiers[tier];
}

export function estimateCost(tokens: Tokens, price: PriceRates) {
  const costBreakdown = {
    input: tokens.input * price.inputPerM / 1e6,
    cacheRead: tokens.cacheRead * price.cacheReadPerM / 1e6,
    cacheWrite: tokens.cacheWrite * price.cacheWritePerM / 1e6,
    output: tokens.output * price.outputPerM / 1e6,
  };
  return {
    costUsd: Object.values(costBreakdown).reduce((sum, value) => sum + value, 0),
    cacheSavedUsd: tokens.cacheRead * (price.inputPerM - price.cacheReadPerM) / 1e6,
    freshTokens: tokens.input + tokens.cacheWrite + tokens.output,
    costBreakdown,
  };
}

function usageTotal() {
  const tokens = totals([]);
  return { ...tokens, ...estimateCost(tokens, tiers[2]) };
}

function accumulate(total: ReturnType<typeof usageTotal>, tokens: Tokens, price: PriceRates) {
  const cost = estimateCost(tokens, price);
  for (const key of categories) {
    total[key] += tokens[key];
    total.costBreakdown[key] += cost.costBreakdown[key];
  }
  total.reasoning += tokens.reasoning;
  total.costUsd += cost.costUsd;
  total.cacheSavedUsd += cost.cacheSavedUsd;
  total.freshTokens += cost.freshTokens;
}

export function sessionPricing(session: Session, overrides?: Overrides, defaultModel?: string) {
  const total = usageTotal();
  const turns = session.turns.map(turn => {
    const tokens = totals(turn.samples);
    const price = ratesFor(turn.model || session.model || defaultModel, overrides);
    accumulate(total, tokens, price);
    return { ...turn, ...estimateCost(tokens, price) };
  });
  const { costUsd, cacheSavedUsd, freshTokens, costBreakdown } = total;
  return { costUsd, cacheSavedUsd, freshTokens, costBreakdown, turns };
}

export function pricedWindows(sessions: Session[], now: number, overrides?: Overrides, defaultModel?: string) {
  const result = Object.fromEntries(Object.entries(windows).map(([label, hours]) =>
    [label, { start: now - hours * 3_600_000, usage: usageTotal() }]));
  for (const session of sessions) for (const turn of session.turns) {
    const price = ratesFor(turn.model || session.model || defaultModel, overrides);
    for (const point of turn.samples) for (const { start, usage } of Object.values(result)) {
      if (point.at >= start && point.at <= now) accumulate(usage, point, price);
    }
  }
  return Object.fromEntries(Object.entries(result).map(([label, { usage }]) => [label, usage]));
}
