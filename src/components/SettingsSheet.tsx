import { useEffect, useRef } from 'preact/hooks';
import { fmt } from '../i18n';
import type { Dict } from '../i18n/types';
import type { Session } from '../lib/auth';
import { APP_VERSION } from '../lib/config';
import { useHeightVar } from '../lib/hooks';
import type { SyncState } from '../lib/sync';
import type { ThemePref } from '../lib/theme';
import {
  IconAuto,
  IconCloud,
  IconDownload,
  IconInstall,
  IconLogOut,
  IconMaximize,
  IconMinimize,
  IconMoon,
  IconRefresh,
  IconRotateCcw,
  IconSun,
  IconTrash,
  IconUpload,
  IconX,
} from './icons';

export type GsiState = 'idle' | 'loading' | 'ready' | 'error';

interface SheetProps {
  open: boolean;
  dict: Dict;
  locale: string;
  session: Session | null;
  sync: SyncState;
  gsi: GsiState;
  theme: ThemePref;
  canFullscreen: boolean;
  isFullscreen: boolean;
  canInstall: boolean;
  onClose: () => void;
  onRenderGoogleButton: (el: HTMLElement) => void;
  onSignOut: () => void;
  onSyncNow: () => void;
  onDeleteCloud: () => void;
  onTheme: (t: ThemePref) => void;
  onFullscreen: () => void;
  onInstall: () => void;
  onExport: () => void;
  onImport: (file: File) => void;
  onReset: () => void;
  /** shown over the sheet (the toasts, while it is open) */
  children?: preact.ComponentChildren;
}

