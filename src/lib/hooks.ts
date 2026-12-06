import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

/** Re-renders when a subscribable source emits. */
export function useSubscription(subscribe: (fn: () => void) => () => void): number {
  const [tick, setTick] = useState(0);
  useEffect(() => subscribe(() => setTick((t) => t + 1)), [subscribe]);
  return tick;
}

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  message: string;
  action?: ToastAction;
  /** ms; 0 = sticky */
  duration: number;
}

let toastSeq = 0;

export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const timers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: number) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setToasts((ts) => ts.filter((t) => t.id !== id));
  }, []);

  const show = useCallback(
    (message: string, opts: { action?: ToastAction; duration?: number } = {}) => {
      const id = ++toastSeq;
      const duration = opts.duration ?? (opts.action ? 7000 : 4000);
      setToasts((ts) => [...ts.slice(-2), { id, message, duration, ...(opts.action ? { action: opts.action } : {}) }]);
      if (duration > 0) timers.current.set(id, setTimeout(() => dismiss(id), duration));
      return id;
    },
    [dismiss],
  );

  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  return { toasts, show, dismiss };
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
