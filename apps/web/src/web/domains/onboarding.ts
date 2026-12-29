import { sequence } from '../core/requests.js';
import { api } from '../api.js';
import { render } from '../core/shell.js';
import { normalizeOnboarding } from '../normalize.js';
import { workspaceReady, state } from '../store.js';

// Onboarding checklist: optional data. Never toast, never flip the connection banner;
// when the endpoint is missing the checklist falls back to locally derived progress.

export async function loadOnboarding(): Promise<void> {
  if (!workspaceReady() || !state.sites.length || state.connection === 'offline') return;
  const seq = ++sequence.onboarding;
  try {
    const data = normalizeOnboarding(await api.getOnboarding());
    if (seq !== sequence.onboarding) return;
    const firstTime = !state.onboarding.loaded;
    state.onboarding.loaded = true;
    if (data) {
      const sig = JSON.stringify(data);
      if (sig !== state.onboarding.sig) {
        state.onboarding.data = data;
        state.onboarding.sig = sig;
        render();
        return;
      }
    }
    if (firstTime) render();
  } catch {
    if (seq !== sequence.onboarding) return;
    if (!state.onboarding.loaded) {
      state.onboarding.loaded = true;
      render();
    }
  }
}
