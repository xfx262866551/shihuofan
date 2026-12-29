import { getApiBase } from './api.js';
import { bindEvents } from './core/events.js';
import { renderToasts } from './core/feedback.js';
import { parseHashPage } from './core/router.js';
import { reconnect } from './core/session.js';
import { render } from './core/shell.js';
import { state } from './store.js';
import { readOnboardingPref } from './view-onboarding.js';

export function initApp(): void {
  const hashPage = parseHashPage();
  if (hashPage) state.page = hashPage;
  state.apiBaseDraft = getApiBase();
  state.onboarding.pref = readOnboardingPref();
  bindEvents();
  render();
  renderToasts();
  void reconnect(false);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => initApp());
} else {
  initApp();
}
