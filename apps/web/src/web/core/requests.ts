// Sequence numbers protect continuations (including timers and file reads).
export const sequence = {
  site: 0, pool: 0, detail: 0, checks: 0, shops: 0, exports: 0, poll: 0, onboarding: 0,
};

// A narrower change must leave unrelated work, e.g. run polling, intact.
const scope = { session: 0, site: 1, environment: 2, product: 3, shop: 4 };
type Scope = keyof typeof scope;
const active = new Map<AbortController, Scope>();
const epochs: Record<Scope, number> = { session: 0, site: 0, environment: 0, product: 0, shop: 0 };
let epoch = 0;

export function advanceEpoch(change: Scope): void {
  epoch++;
  for (const key of Object.keys(scope) as Scope[]) {
    if (scope[key] >= scope[change]) epochs[key] = epoch;
  }
  for (const [controller, key] of active) {
    if (scope[key] >= scope[change]) {
      controller.abort();
      active.delete(controller);
    }
  }
}

export const cancelSessionRequests = () => advanceEpoch('session');
export const cancelSiteRequests = () => advanceEpoch('site');

export function trackRequest(path: string, siteScoped: boolean) {
  const key: Scope = !siteScoped ? 'session'
    : /^\/(exports|publish-jobs)\b|\/(shop-evaluation|export|shipping-check)\b/.test(path) ? 'shop'
    : /^\/products\/(?:import|archive-batch)\b|\/(?:un)?archive$/.test(path) ? 'environment'
    : /^\/products\//.test(path) ? 'product'
    : /^\/(products|shops)\b/.test(path) ? 'environment' : 'site';
  const controller = new AbortController();
  const started = epochs[key];
  active.set(controller, key);
  return {
    controller,
    current: () => started === epochs[key] && !controller.signal.aborted,
    release: () => active.delete(controller),
  };
}
