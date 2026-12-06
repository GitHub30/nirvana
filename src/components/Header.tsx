import { useEffect, useRef, useState } from 'preact/hooks';
import { fmt } from '../i18n';
import { flagSrc, type Lang, langMeta, LANGS, langPath } from '../i18n/langs';
import type { Dict } from '../i18n/types';
import type { User } from '../lib/auth';
import { PREF_LANG } from '../lib/config';
import { useHeightVar } from '../lib/hooks';
import { writePref } from '../lib/storage';
import type { ThemePref } from '../lib/theme';
import { IconAuto, IconChevronDown, IconMoon, IconSun, IconUser, Lotus } from './icons';

interface HeaderProps {
  lang: Lang;
  dict: Dict;
  theme: ThemePref;
  user: User | null;
  onCycleTheme: () => void;
  onOpenSettings: () => void;
}

export function Header({ lang, dict, theme, user, onCycleTheme, onOpenSettings }: HeaderProps) {
  const themeName = theme === 'system' ? dict.themeSystem : theme === 'light' ? dict.themeLight : dict.themeDark;
  const bar = useRef<HTMLElement>(null);
  useHeightVar(bar, '--topbar-h'); // focus scrolling keeps clear of this sticky bar (styles.css .main *)
  return (
    <header class="topbar" ref={bar}>
      <div class="topbar-inner">
        <h1 class="brand">
          <Lotus size={34} class="brand-mark" />
          <span class="brand-text">
            <span class="brand-name">{dict.appName}</span>{' '}
            <span class="brand-tag">{dict.tagline}</span>
          </span>
        </h1>
        <div class="topbar-actions">
          <LangMenu lang={lang} dict={dict} />
          <button
            type="button"
            class="icon-btn"
            onClick={onCycleTheme}
            aria-label={fmt(dict.themeToggle, { name: themeName })}
            title={fmt(dict.themeToggle, { name: themeName })}
          >
            {theme === 'system' ? <IconAuto /> : theme === 'light' ? <IconSun /> : <IconMoon />}
          </button>
          <button
            type="button"
            class={user ? 'icon-btn avatar-btn' : 'pill-btn'}
            onClick={onOpenSettings}
            aria-haspopup="dialog"
            aria-label={user ? `${dict.openSettings} (${user.name})` : undefined}
            title={dict.openSettings}
          >
            {user?.picture ? (
              <img class="avatar" src={user.picture} alt="" width={30} height={30} referrerpolicy="no-referrer" />
            ) : user ? (
              <span class="avatar avatar-fallback" aria-hidden="true">
                {[...user.name.trim()][0]?.toUpperCase() ?? '?'}
              </span>
            ) : (
              <>
                <IconUser size={18} />
                <span class="pill-text">{dict.signIn}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </header>
  );
}

function LangMenu({ lang, dict }: { lang: Lang; dict: Dict }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const current = langMeta(lang);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    root.current?.querySelector<HTMLAnchorElement>('a[aria-current="true"]')?.focus();
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const onListKey = (e: KeyboardEvent) => {
    const links = [...(root.current?.querySelectorAll<HTMLAnchorElement>('.lang-list a') ?? [])];
    const i = links.indexOf(document.activeElement as HTMLAnchorElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = (i + 1) % links.length;
    else if (e.key === 'ArrowUp') next = (i - 1 + links.length) % links.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = links.length - 1;
    else if (e.key === 'Tab') setOpen(false);
    if (next >= 0) {
      e.preventDefault();
      links[next]?.focus();
    }
  };

  const choose = (e: MouseEvent, code: Lang) => {
    writePref(PREF_LANG, code);
    if (code === lang) {
      e.preventDefault();
      setOpen(false);
      return;
    }
    // keep the current view when switching language
    const search = typeof location !== 'undefined' ? location.search : '';
    if (search) {
      e.preventDefault();
      location.href = langPath(code) + search;
    }
  };

  return (
    <div class="lang" ref={root}>
      <button
        ref={button}
        type="button"
        class="lang-btn"
        aria-expanded={open}
        aria-controls="lang-list"
        onClick={() => setOpen((o) => !o)}
      >
        <img class="flag" src={flagSrc(current)} alt="" width={21} height={15} />
        <span class="sr-only">{dict.language}: </span>
        <span class="lang-name">{current.native}</span>
        <IconChevronDown size={16} class="chev" />
      </button>
      <ul id="lang-list" class="lang-list" hidden={!open} onKeyDown={onListKey}>
        {LANGS.map((l) => (
          <li key={l.code}>
            <a
              href={langPath(l.code)}
              hreflang={l.tag}
              lang={l.tag}
              aria-current={l.code === lang ? 'true' : undefined}
              onClick={(e) => choose(e, l.code)}
            >
              <img class="flag" src={flagSrc(l)} alt="" width={21} height={15} loading="lazy" />
              <span>{l.native}</span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
