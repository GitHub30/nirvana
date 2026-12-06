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

export function Toasts({ dict, toasts, onDismiss, onHold }: ToastsProps) {
  const ref = useRef<HTMLDivElement>(null);
  // lets focus scrolling keep the focused control above the toasts (styles.css scroll-padding-bottom), WCAG 2.4.11
  useHeightVar(ref, '--toasts-h');
  return (
    <div class="toasts" role="status" aria-live="polite" ref={ref}>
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
          <button type="button" class="toast-close" aria-label={t.dismissLabel ?? dict.dismiss} onClick={() => onDismiss(t.id)}>
            <IconX size={16} />
          </button>
        </div>
      ))}
    </div>
  );
}
