import { evaluateProfit, type ProfitInput } from '@selection/core';
import { vnDefaults, vnFxRate } from '@selection/db';

export function previewVn(input: Omit<ProfitInput, 'currency' | 'fxToCny' | 'fxStatus'>) {
  return evaluateProfit({ ...input, currency: vnDefaults.currency, fxToCny: vnFxRate.rate, fxStatus: 'unverified' });
}
export * from './server.js';
