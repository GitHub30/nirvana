import type { Dict } from '../i18n/types';
import type { Toast } from '../lib/hooks';
import { IconX } from './icons';

export function Toasts({ dict, toasts, onDismiss }: { dict: Dict; toasts: Toast[]; onDismiss: (id: number) => void }) {
  return (
    <div class="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div class="toast" key={t.id}>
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
          <button type="button" class="toast-close" aria-label={dict.dismiss} onClick={() => onDismiss(t.id)}>
            <IconX size={16} />
          </button>
        </div>
      ))}
    </div>
  );
}
