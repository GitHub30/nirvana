import { Fragment } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Checklist, DateNav, dateText, ProgressCard } from './components/CheckView';
import { Header } from './components/Header';
import { HistoryView } from './components/HistoryView';
import { IconList, IconTrend } from './components/icons';
import { type GsiState, SettingsSheet } from './components/SettingsSheet';
import { Toasts } from './components/Toasts';
import { DICTS, fmt, fmtCount } from './i18n';
import { type Lang, langMeta, LANGS, langPath } from './i18n/langs';
import {
  ApiError,
  deleteCloudData,
  exchangeCredential,
  gsiLoaded,
  initGsi,
  loadGsi,
  loadSession,
  retryRevocations,
  revokeSession,
  type Session,
  saveSession,
  setSignedOut,
  wasSignedOut,
} from './lib/auth';
import { PREF_LANG, PREF_LANG_HINT, PREF_SESSION } from './lib/config';
import { msUntilMidnight, todayKey } from './lib/date';
import { useAnnouncer, useSubscription, useToasts } from './lib/hooks';
import { type Change, MAX_ITEMS } from './lib/kv';
import {
  addItem,
  buildModel,
  currentStreak,
  dayStat,
  type DeletedItem,
  deleteItem,
  editItem,
  type Item,
  moveItem,
  resetItems,
  toggleCheck,
  undoDelete,
} from './lib/model';
import { readPref, writePref } from './lib/storage';
import { STORAGE_KEY, type Store } from './lib/store';
import { SyncEngine } from './lib/sync';
import { applyTheme, effectiveTheme, getThemePref, nextTheme, setThemePref, type ThemePref } from './lib/theme';
import { registerAgentTools } from './lib/webmcp';

type View = 'check' | 'history';

/** One Tap is offered after the visitor has paused for this long (ms) */
const ONE_TAP_PAUSE_MS = 3000;

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: string }>;
}

/** A box ticked on the prerendered page before the app took over, and the text it was ticked under. */
export interface EarlyTick {
  id: string;
  text: string;
}

export interface AppProps {
  lang: Lang;
  store: Store;
  /** server-side prerender: no browser APIs, no dates */
  ssr?: boolean;
  /** boxes ticked on the prerendered page before the app took over (main.tsx) */
  earlyTicks?: EarlyTick[];
}

function initialView(ssr: boolean): View {
  if (ssr) return 'check';
  return new URLSearchParams(location.search).get('view') === 'history' ? 'history' : 'check';
}

