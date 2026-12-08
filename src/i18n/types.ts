/**
 * A message with a count {n}: one string where the language does not change words for the number,
 * else one per plural category it uses (Intl.PluralRules; `other` is required).
 */
export type Plural = string | ({ other: string } & Partial<Record<Intl.LDMLPluralRule, string>>);

export interface Dict {
  appName: string;
  tagline: string;
  skipToContent: string;

  // header
  language: string;
  theme: string;
  themeSystem: string;
  themeLight: string;
  themeDark: string;
  /** {name} = current theme name */
  themeToggle: string;
  account: string;
  signIn: string;
  openSettings: string;

  // tabs
  views: string;
  tabCheck: string;
  tabHistory: string;

  // date navigation
  prevDay: string;
  nextDay: string;
  today: string;
  yesterday: string;
  backToToday: string;
  pickDate: string;

  // progress
  progress: string;
  /** {done} {total} */
  progressCount: string;
  /** messages from low to complete */
  progressMessages: [string, string, string, string];
  /** {n} */
  streak: string;
  streakLabel: string;

  // checklist
  checklist: string;
  edit: string;
  done: string;
  addItem: string;
  addPlaceholder: string;
  add: string;
  itemText: string;
  emptyList: string;
  /** {text} */
  reorder: string;
  reorderHelp: string;
  /** {text} */
  moveUp: string;
  /** {text} */
  moveDown: string;
  /** {text} {pos} */
  moved: string;
  /** {text} */
  editItem: string;
  /** {text} */
  deleteItem: string;
  /** {text} */
  deleted: string;
  undo: string;
  save: string;
  cancel: string;
  editHint: string;
  /** {n} */
  maxItems: string;
  allDone: string;

  // history
  history: string;
  prevMonth: string;
  nextMonth: string;
  /** {date} {pct} {done} {total} */
  dayRate: string;
  /** {date} */
  noRecord: string;
  legend: string;
  legendLess: string;
  legendMore: string;
  avg7: string;
  avg30: string;
  currentStreak: string;
  bestStreak: string;
  /** {n} */
  daysUnit: Plural;
  itemStats: string;
  /** {n} */
  itemStatsBasis: Plural;
  itemStatsEmpty: string;
  noData: string;

  // settings sheet
  settings: string;
  close: string;
  accountSection: string;
  signInPitch: string;
  signInLoading: string;
  signInUnavailable: string;
  signInFailed: string;
  /** sign-in refused: the account was deleted today and the day's budget is used up ({time}: when it resets) */
  signInLimited: string;
  /** {name} */
  signedIn: string;
  signOut: string;
  signedOut: string;
  syncNow: string;
  /** {time} */
  syncedAt: string;
  syncing: string;
  syncOffline: string;
  syncError: string;
  /** {time}: when sending starts again */
  syncLimited: string;
  syncFull: string;
  saveFailed: string;
  syncNever: string;
  sessionExpired: string;
  switchAccountConfirm: string;
  deleteCloud: string;
  deleteCloudConfirm: string;
  deleteCloudDone: string;
  deleteCloudFailed: string;
  /** signed out because the cloud data was deleted on another device */
  cloudDeletedElsewhere: string;
  appearance: string;
  fullscreen: string;
  exitFullscreen: string;
  install: string;
  data: string;
  exportData: string;
  importData: string;
  /** {n} */
  importDone: Plural;
  importFailed: string;
  resetItems: string;
  resetConfirm: string;
  resetDone: string;
  privacyNote: string;
  version: string;
  updateReady: string;
  reload: string;
  offlineReady: string;

  // language suggestion (shown in the suggested language)
  suggestLang: string;
  switchLang: string;
  dismiss: string;

  // footer
  privacy: string;
  sourceCode: string;

  /** default checklist items d01..d22 */
  defaults: Record<string, string>;
}
