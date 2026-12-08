import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { fmt } from '../i18n';
import type { Dict } from '../i18n/types';
import { addDays, fromKey } from '../lib/date';
import { MAX_ITEMS, MAX_TEXT } from '../lib/kv';
import { type Item, splitTitle } from '../lib/model';
import {
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconFlame,
  IconGrip,
  IconPlus,
  IconTrash,
} from './icons';

// ------------------------------------------------------------------ date nav

/** The day shown, as the date nav writes it: relative ("Today"/"Yesterday", else '') and in full. */
export function dateText(dict: Dict, locale: string, date: string | null, today: string | null): { rel: string; full: string } {
  const rel = !date || date === today ? dict.today : today && date === addDays(today, -1) ? dict.yesterday : '';
  const full = date
    ? new Intl.DateTimeFormat(locale, {
        year: today && date.slice(0, 4) !== today.slice(0, 4) ? 'numeric' : undefined,
        month: 'long',
        day: 'numeric',
        weekday: 'short',
      }).format(fromKey(date))
    : '';
  return { rel, full };
}

interface DateNavProps {
  dict: Dict;
  locale: string;
  date: string | null;
  today: string | null;
  /** a day picked here (the caller announces it: the heading is not a live region) */
  onChange: (date: string) => void;
}

export function DateNav({ dict, locale, date, today, onChange }: DateNavProps) {
  const prevRef = useRef<HTMLButtonElement>(null);
  const isToday = !date || date === today;
  // Reaching today removes the back-to-today chip and disables "next day": keyboard focus continues on
  // "previous day" instead of falling back to <body>.
  const goToday = () => {
    if (!today) return;
    onChange(today);
    requestAnimationFrame(() => prevRef.current?.focus());
  };
  const { rel, full } = dateText(dict, locale, date, today);
  return (
    <div class="datenav">
      <button
        ref={prevRef}
        type="button"
        class="icon-btn"
        aria-label={dict.prevDay}
        title={dict.prevDay}
        onClick={() => date && onChange(addDays(date, -1))}
      >
        <IconChevronLeft />
      </button>
      <div class="date-label">
        <div class="date-top">
          {rel && <span class="date-rel">{rel}</span>}
          {!isToday && (
            <button type="button" class="chip chip-sm" onClick={goToday}>
              {dict.backToToday}
            </button>
          )}
        </div>
        {/* the prerendered page does not know the visitor's date: it names the day for readers without scripts */}
        <h2 class="date-full">{full || <span class="sr-only">{dict.today}</span>}</h2>
      </div>
      {isToday ? (
        <button type="button" class="icon-btn" aria-label={dict.nextDay} title={dict.nextDay} disabled>
          <IconChevronRight />
        </button>
      ) : (
        <button
          type="button"
          class="icon-btn"
          aria-label={dict.nextDay}
          title={dict.nextDay}
          onClick={() => {
            if (!date) return;
            const next = addDays(date, 1);
            if (next === today) goToday();
            else onChange(next);
          }}
        >
          <IconChevronRight />
        </button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ progress

const CIRC = 2 * Math.PI * 26;

interface ProgressProps {
  dict: Dict;
  done: number;
  total: number;
  streak: number;
}

export function ProgressCard({ dict, done, total, streak }: ProgressProps) {
  const rate = total ? done / total : 0;
  const pct = Math.round(rate * 100);
  const msgIndex = rate >= 1 && total > 0 ? 3 : rate >= 0.5 ? 2 : rate > 0 ? 1 : 0;
  return (
    <section class={rate >= 1 && total > 0 ? 'progress complete' : 'progress'} aria-labelledby="progress-title">
      <h2 id="progress-title" class="sr-only">
        {dict.progress}
      </h2>
      <div class="ring" aria-hidden="true">
        <svg viewBox="0 0 64 64" width="88" height="88">
          <circle class="ring-bg" cx="32" cy="32" r="26" />
          <circle
            class="ring-fg"
            cx="32"
            cy="32"
            r="26"
            stroke-dasharray={CIRC.toFixed(2)}
            stroke-dashoffset={(CIRC * (1 - rate)).toFixed(2)}
            transform="rotate(-90 32 32)"
          />
        </svg>
        <span class="ring-pct">
          <span>
            {pct}
            <small>%</small>
          </span>
        </span>
      </div>
      <div class="progress-body">
        <p class="progress-count">{fmt(dict.progressCount, { done, total })}</p>
        <p class="progress-msg">{dict.progressMessages[msgIndex]}</p>
        <p class="streak" title={dict.streakLabel}>
          <IconFlame size={16} />
          <span class="sr-only">{dict.streakLabel}: </span>
          {fmt(dict.streak, { n: streak })}
        </p>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ checklist

interface ChecklistProps {
  dict: Dict;
  items: Item[];
  checked: ReadonlySet<string>;
  editing: boolean;
  focusAdd: number;
  onToggle: (id: string, checked: boolean) => void;
  onEditMode: (on: boolean) => void;
  onAdd: (text: string) => boolean;
  onRename: (id: string, text: string) => void;
  onDelete: (id: string) => void;
  onMove: (from: number, to: number, viaKeyboard: boolean) => void;
}

export function Checklist(props: ChecklistProps) {
  const { dict, items, checked, editing, onEditMode } = props;
  return (
    <section class="checklist" aria-labelledby="checklist-title">
      <div class="section-head">
        <h2 id="checklist-title">{dict.checklist}</h2>
        {/* the label itself changes (Edit ↔ Done), so no aria-pressed: "Done, pressed" would contradict it */}
        <button type="button" class={editing ? 'chip chip-accent' : 'chip'} onClick={() => onEditMode(!editing)}>
          {editing ? dict.done : dict.edit}
        </button>
      </div>
      {items.length === 0 && !editing && <p class="empty">{dict.emptyList}</p>}
      {editing ? <EditList {...props} /> : <CheckList dict={dict} items={items} checked={checked} onToggle={props.onToggle} />}
      {editing ? (
        <AddForm dict={dict} onAdd={props.onAdd} disabled={items.length >= MAX_ITEMS} focusSignal={props.focusAdd} />
      ) : (
        <button type="button" class="add-trigger" onClick={() => onEditMode(true)}>
          <IconPlus size={18} />
          {dict.addItem}
        </button>
      )}
    </section>
  );
}

function ItemText({ text }: { text: string }) {
  const { title, desc } = splitTitle(text);
  return (
    <span class="item-text">
      {title && <strong class="item-title">{title}</strong>}
      {/* separate words for text extraction and accessible-name checks (flex items: the space is not drawn) */}
      {title && ' '}
      <span class={title ? 'item-desc' : 'item-plain'}>{desc}</span>
    </span>
  );
}

function CheckList({
  items,
  checked,
  onToggle,
}: {
  dict: Dict;
  items: Item[];
  checked: ReadonlySet<string>;
  onToggle: (id: string, checked: boolean) => void;
}) {
  return (
    <ul class="items">
      {items.map((item) => {
        const on = checked.has(item.id);
        return (
          <li key={item.id} class={on ? 'item checked' : 'item'} data-id={item.id}>
            <label class="check">
              <input
                type="checkbox"
                class="check-input"
                // the browser must not restore a tick from an earlier visit by position (history, tab restore):
                // main.tsx takes the boxes ticked before the app loaded as the visitor's own ticks
                autoComplete="off"
                checked={on}
                onChange={(e) => onToggle(item.id, (e.currentTarget as HTMLInputElement).checked)}
              />
              <span class="check-box" aria-hidden="true">
                <IconCheck size={16} />
              </span>
              <ItemText text={item.text} />
            </label>
          </li>
        );
      })}
    </ul>
  );
}

// ------------------------------------------------------------------ edit mode

function EditList({ dict, items, onRename, onDelete, onMove }: ChecklistProps) {
  const listRef = useRef<HTMLUListElement>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  /** control to focus after the coming render, when the focused one is moved, replaced or removed by it */
  const focusNext = useRef<string | null>(null);
  const drag = useDragReorder(listRef, (from, to) => onMove(from, to, false));

  // runs at commit (before paint) after every render, so focus never rests on <body>
  useLayoutEffect(() => {
    const sel = focusNext.current;
    if (!sel) return;
    focusNext.current = null;
    const active = document.activeElement;
    if (active && active !== document.body) return; // focus survived or the user moved it: leave it
    document.querySelector<HTMLElement>(sel)?.focus();
  });

  const remove = (index: number, id: string) => {
    const next = items[index + 1] ?? items[index - 1];
    focusNext.current = next ? `[data-id="${next.id}"] .item-edit` : '#add-input';
    onDelete(id);
  };

  /** One step up or down (arrow keys on the handle, or the move buttons): announced, and focus stays on the control used. */
  const step = (index: number, to: number, focusSel: string): boolean => {
    if (to < 0 || to >= items.length) return false;
    focusNext.current = focusSel;
    onMove(index, to, true);
    return true;
  };

  const onHandleKey = (e: KeyboardEvent, index: number, id: string) => {
    const to = e.key === 'ArrowUp' ? index - 1 : e.key === 'ArrowDown' ? index + 1 : -1;
    if (step(index, to, `[data-handle="${id}"]`)) e.preventDefault();
  };

  return (
    <>
      <p id="reorder-help" class="hint">
        {dict.reorderHelp}
      </p>
      <ul class="items editing" ref={listRef}>
        {items.map((item, index) => (
          <li key={item.id} class="item edit-row" data-id={item.id}>
            <button
              key="handle"
              type="button"
              class="handle"
              data-handle={item.id}
              aria-label={fmt(dict.reorder, { text: item.text })}
              aria-describedby="reorder-help"
              onPointerDown={(e) => drag.start(e, index)}
              onKeyDown={(e) => onHandleKey(e, index, item.id)}
            >
              <IconGrip />
            </button>
            {editingId === item.id ? (
              <EditField
                key="field"
                dict={dict}
                initial={item.text}
                onDone={(text, viaKeyboard) => {
                  if (viaKeyboard) focusNext.current = `[data-id="${item.id}"] .item-edit`; // Enter / Escape
                  setEditingId(null);
                  if (text !== null) onRename(item.id, text);
                }}
              />
            ) : (
              <button
                key="text"
                type="button"
                class="item-edit"
                aria-label={fmt(dict.editItem, { text: item.text })}
                onClick={() => setEditingId(item.id)}
              >
                <ItemText text={item.text} />
              </button>
            )}
            {/* a single-pointer alternative to dragging (WCAG 2.5.7); keyboards use the arrow keys on the handle */}
            <span key="move" class="move-btns">
              <button
                type="button"
                class="move-btn"
                data-move="up"
                tabIndex={-1}
                // keep an open rename field focused until the click lands (its blur re-lays out the row)
                onMouseDown={(e) => e.preventDefault()}
                aria-label={fmt(dict.moveUp, { text: item.text })}
                title={fmt(dict.moveUp, { text: item.text })}
                aria-disabled={index === 0 || undefined}
                onClick={() => step(index, index - 1, `[data-id="${item.id}"] [data-move="up"]`)}
              >
                <IconChevronUp size={18} />
              </button>
              <button
                type="button"
                class="move-btn"
                data-move="down"
                tabIndex={-1}
                onMouseDown={(e) => e.preventDefault()}
                aria-label={fmt(dict.moveDown, { text: item.text })}
                title={fmt(dict.moveDown, { text: item.text })}
                aria-disabled={index === items.length - 1 || undefined}
                onClick={() => step(index, index + 1, `[data-id="${item.id}"] [data-move="down"]`)}
              >
                <IconChevronDown size={18} />
              </button>
            </span>
            <button
              key="delete"
              type="button"
              class="icon-btn danger"
              aria-label={fmt(dict.deleteItem, { text: item.text })}
              title={fmt(dict.deleteItem, { text: item.text })}
              onClick={() => remove(index, item.id)}
            >
              <IconTrash size={18} />
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function EditField({ dict, initial, onDone }: { dict: Dict; initial: string; onDone: (text: string | null, viaKeyboard: boolean) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const finished = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const finish = (text: string | null, viaKeyboard: boolean) => {
    if (finished.current) return;
    finished.current = true;
    onDone(text, viaKeyboard);
  };
  return (
    <div class="edit-field">
      <textarea
        ref={ref}
        class="input"
        rows={2}
        maxLength={MAX_TEXT}
        aria-label={dict.itemText}
        aria-describedby="edit-hint"
        defaultValue={initial}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            finish(e.currentTarget.value, true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            finish(null, true);
          }
        }}
        onBlur={(e) => finish(e.currentTarget.value, false)}
      />
      <span id="edit-hint" class="sr-only">
        {dict.editHint}
      </span>
    </div>
  );
}

function AddForm({
  dict,
  onAdd,
  disabled,
  focusSignal,
}: {
  dict: Dict;
  onAdd: (text: string) => boolean;
  disabled: boolean;
  focusSignal: number;
}) {
  const [text, setText] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusSignal) ref.current?.focus();
  }, [focusSignal]);
  return (
    <form
      class="add-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (onAdd(text)) setText('');
        ref.current?.focus();
      }}
    >
      <label class="sr-only" for="add-input">
        {dict.addItem}
      </label>
      <input
        ref={ref}
        id="add-input"
        class="input"
        type="text"
        enterKeyHint="done"
        autoComplete="off"
        maxLength={MAX_TEXT}
        placeholder={disabled ? fmt(dict.maxItems, { n: MAX_ITEMS }) : dict.addPlaceholder}
        value={text}
        disabled={disabled}
        onInput={(e) => setText(e.currentTarget.value)}
      />
      <button type="submit" class="btn btn-accent" disabled={disabled || !text.trim()}>
        <IconPlus size={18} />
        {dict.add}
      </button>
    </form>
  );
}

// ------------------------------------------------------------------ drag & drop

/** Pointer-based vertical drag reorder (mouse, touch and pen). */
function useDragReorder(listRef: { current: HTMLUListElement | null }, commit: (from: number, to: number) => void) {
  const state = useRef<{
    from: number;
    to: number;
    startY: number;
    startScroll: number;
    rows: HTMLElement[];
    tops: number[];
    heights: number[];
    step: number;
    pointerId: number;
    lastY: number;
    raf: number;
  } | null>(null);

  return useMemo(
    () => ({
      start(e: PointerEvent, index: number) {
        if (e.button !== 0 || !listRef.current) return;
        const handle = e.currentTarget as HTMLElement;
        const rows = [...listRef.current.children] as HTMLElement[];
        if (rows.length < 2) return;
        e.preventDefault();
        handle.focus({ preventScroll: true }); // the drag measures from where the row is now
        handle.setPointerCapture(e.pointerId);
        const rects = rows.map((r) => r.getBoundingClientRect());
        const gap = rects.length > 1 ? rects[1]!.top - rects[0]!.bottom : 0;
        const s = {
          from: index,
          to: index,
          startY: e.clientY,
          startScroll: window.scrollY,
          rows,
          tops: rects.map((r) => r.top + window.scrollY),
          heights: rects.map((r) => r.height),
          step: rects[index]!.height + gap,
          pointerId: e.pointerId,
          lastY: e.clientY,
          raf: 0,
        };
        state.current = s;
        rows[index]!.classList.add('dragging');
        listRef.current.classList.add('is-dragging');

        const layout = () => {
          const st = state.current;
          if (!st) return;
          const dy = st.lastY - st.startY + (window.scrollY - st.startScroll);
          const dragged = st.rows[st.from]!;
          dragged.style.transform = `translateY(${dy}px)`;
          const center = st.tops[st.from]! + st.heights[st.from]! / 2 + dy;
          let to = st.from;
          for (let i = 0; i < st.rows.length; i++) {
            if (i === st.from) continue;
            const mid = st.tops[i]! + st.heights[i]! / 2;
            if (i < st.from && center < mid) to = Math.min(to, i);
            if (i > st.from && center > mid) to = Math.max(to, i);
          }
          st.to = to;
          st.rows.forEach((row, i) => {
            if (i === st.from) return;
            let shift = 0;
            if (st.from < to && i > st.from && i <= to) shift = -st.step;
            if (to < st.from && i >= to && i < st.from) shift = st.step;
            row.style.transform = shift ? `translateY(${shift}px)` : '';
          });
        };

        const autoScroll = () => {
          const st = state.current;
          if (!st) return;
          const edge = 72;
          const y = st.lastY;
          const v = y < edge ? -Math.ceil((edge - y) / 6) : y > window.innerHeight - edge ? Math.ceil((y - (window.innerHeight - edge)) / 6) : 0;
          if (v) {
            window.scrollBy(0, v);
            layout();
          }
          st.raf = requestAnimationFrame(autoScroll);
        };
        s.raf = requestAnimationFrame(autoScroll);

        const move = (ev: PointerEvent) => {
          if (!state.current || ev.pointerId !== s.pointerId) return;
          state.current.lastY = ev.clientY;
          layout();
        };
        const end = (ev: PointerEvent) => {
          if (ev.pointerId !== s.pointerId) return;
          const st = state.current;
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', end);
          handle.removeEventListener('pointercancel', end);
          if (!st) return;
          cancelAnimationFrame(st.raf);
          state.current = null;
          listRef.current?.classList.remove('is-dragging');
          st.rows.forEach((r) => {
            r.classList.remove('dragging');
            r.style.transform = '';
          });
          if (ev.type === 'pointerup' && st.to !== st.from) commit(st.from, st.to);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
      },
    }),
    [listRef, commit],
  );
}
