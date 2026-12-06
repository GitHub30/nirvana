import { useMemo, useState } from 'preact/hooks';
import { fmt, fmtCount } from '../i18n';
import type { LangMeta } from '../i18n/langs';
import type { Dict } from '../i18n/types';
import { addMonths, fromKey, monthGrid, monthKey } from '../lib/date';
import { averageRate, bestStreak, currentStreak, dayStat, itemStats, type Model, splitTitle } from '../lib/model';
import { IconCalendar, IconChevronLeft, IconChevronRight, IconFlame, IconTrend } from './icons';

interface HistoryProps {
  dict: Dict;
  meta: LangMeta;
  model: Model;
  today: string;
  onPick: (date: string) => void;
}

function level(rate: number): number {
  if (rate <= 0) return 1;
  if (rate < 0.34) return 2;
  if (rate < 0.67) return 3;
  if (rate < 1) return 4;
  return 5;
}

export function HistoryView({ dict, meta, model, today, onPick }: HistoryProps) {
  const [month, setMonth] = useState(() => monthKey(today));
  const weeks = useMemo(() => monthGrid(month, meta.weekStart), [month, meta.weekStart]);
  const dayFmt = useMemo(() => new Intl.DateTimeFormat(meta.locale, { month: 'long', day: 'numeric', weekday: 'short' }), [meta.locale]);
  const monthFmt = useMemo(() => new Intl.DateTimeFormat(meta.locale, { year: 'numeric', month: 'long' }), [meta.locale]);
  const weekdayFmt = useMemo(() => new Intl.DateTimeFormat(meta.locale, { weekday: 'short' }), [meta.locale]);
  const pctFmt = useMemo(() => new Intl.NumberFormat(meta.locale, { style: 'percent', maximumFractionDigits: 0 }), [meta.locale]);
  // 2023-01-01 was a Sunday
  const weekdays = useMemo(
    () => Array.from({ length: 7 }, (_, i) => weekdayFmt.format(new Date(2023, 0, 1 + ((i + meta.weekStart) % 7), 12))),
    [weekdayFmt, meta.weekStart],
  );

  const stats = useMemo(() => {
    const a7 = averageRate(model, today, 7);
    const a30 = averageRate(model, today, 30);
    return {
      a7,
      a30,
      streak: currentStreak(model, today),
      best: bestStreak(model, today),
      items: itemStats(model, today, 30),
    };
  }, [model, today]);

  const canNext = month < monthKey(today);
  const fmtPct = (v: number | null) => (v === null ? dict.noData : pctFmt.format(v));

  return (
    <div class="history">
      <section class="card stats" aria-labelledby="stats-title">
        <h2 id="stats-title" class="card-title">
          <IconTrend size={18} />
          {dict.history}
        </h2>
        <dl class="stat-grid">
          <div class="stat">
            <dt>{dict.avg7}</dt>
            <dd>{fmtPct(stats.a7)}</dd>
          </div>
          <div class="stat">
            <dt>{dict.avg30}</dt>
            <dd>{fmtPct(stats.a30)}</dd>
          </div>
          <div class="stat">
            <dt>
              <IconFlame size={14} /> {dict.currentStreak}
            </dt>
            <dd>{fmtCount(meta.locale, dict.daysUnit, stats.streak)}</dd>
          </div>
          <div class="stat">
            <dt>{dict.bestStreak}</dt>
            <dd>{fmtCount(meta.locale, dict.daysUnit, stats.best)}</dd>
          </div>
        </dl>
      </section>

      <section class="card calendar" aria-labelledby="cal-title">
        <div class="cal-head">
          <button type="button" class="icon-btn" aria-label={dict.prevMonth} title={dict.prevMonth} onClick={() => setMonth((m) => addMonths(m, -1))}>
            <IconChevronLeft />
          </button>
          <h2 id="cal-title" class="card-title" aria-live="polite">
            <IconCalendar size={18} />
            {monthFmt.format(fromKey(`${month}-01`))}
          </h2>
          <button
            type="button"
            class="icon-btn"
            aria-label={dict.nextMonth}
            title={dict.nextMonth}
            disabled={!canNext}
            onClick={() => setMonth((m) => addMonths(m, 1))}
          >
            <IconChevronRight />
          </button>
        </div>
        <table class="cal-grid">
          <thead>
            <tr>
              {weekdays.map((w) => (
                <th scope="col" key={w}>
                  {w}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {weeks.map((week, wi) => (
              <tr key={wi}>
                {week.map((d, di) => {
                  if (!d) return <td key={di} />;
                  const future = d > today;
                  const s = future ? null : dayStat(model, d, today);
                  const label = s
                    ? fmt(dict.dayRate, { date: dayFmt.format(fromKey(d)), pct: Math.round(s.rate * 100), done: s.done, total: s.total })
                    : fmt(dict.noRecord, { date: dayFmt.format(fromKey(d)) });
                  const cls = ['cal-day', s ? `lv${level(s.rate)}` : 'lv0', d === today ? 'is-today' : ''].filter(Boolean).join(' ');
                  return (
                    <td key={d}>
                      <button
                        type="button"
                        class={cls}
                        aria-label={label}
                        title={label}
                        disabled={future}
                        aria-current={d === today ? 'date' : undefined}
                        onClick={() => onPick(d)}
                      >
                        {Number(d.slice(8))}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        <div class="legend" role="img" aria-label={`${dict.legend}: ${dict.legendLess} → ${dict.legendMore}`}>
          <span aria-hidden="true">{dict.legendLess}</span>
          {[1, 2, 3, 4, 5].map((l) => (
            <span key={l} class={`legend-swatch lv${l}`} aria-hidden="true" />
          ))}
          <span aria-hidden="true">{dict.legendMore}</span>
        </div>
      </section>

      <section class="card" aria-labelledby="items-title">
        <h2 id="items-title" class="card-title">
          {dict.itemStats}
        </h2>
        {stats.items.basis === 0 ? (
          <p class="empty">{dict.itemStatsEmpty}</p>
        ) : (
          <>
            <p class="hint">{fmtCount(meta.locale, dict.itemStatsBasis, stats.items.basis)}</p>
            <ul class="bars">
              {stats.items.stats.map(({ item, rate, done }) => {
                const { title, desc } = splitTitle(item.text);
                return (
                  <li key={item.id} class="bar-row">
                    <span class="bar-label">{title ?? desc}</span>
                    <span class="bar-track" aria-hidden="true">
                      <span class="bar-fill" style={{ width: `${Math.round(rate * 100)}%` }} />
                    </span>
                    <span class="bar-value">
                      {pctFmt.format(rate)}
                      <span class="sr-only"> ({done}/{stats.items.basis})</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}
