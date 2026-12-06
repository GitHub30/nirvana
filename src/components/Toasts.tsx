import { useRef } from 'preact/hooks';
import type { Dict } from '../i18n/types';
import { type Toast, useHeightVar } from '../lib/hooks';
import { IconX } from './icons';

interface ToastsProps {
  dict: Dict;
  toasts: Toast[];
  onDismiss: (id: number) => void;
  onHold: (t: Toast, held: boolean) => void;
}

/** The focused control, scrolled clear of the toasts when they grow over it (WCAG 2.4.11). */
function revealFocus(stack: HTMLElement): void {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body || stack.contains(active) || !stack.offsetHeight) return;
  const a = active.getBoundingClientRect();
  const t = stack.getBoundingClientRect();
  // (the scroll padding below the focused control is the stack's height now: styles.css)
  if (a.bottom > t.top && a.top < t.bottom && a.right > t.left && a.left < t.right) active.scrollIntoView({ block: 'nearest' });
}

export function Toasts({ dict, toasts, onDismiss, onHold }: ToastsProps) {
  const ref = useRef<HTMLDivElement>(null);
  /** where focus was before it moved into the toasts: it goes back there when a toast is dismissed */
  const cameFrom = useRef<HTMLElement | null>(null);
  // lets focus scrolling keep the focused control above the toasts (styles.css scroll-padding-bottom), WCAG 2.4.11;
  // a control focused while the stack grew (a deletion focuses the next item) is moved clear of it
  useHeightVar(ref, '--toasts-h', revealFocus);

  const dismiss = (id: number, toast: HTMLElement) => {
    const hadFocus = toast.contains(document.activeElement);
    onDismiss(id);
    if (!hadFocus) return;
    // the toast and its focused button go away: focus goes back where it came from, never to <body>
    requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      const back = cameFrom.current;
      (back?.isConnected && !ref.current?.contains(back) ? back : document.getElementById('main'))?.focus();
    });
  };

  return (
    // aria-atomic false: only a new toast is read, not the ones still on screen
    <div
      class="toasts"
      role="status"
      aria-live="polite"
      aria-atomic="false"
      ref={ref}
      onFocusIn={(e) => {
        const from = e.relatedTarget;
        if (from instanceof HTMLElement && !e.currentTarget.contains(from)) cameFrom.current = from;
      }}
    >
      {toasts.map((t) => (
        <div
          class="toast"
          key={t.id}
          lang={t.lang}
          onPointerEnter={() => onHold(t, true)}
          onPointerLeave={(e) => onHold(t, e.currentTarget.contains(document.activeElement))}
          onFocusIn={() => onHold(t, true)}
          onFocusOut={(e) => onHold(t, e.currentTarget.contains(e.relatedTarget as Node | null) || e.currentTarget.matches(':hover'))}
        >
          <span class="toast-msg">{t.message}</span>
          {t.action && (
            <button
              type="button"
              class="toast-action"
              onClick={() => {
                t.action!.run();
                onDismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          <button
            type="button"
            class="toast-close"
            aria-label={t.dismissLabel ?? dict.dismiss}
            onClick={(e) => dismiss(t.id, e.currentTarget.closest<HTMLElement>('.toast')!)}
          >
            <IconX size={16} />
          </button>
        </div>
      ))}
    </div>
  );
}
