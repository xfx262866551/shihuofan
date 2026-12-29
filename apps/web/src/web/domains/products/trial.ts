import { fmtCny } from '../../format.js';
import { state } from '../../store.js';

// This comparison is local to the open drawer. It cannot affect the evaluated quote.
export function updateTrial(source?: HTMLSelectElement): void {
  const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('[data-input="trial-cost"]'));
  const output = document.querySelector<HTMLOutputElement>('.quote-trial output');
  if (!output || !inputs.length) return;
  if (source) {
    const quote = source.value === '' ? null : state.detail.data?.quotes[Number(source.value)];
    inputs[0]!.value = String(quote?.priceCny ?? '');
    inputs[1]!.value = String(quote?.domesticShippingCny ?? '');
    inputs[2]!.value = String(state.detail.data?.evaluation.shippingCny ?? '');
  }
  const total = inputs.reduce((sum, input) => sum + input.valueAsNumber, 0);
  output.value = inputs.every(input => input.validity.valid) && Number.isFinite(total)
    ? '每件到手成本 ' + fmtCny(total) + '（未含平台费）' : '请填齐三项费用，免费请填 0。';
}