export function App({ lang, store, ssr = false, earlyTicks = [] }: AppProps) {
  const dict = DICTS[lang];
  const meta = langMeta(lang);

  // ---------------------------------------------------------------- data
  const subscribeStore = useCallback((fn: () => void) => store.subscribe(fn), [store]);
  useSubscription(subscribeStore);
  const version = store.version;
  const model = useMemo(() => buildModel(store, dict), [store, version, dict]);

  const [today, setToday] = useState<string | null>(() => (ssr ? null : todayKey()));
  const [date, setDate] = useState<string | null>(today);
  const [view, setView] = useState<View>(() => initialView(ssr));
  const [editing, setEditing] = useState(false);
  const [focusAdd, setFocusAdd] = useState(0);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [theme, setTheme] = useState<ThemePref>(() => (ssr ? 'system' : getThemePref()));
  const [session, setSession] = useState<Session | null>(() => (ssr ? null : loadSession()));
  const [gsi, setGsi] = useState<GsiState>('idle');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [installEvent, setInstallEvent] = useState<BeforeInstallPromptEvent | null>(null);
  const { toasts, show, dismiss, hold } = useToasts();
  const { message: announcement, announce } = useAnnouncer();

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const sheetOpenRef = useRef(sheetOpen);
  sheetOpenRef.current = sheetOpen;

  // ---------------------------------------------------------------- sync
  const signOutLocal = useCallback(
    (reason: 'user' | 'expired' | 'deleted') => {
      saveSession(null);
      setSession(null);
      sessionRef.current = null;
      if (reason !== 'expired') setSignedOut(true);
      if (gsiLoaded()) window.google?.accounts?.id?.disableAutoSelect();
    },
    [],
  );

  const sync = useMemo(
    () =>
      ssr
        ? null
        : new SyncEngine(store, {
            getSession: () => sessionRef.current,
            onSession: (s) => {
              saveSession(s);
              sessionRef.current = s;
              setSession(s);
            },
            onUnauthorized: (code) => {
              if (code === 'account_deleted') {
                // deleted on another device: not signed in again by itself (that would upload everything again)
                sync?.stop(true);
                signOutLocal('deleted');
                show(dict.cloudDeletedElsewhere, { duration: 12_000 });
                return;
              }
              sync?.stop(false);
              signOutLocal('expired');
              show(dict.sessionExpired);
            },
          }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, ssr],
  );
  const subscribeSync = useCallback((fn: () => void) => sync?.subscribe(fn) ?? (() => {}), [sync]);
  useSubscription(subscribeSync);
  const syncState = sync?.state ?? { status: 'off' as const, lastSync: null };

  // start syncing for an existing session
  useEffect(() => {
    if (sync && sessionRef.current) sync.start(sessionRef.current);
  }, [sync]);

  // push local changes shortly after they happen (changes pulled from the server need no push)
  useEffect(
    () =>
      store.subscribe(() => {
        if (sync?.hasPending()) sync.schedule(1500);
      }),
    [store, sync],
  );

  // this device could not save (storage full): say so, at most once a minute
  useEffect(() => {
    let last = 0;
    store.onError = () => {
      if (Date.now() - last < 60_000) return false; // not shown: the store reports the next failure again
      last = Date.now();
      show(dict.saveFailed, { duration: 8000 });
      return true;
    };
    return () => {
      store.onError = () => {};
    };
  }, [store, show, dict]);

  // ---------------------------------------------------------------- lifecycle
  useEffect(() => {
    if (ssr) return;
    let midnight: ReturnType<typeof setTimeout>;
    const refreshToday = () => {
      const t = todayKey();
      setToday((prev) => {
        if (prev !== t) setDate((d) => (d === prev ? t : d));
        return t;
      });
      clearTimeout(midnight);
      midnight = setTimeout(refreshToday, msUntilMidnight());
    };
    midnight = setTimeout(refreshToday, msUntilMidnight());

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        store.flush();
        if (sessionRef.current && sync?.hasPending()) void sync.syncNow({ keepalive: true });
      } else {
        refreshToday();
        sync?.schedule(300);
        void retryRevocations();
      }
    };
    const onPageHide = () => store.flush();
    const onOnline = () => {
      sync?.schedule(100);
      void retryRevocations();
    };
    void retryRevocations(); // sign-outs that did not reach the server last time
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) store.mergeFromStorage();
      if (e.key === PREF_SESSION) {
        const s = loadSession();
        sessionRef.current = s;
        setSession(s);
        if (s) sync?.start(s);
        else sync?.stop(false);
      }
    };
    const onFs = () => setIsFullscreen(!!document.fullscreenElement);
    const onInstall = (e: Event) => {
      e.preventDefault();
      setInstallEvent(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => setInstallEvent(null);
    const poll = setInterval(() => {
      if (document.visibilityState === 'visible') sync?.schedule(0);
    }, 5 * 60_000);

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('online', onOnline);
    window.addEventListener('storage', onStorage);
    document.addEventListener('fullscreenchange', onFs);
    window.addEventListener('beforeinstallprompt', onInstall);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      clearTimeout(midnight);
      clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('fullscreenchange', onFs);
      window.removeEventListener('beforeinstallprompt', onInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, [store, sync, ssr]);

  // a new service worker took over: offer a reload
  useEffect(() => {
    if (ssr) return;
    const onUpdate = () => show(dict.updateReady, { duration: 0, action: { label: dict.reload, run: () => location.reload() } });
    window.addEventListener('nirvana:update', onUpdate);
    return () => window.removeEventListener('nirvana:update', onUpdate);
  }, [ssr, dict, show]);

  // keep ?view= in the URL so reloads and shortcuts land on the same view
  useEffect(() => {
    if (ssr) return;
    const url = new URL(location.href);
    if (view === 'history') url.searchParams.set('view', 'history');
    else url.searchParams.delete('view');
    if (url.href !== location.href) history.replaceState(history.state, '', url);
  }, [view, ssr]);

  // ---------------------------------------------------------------- Google sign-in
  const onCredential = useCallback(
    async (credential: string) => {
      try {
        const s = await exchangeCredential(credential);
        const previous = sync?.lastSub ?? null;
        // (merging: sync.start sends everything this device has to the other account)
        if (previous && previous !== s.sub && !confirm(dict.switchAccountConfirm)) {
          void revokeSession(s.token, s.exp); // the session just created is not used
          if (gsiLoaded()) window.google?.accounts?.id?.disableAutoSelect();
          return;
        }
        saveSession(s);
        sessionRef.current = s;
        setSession(s);
        setSignedOut(false);
        sync?.start(s);
        show(fmt(dict.signedIn, { name: s.user.name }));
      } catch (e) {
        // the account was deleted today and the day's budget is used up: it can be created again tomorrow (UTC)
        if (e instanceof ApiError && e.code === 'quota_exceeded' && e.resetAt) {
          const time = new Intl.DateTimeFormat(meta.locale, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(e.resetAt));
          show(fmt(dict.signInLimited, { time }), { duration: 8000 });
        } else show(dict.signInFailed);
      }
    },
    [dict, meta.locale, show, sync],
  );
  const credentialRef = useRef(onCredential);
  credentialRef.current = onCredential;

  /** Loads Google's script; `prompt`: then offers One Tap. Says whether it was offered ('sheet': not over the open sheet). */
  const ensureGsi = useCallback(
    async (prompt: boolean): Promise<'shown' | 'sheet' | 'skipped'> => {
      if (sessionRef.current) return 'skipped';
      setGsi((g) => (g === 'ready' ? g : 'loading'));
      try {
        const id = await loadGsi(meta.gsi);
        initGsi(id, (c) => void credentialRef.current(c), !wasSignedOut());
        setGsi('ready');
        if (!prompt || sessionRef.current) return 'skipped';
        // not over the settings sheet, which shows Google's own button
        if (sheetOpenRef.current) return 'sheet';
        id.prompt();
        return 'shown';
      } catch {
        setGsi('error');
        return 'skipped';
      }
    },
    [meta.gsi],
  );

  // One Tap, once a visit: Google's script is loaded only once the visitor has used the page (keeps the
  // first paint fast and quiet), and the prompt waits for a pause in their input instead of popping up
  // mid-tap. Never while the settings sheet is open: it waits for the next pause after it is closed.
  const oneTap = useRef<'idle' | 'pending' | 'done'>('idle');
  useEffect(() => {
    if (ssr || session || sheetOpen || wasSignedOut() || oneTap.current !== 'idle') return;
    const events = ['pointerdown', 'keydown', 'touchstart'] as const;
    let pause: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(pause);
      events.forEach((ev) => window.removeEventListener(ev, onInput, true));
    };
    const onInput = () => {
      clearTimeout(pause);
      pause = setTimeout(() => {
        stop();
        oneTap.current = 'pending';
        // the sheet opened while the script loaded: offered again once it is closed (this effect runs again then)
        void ensureGsi(true).then((r) => (oneTap.current = r === 'sheet' ? 'idle' : 'done'));
      }, ONE_TAP_PAUSE_MS);
    };
    events.forEach((ev) => window.addEventListener(ev, onInput, { capture: true, passive: true }));
    return stop;
  }, [ssr, session, sheetOpen, ensureGsi]);

  useEffect(() => {
    if (sheetOpen && !session) void ensureGsi(false);
  }, [sheetOpen, session, ensureGsi]);

  const renderGoogleButton = useCallback(
    (el: HTMLElement) => {
      const id = window.google?.accounts?.id;
      if (!id) return;
      el.replaceChildren();
      id.renderButton(el, {
        type: 'standard',
        theme: effectiveTheme(theme) === 'dark' ? 'filled_black' : 'outline',
        size: 'large',
        text: 'signin_with',
        shape: 'pill',
        logo_alignment: 'left',
        locale: meta.gsi,
        width: 260,
      });
    },
    [theme, meta.gsi],
  );

  // ---------------------------------------------------------------- language suggestion
  useEffect(() => {
    if (ssr || readPref(PREF_LANG) || readPref(PREF_LANG_HINT)) return;
    const browser = (navigator.languages?.[0] ?? navigator.language ?? '').toLowerCase();
    const match = LANGS.find((l) => browser === l.tag.toLowerCase() || browser.split('-')[0] === l.code);
    if (!match || match.code === lang) return;
    const target = DICTS[match.code];
    const t = setTimeout(() => {
      // written in the suggested language, and marked as such (WCAG 3.1.2)
      show(target.suggestLang, {
        duration: 12_000,
        lang: match.tag,
        dismissLabel: target.dismiss,
        action: {
          label: target.switchLang,
          run: () => {
            writePref(PREF_LANG, match.code);
            location.href = langPath(match.code) + location.search;
          },
        },
      });
      writePref(PREF_LANG_HINT, '1');
    }, 1500);
    return () => clearTimeout(t);
  }, [ssr, lang, show]);

  // ---------------------------------------------------------------- derived values
  const viewDate = date ?? today;
  const checked = useMemo(() => (viewDate && model.checked.get(viewDate)) || new Set<string>(), [model, viewDate]);
  // same numbers as the history view: a past day is measured against the total it recorded
  const stat = viewDate && today ? dayStat(model, viewDate, today) : null;
  const total = stat?.total ?? model.items.length;
  const done = stat?.done ?? 0;
  const streak = today ? currentStreak(model, today) : 0;

  // ---------------------------------------------------------------- actions
  const onToggle = (id: string, on: boolean) => {
    if (!viewDate || !today) return;
    toggleCheck(store, model, viewDate, id, on, today);
    const after = dayStat(buildModel(store, dict), viewDate, today);
    if (on && after && after.total > 0 && after.done >= after.total && done < total) show(dict.allDone);
  };

  // A box ticked on the prerendered page before the app took over was ticked only in the DOM (hydration
  // does not reconcile `checked`, and a render from scratch replaces it): it would look saved, and lose
  // its tick. Record such ticks once, now that the store is subscribed to (that effect is declared above),
  // for items still shown under the text the visitor ticked (the prerendered page has the default texts).
  useEffect(() => {
    if (ssr || !viewDate || !today) return;
    for (const { id, text } of earlyTicks) {
      const shown = document.querySelector(`#panel-check li[data-id="${CSS.escape(id)}"] .item-text`)?.textContent;
      if (shown === text && !checked.has(id) && model.items.some((i) => i.id === id)) toggleCheck(store, model, viewDate, id, true, today);
    }
  }, []);

  const onAdd = (text: string) => {
    if (!today) return false;
    const id = addItem(store, model, text, today);
    return id !== null;
  };

  const offerUndo = useCallback(
    (item: Item, undo: DeletedItem) => {
      show(fmt(dict.deleted, { text: item.text.slice(0, 40) }), {
        action: {
          label: dict.undo,
          run: () => {
            const fromToast = !!document.activeElement?.closest('.toasts');
            if (undoDelete(store, buildModel(store, dict), undo, todayKey()) === 'full') {
              show(fmt(dict.maxItems, { n: MAX_ITEMS }));
              return false; // the offer stays: it can be used once there is room
            }
            // the toast and its focused button go away: continue on the restored item (or <main> in the history
            // view); over the settings sheet the page is inert, and the toasts put focus back themselves
            if (fromToast && !sheetOpenRef.current)
              requestAnimationFrame(() =>
                (
                  document.querySelector<HTMLElement>(`#panel-check:not([hidden]) [data-id="${undo.id}"] :is(.item-edit, .check-input)`) ??
                  document.getElementById('main')
                )?.focus(),
              );
          },
        },
      });
    },
    [store, dict, show],
  );

  const onDelete = (id: string) => {
    if (!today) return;
    const item = model.items.find((i) => i.id === id);
    const undo = deleteItem(store, model, id, today);
    if (undo && item) offerUndo(item, undo);
  };

  // WebMCP: the same actions as structured tools for AI agents in the browser (no-op where unsupported)
  const todayRef = useRef(today);
  todayRef.current = today;
  useEffect(() => {
    if (ssr) return;
    return registerAgentTools({ store, dict, today: () => todayRef.current, onDelete: offerUndo });
  }, [ssr, store, dict, offerUndo]);

  const onMove = (from: number, to: number, viaKeyboard: boolean) => {
    const item = model.items[from];
    if (!moveItem(store, model, from, to) || !item) return;
    if (viaKeyboard) announce(fmt(dict.moved, { text: item.text.slice(0, 40), pos: to + 1 }));
  };

  const cycleTheme = () => {
    const t = nextTheme(theme);
    setThemePref(t);
    setTheme(t);
  };

  const chooseTheme = (t: ThemePref) => {
    setThemePref(t);
    setTheme(t);
  };

  useEffect(() => {
    if (!ssr) applyTheme(theme);
  }, [theme, ssr]);

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    } catch {
      /* not allowed */
    }
  };

  const install = async () => {
    if (!installEvent) return;
    await installEvent.prompt().catch(() => {});
    setInstallEvent(null);
  };

  const exportData = () => {
    const data = { app: 'nirvana', version: 1, exportedAt: new Date().toISOString(), entries: store.exportAll() };
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `nirvana-${todayKey()}.json`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  };

  const importData = async (file: File) => {
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error('too large');
      const data = JSON.parse(await file.text()) as { app?: unknown; entries?: unknown };
      if (data?.app !== 'nirvana' || !Array.isArray(data.entries)) throw new Error('format');
      const n = store.applyRemote(data.entries as Change[], { markDirty: true });
      show(fmtCount(meta.locale, dict.importDone, n));
    } catch {
      show(dict.importFailed);
    }
  };

  const reset = () => {
    if (!today || !confirm(dict.resetConfirm)) return;
    resetItems(store, model, today);
    show(dict.resetDone);
  };

  const signOut = () => {
    const s = sessionRef.current;
    sync?.stop(false);
    if (s) void revokeSession(s.token, s.exp);
    signOutLocal('user');
    show(dict.signedOut);
  };

  const deleteCloud = async () => {
    const s = sessionRef.current;
    if (!s || !confirm(dict.deleteCloudConfirm)) return;
    try {
      await deleteCloudData(s.token);
      // the account no longer has this device's records: the next sign-in to it sends them all (sync.stop),
      // and signing in with another account asks before merging them into it
      sync?.stop(true);
      signOutLocal('deleted');
      show(dict.deleteCloudDone);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && e.code === 'account_deleted') {
        // already deleted (on another device): done all the same
        sync?.stop(true);
        signOutLocal('deleted');
        show(dict.deleteCloudDone);
      } else if (e instanceof ApiError && e.status === 401) {
        sync?.stop(false);
        signOutLocal('expired');
        show(dict.sessionExpired);
      } else show(dict.deleteCloudFailed);
    }
  };

  /** a day chosen with the date nav: the heading is not a live region, so the new day is announced */
  const navigateDate = (d: string) => {
    setDate(d);
    const t = dateText(dict, meta.locale, d, today);
    announce([t.rel, t.full].filter(Boolean).join(', '));
  };

  const pickDate = (d: string) => {
    setDate(d);
    setView('check');
    requestAnimationFrame(() => document.getElementById('tab-check')?.focus());
  };

  const onTabKey = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const next: View = view === 'check' ? 'history' : 'check';
    const target = e.key === 'Home' ? 'check' : e.key === 'End' ? 'history' : next;
    setView(target);
    document.getElementById(`tab-${target}`)?.focus();
  };

  // ---------------------------------------------------------------- render
  const toastStack = <Toasts dict={dict} toasts={toasts} onDismiss={dismiss} onHold={hold} />;
  return (
    <>
      <Header
        lang={lang}
        dict={dict}
        theme={theme}
        user={session?.user ?? null}
        onCycleTheme={cycleTheme}
        onOpenSettings={() => setSheetOpen(true)}
      />
      <main id="main" class="main" tabIndex={-1}>
        <div class="tabs" role="tablist" aria-label={dict.views}>
          {(['check', 'history'] as const).map((v, i) => (
            // a space between the tabs keeps their names apart in extracted text (grid items: not drawn)
            <Fragment key={v}>
              {i > 0 && ' '}
              <button
                type="button"
                role="tab"
                id={`tab-${v}`}
                class="tab"
                aria-selected={view === v}
                aria-controls={`panel-${v}`}
                tabIndex={view === v ? 0 : -1}
                onClick={() => setView(v)}
                onKeyDown={onTabKey}
              >
                {v === 'check' ? <IconList size={18} /> : <IconTrend size={18} />}
                {v === 'check' ? dict.tabCheck : dict.tabHistory}
              </button>
            </Fragment>
          ))}
        </div>

        <div id="panel-check" role="tabpanel" aria-labelledby="tab-check" class="panel" hidden={view !== 'check'}>
          <DateNav dict={dict} locale={meta.locale} date={viewDate} today={today} onChange={navigateDate} />
          <ProgressCard dict={dict} done={done} total={total} streak={streak} />
          <Checklist
            dict={dict}
            items={model.items}
            checked={checked}
            editing={editing}
            focusAdd={focusAdd}
            onToggle={onToggle}
            onEditMode={(on) => {
              setEditing(on);
              if (on) setFocusAdd((n) => n + 1);
            }}
            onAdd={onAdd}
            onRename={(id, text) => editItem(store, model, id, text)}
            onDelete={onDelete}
            onMove={onMove}
          />
        </div>

        <div id="panel-history" role="tabpanel" aria-labelledby="tab-history" class="panel" hidden={view !== 'history'}>
          {view === 'history' && today && <HistoryView dict={dict} meta={meta} model={model} today={today} onPick={pickDate} />}
        </div>
      </main>

      {!ssr && (
        <SettingsSheet
          open={sheetOpen}
          dict={dict}
          locale={meta.locale}
          session={session}
          sync={syncState}
          gsi={gsi}
          theme={theme}
          canFullscreen={!!document.fullscreenEnabled}
          isFullscreen={isFullscreen}
          canInstall={!!installEvent}
          onClose={() => setSheetOpen(false)}
          onRenderGoogleButton={renderGoogleButton}
          onSignOut={signOut}
          onSyncNow={() => void sync?.syncNow({ force: true })}
          onDeleteCloud={() => void deleteCloud()}
          onTheme={chooseTheme}
          onFullscreen={() => void toggleFullscreen()}
          onInstall={() => void install()}
          onExport={exportData}
          onImport={(f) => void importData(f)}
          onReset={reset}
        >
          {sheetOpen && toastStack}
        </SettingsSheet>
      )}
      {/* while the modal sheet is open the rest of the page is inert and under it: the toasts go into the sheet */}
      {!sheetOpen && toastStack}
      <p class="sr-only" aria-live="polite">
        {announcement}
      </p>
    </>
  );
}
