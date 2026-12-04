import type { AlertLevel, ParsedObservation, SourceConfig } from './types.js';

export interface PriceEvaluation {
  level: AlertLevel;
  totalEur?: number;
  notes: string[];
}

export interface PriceLimits {
  /** Hard ceiling: above it, no notification at all. */
  maxPriceEur: number;
  dealPriceEur: number;
  /** Budget for new items. Defaults to maxPriceEur. */
  budgetNewEur?: number;
  /** Budget for refurbished items. Defaults to budgetNewEur. */
  budgetRefurbEur?: number;
  /** Report over-budget hits (below max) quietly. Default: yes. */
  notifyOverBudget?: boolean;
}

/** Prices below this are treated as parser errors, instalments or accessories. */
export const PLAUSIBILITY_FLOOR_EUR = 150;

/**
 * Price rules on the total including shipping:
 * ≤ budget → alert, ≤ deal → deal alert, over budget up to max → quiet hint, above max → nothing.
 * Unknown shipping is written into the notes; an unknown price is only a quiet hint.
 */
export function evaluatePrice(obs: ParsedObservation, source: SourceConfig, limits: PriceLimits): PriceEvaluation {
  const notes: string[] = [];
  if (obs.productMismatch) return { level: 'none', notes: [`wrong product: ${obs.productMismatch}`] };

  if (obs.priceEur === undefined) {
    // Unknown price could be above the ceiling, so it is only ever reported quietly.
    notes.push('price unknown');
    return { level: limits.notifyOverBudget === false ? 'none' : 'over', notes };
  }
  if (obs.priceEur < PLAUSIBILITY_FLOOR_EUR) return { level: 'none', notes: [`implausible price ${obs.priceEur} €`] };

  let total = obs.priceEur;
  const shipping = obs.shippingEur ?? source.shippingEur;
  if (shipping !== undefined) total += shipping;
  else notes.push('shipping unknown');
  total = Math.round(total * 100) / 100;

  if (total > limits.maxPriceEur) return { level: 'none', totalEur: total, notes: [...notes, `above ${limits.maxPriceEur} €`] };
  const budgetNew = limits.budgetNewEur ?? limits.maxPriceEur;
  const budget = source.condition === 'refurbished' ? (limits.budgetRefurbEur ?? budgetNew) : budgetNew;
  if (total > budget) {
    const level = limits.notifyOverBudget === false ? 'none' : 'over';
    return { level, totalEur: total, notes: [...notes, `over budget ${budget} €`] };
  }
  return { level: total <= limits.dealPriceEur ? 'deal' : 'normal', totalEur: total, notes };
}

export function isAvailable(state: string): boolean {
  return state === 'AVAILABLE_SIGNAL' || state === 'SHOP_AVAILABLE';
}