export function SettingsSheet(p: SheetProps) {
  const { dict } = p;
  const dialog = useRef<HTMLDialogElement>(null);
  const gsiBox = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const head = useRef<HTMLDivElement>(null);
  useHeightVar(head, '--sheet-head-h'); // focus scrolling in the sheet keeps clear of its sticky head

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (p.open && !d.open) d.showModal();
    if (!p.open && d.open) d.close();
  }, [p.open]);

  useEffect(() => {
    if (p.open && !p.session && p.gsi === 'ready' && gsiBox.current) p.onRenderGoogleButton(gsiBox.current);
  }, [p.open, p.session, p.gsi, p.theme]);

  const syncText = () => {
    switch (p.sync.status) {
      case 'syncing':
        return dict.syncing;
      case 'offline':
        return dict.syncOffline;
      case 'error':
        return dict.syncError;
      case 'limited':
        return fmt(dict.syncLimited, {
          time: p.sync.resumeAt
            ? new Intl.DateTimeFormat(p.locale, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(p.sync.resumeAt))
            : '—',
        });
      case 'full':
        return dict.syncFull;
      default:
        return p.sync.lastSync
          ? fmt(dict.syncedAt, {
              time: new Intl.DateTimeFormat(p.locale, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(p.sync.lastSync)),
            })
          : dict.syncNever;
    }
  };

  const themes: { value: ThemePref; label: string; icon: preact.JSX.Element }[] = [
    { value: 'system', label: dict.themeSystem, icon: <IconAuto size={18} /> },
    { value: 'light', label: dict.themeLight, icon: <IconSun size={18} /> },
    { value: 'dark', label: dict.themeDark, icon: <IconMoon size={18} /> },
  ];

  return (
    <dialog
      ref={dialog}
      class="sheet"
      aria-labelledby="settings-title"
      onClose={p.onClose}
      onClick={(e) => {
        // click on the backdrop closes
        if (e.target === dialog.current) p.onClose();
      }}
    >
      <div class="sheet-inner">
        <div class="sheet-head" ref={head}>
          <h2 id="settings-title">{dict.settings}</h2>
          <button type="button" class="icon-btn" aria-label={dict.close} title={dict.close} onClick={p.onClose}>
            <IconX />
          </button>
        </div>

        <section class="sheet-section" aria-labelledby="sec-account">
          <h3 id="sec-account">{dict.accountSection}</h3>
          {p.session ? (
            <>
              <div class="profile">
                {p.session.user.picture ? (
                  <img class="avatar avatar-lg" src={p.session.user.picture} alt="" width={44} height={44} referrerpolicy="no-referrer" />
                ) : (
                  <span class="avatar avatar-lg avatar-fallback" aria-hidden="true">
                    {[...p.session.user.name.trim()][0]?.toUpperCase() ?? '?'}
                  </span>
                )}
                <div class="profile-text">
                  <p class="profile-name">{p.session.user.name}</p>
                  {p.session.user.email && <p class="profile-email">{p.session.user.email}</p>}
                </div>
              </div>
              <p class={`sync-status s-${p.sync.status}`} role="status">
                <IconCloud size={16} />
                {syncText()}
              </p>
              <div class="btn-row">
                <button type="button" class="btn" onClick={p.onSyncNow} disabled={p.sync.status === 'syncing'}>
                  <IconRefresh size={18} />
                  {dict.syncNow}
                </button>
                <button type="button" class="btn" onClick={p.onSignOut}>
                  <IconLogOut size={18} />
                  {dict.signOut}
                </button>
              </div>
              <button type="button" class="btn btn-ghost danger" onClick={p.onDeleteCloud}>
                <IconTrash size={18} />
                {dict.deleteCloud}
              </button>
            </>
          ) : (
            <>
              <p class="note">{dict.signInPitch}</p>
              <div class="gsi-box" ref={gsiBox} />
              {p.gsi === 'loading' && (
                <p class="hint" role="status">
                  {dict.signInLoading}
                </p>
              )}
              {p.gsi === 'error' && (
                <p class="hint error" role="alert">
                  {dict.signInUnavailable}
                </p>
              )}
            </>
          )}
        </section>

        <section class="sheet-section" aria-labelledby="sec-appearance">
          <h3 id="sec-appearance">{dict.appearance}</h3>
          <div class="segmented" role="radiogroup" aria-label={dict.theme}>
            {themes.map((t) => (
              <label key={t.value} class={p.theme === t.value ? 'seg on' : 'seg'}>
                <input
                  type="radio"
                  name="theme"
                  value={t.value}
                  checked={p.theme === t.value}
                  onChange={() => p.onTheme(t.value)}
                  class="sr-only"
                />
                {t.icon}
                <span>{t.label}</span>
              </label>
            ))}
          </div>
          <div class="btn-col">
            {p.canFullscreen && (
              <button type="button" class="btn" onClick={p.onFullscreen}>
                {p.isFullscreen ? <IconMinimize size={18} /> : <IconMaximize size={18} />}
                {p.isFullscreen ? dict.exitFullscreen : dict.fullscreen}
              </button>
            )}
            {p.canInstall && (
              <button type="button" class="btn" onClick={p.onInstall}>
                <IconInstall size={18} />
                {dict.install}
              </button>
            )}
          </div>
        </section>

        <section class="sheet-section" aria-labelledby="sec-data">
          <h3 id="sec-data">{dict.data}</h3>
          <div class="btn-col">
            <button type="button" class="btn" onClick={p.onExport}>
              <IconDownload size={18} />
              {dict.exportData}
            </button>
            <button type="button" class="btn" onClick={() => fileInput.current?.click()}>
              <IconUpload size={18} />
              {dict.importData}
            </button>
            <input
              ref={fileInput}
              type="file"
              accept="application/json,.json"
              hidden
              onChange={(e) => {
                const input = e.currentTarget;
                const file = input.files?.[0];
                if (file) p.onImport(file);
                input.value = '';
              }}
            />
            <button type="button" class="btn btn-ghost" onClick={p.onReset}>
              <IconRotateCcw size={18} />
              {dict.resetItems}
            </button>
          </div>
          <p class="note">{dict.privacyNote}</p>
        </section>

        <p class="version">
          {dict.version} {APP_VERSION}
        </p>
      </div>
      {p.children}
    </dialog>
  );
}
