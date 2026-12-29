
import { spinner } from '../../icons.js';

export function fieldValue(fields: FormData, key: string): string {
  return String(fields.get(key) ?? '').trim();
}

const idleContent = new WeakMap<HTMLButtonElement, Node[]>();
const busyLabels: Record<string, string> = {
  login: '正在登录…', setup: '正在创建账号…', 'product-import': '正在导入…',
};

// These forms stay mounted across page refreshes. Preserve their icons and labels.
export function setSubmitBusy(form: HTMLFormElement, busy: boolean): void {
  const button = form.querySelector<HTMLButtonElement>('button[type=submit]');
  if (!button || busy === idleContent.has(button)) return;
  if (busy) {
    form.setAttribute('aria-busy', 'true');
    idleContent.set(button, Array.from(button.childNodes));
    button.innerHTML = spinner('spinner-sm') + (busyLabels[form.dataset.form ?? ''] ?? '正在保存…');
  } else {
    form.removeAttribute('aria-busy');
    button.replaceChildren(...idleContent.get(button)!);
    idleContent.delete(button);
  }
  button.disabled = busy;
}

export function setFormBusy(form: HTMLFormElement, busy: boolean): void {
  setSubmitBusy(form, busy);
  form.inert = busy;
}
