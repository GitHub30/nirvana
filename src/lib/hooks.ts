import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

/** Re-renders when a subscribable source emits. */
export function useSubscription(subscribe: (fn: () => void) => () => void): number {
  const [tick, setTick] = useState(0);
  useEffect(() => subscribe(() => setTick((t) => t + 1)), [subscribe]);
  return tick;
}

export interface ToastAction {
  label: string;
  /** false: the toast stays (the action could not be done yet) */
  run: () => boolean | void;
}

export interface Toast {
  id: number;
  message: string;
  action?: ToastAction;
  /** ms; 0 = sticky */
  duration: number;
  /** language tag of a toast written in another language than the page (WCAG 3.1.2) */
  lang?: string;
  /** label of its close button, when the toast is in another language */
  dismissLabel?: string;
}

export interface ToastOptions {
  action?: ToastAction;
  duration?: number;
  lang?: string;
  dismissLabel?: string;
}

let toastSeq = 0;
const MAX_TOASTS = 3;

export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setToasts((ts) => ts.filter((t) => t.id !== id));
  }, []);

  /** (Re)starts a toast's timer; 0 = no timer. */
  const arm = useCallback(
    (id: number, ms: number) => {
      clearTimeout(timers.current.get(id));
      timers.current.delete(id);
      if (ms > 0) timers.current.set(id, setTimeout(() => dismiss(id), ms));
    },
    [dismiss],
  );

  const show = useCallback(
    (message: string, opts: ToastOptions = {}) => {
      const id = ++toastSeq;
      // A toast with an action (undo) stays until used or dismissed: no time limit on the action (WCAG 2.2.1).
      const { duration = opts.action ? 0 : 4000, ...rest } = opts;
      setToasts((ts) => {
        const next = [...ts, { id, message, duration, ...rest }];
        // too many: plain messages go first, the oldest first; an offer (undo) only when there are only offers
        while (next.length > MAX_TOASTS) {
          const plain = next.findIndex((t) => !t.action);
          next.splice(plain >= 0 && plain < next.length - 1 ? plain : 0, 1);
        }
        return next;
      });
      arm(id, duration);
      return id;
    },
    [arm],
  );

  /** Holds a timed toast while it is hovered or focused; it gets its full time again when released. */
  const hold = useCallback((t: Toast, held: boolean) => arm(t.id, held ? 0 : t.duration), [arm]);

  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  return { toasts, show, dismiss, hold };
}

/** Polite screen-reader announcements. */
export function useAnnouncer() {
  const [message, setMessage] = useState('');
  const announce = useCallback((m: string) => {
    setMessage('');
    requestAnimationFrame(() => setMessage(m));
  }, []);
  return { message, announce };
}

/**
 * Keeps a CSS custom property on <html> at an element's current height in px (sticky bars, toasts);
 * `onResize` runs once the new height is set.
 */
export function useHeightVar(ref: { current: HTMLElement | null }, name: string, onResize?: (el: HTMLElement) => void) {
  const resized = useRef(onResize);
  resized.current = onResize;
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const root = document.documentElement.style;
    const ro = new ResizeObserver(() => {
      root.setProperty(name, `${el.offsetHeight}px`);
      resized.current?.(el);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.removeProperty(name);
    };
  }, [ref, name]);
}

export function useMediaQuery(query: string, ssrValue = false): boolean {
  const [match, setMatch] = useState(() => (typeof matchMedia === 'function' ? matchMedia(query).matches : ssrValue));
  useEffect(() => {
    const mq = matchMedia(query);
    const on = () => setMatch(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return match;
}
