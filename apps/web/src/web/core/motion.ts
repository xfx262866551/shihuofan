type Change = 'login' | 'route' | 'drawer' | 'modal';
export interface RenderOptions {
  resetScroll?: boolean;
  focusKey?: string;
  afterRender?: () => void;
}

let active: ViewTransition | undefined;
let pending: RenderOptions | undefined;
let entrance: { selector: string; start: number } | undefined;

// The shell replaces its children when data arrives. Continue the CSS entrance
// at the same point instead of restarting it for each response.
function fallback(change?: Change): void {
  const now = performance.now();
  if (change) {
    const selector = change === 'drawer' ? '.drawer-layer' : change === 'modal' ? '.modal-layer' : '.page';
    entrance = { selector, start: now };
  }
  if (!entrance) return;
  const elapsed = now - entrance.start;
  const target = document.querySelector<HTMLElement>(entrance.selector);
  if (!target || elapsed >= 180) {
    entrance = undefined;
    return;
  }
  target.style.setProperty('--elapsed', -elapsed + 'ms');
  target.classList.add('is-enter');
}

// A route can issue several renders before the browser takes the old snapshot.
// Paint the latest state once, keeping scroll and focus requests from the first.
export function transition(change: Change | undefined, options: RenderOptions,
  paint: (options: RenderOptions) => void): void {
  if (pending) {
    Object.assign(pending, options);
    return;
  }
  if ((!change && !entrance) || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    entrance = undefined;
    paint(options);
    return;
  }
  if (!document.startViewTransition) {
    paint(options);
    fallback(change);
    return;
  }
  const root = document.documentElement;
  active?.skipTransition();
  root.dataset.motion = change;
  const batch = { ...options };
  pending = batch;
  const update = () => {
    if (pending !== batch) return;
    pending = undefined;
    paint(batch);
  };
  const effect = document.startViewTransition(update);
  active = effect;
  // A quick second navigation may skip the snapshot. The DOM update still runs.
  void effect.ready.catch(() => {});
  void effect.finished.finally(() => {
    if (active !== effect) return;
    active = undefined;
    delete root.dataset.motion;
  });
}

export function stopTransition(): void {
  active?.skipTransition();
  pending = undefined;
  entrance = undefined;
}
