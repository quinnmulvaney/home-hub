// The Checklist half of the Wedding tab: every task by topic or by date, what to do next, and recommendations.
//
// weddingTasks: { title, note, section, kind, status, before, dueDate, amount, who, phone, link, order, doneAt }
//   kind    'plan' = one of your own tasks, 'idea' = a recommendation you can keep or skip
//   status  'todo' | 'doing' | 'done'
//   before  days before the wedding (negative = after). The due date follows the wedding date if it moves.
//   dueDate a fixed date; wins over `before`
//   amount  still to pay for this task; it stops counting once the task is done
//
// This file is public, so it holds no real plans. People's own lists are imported and live in their household data.
import * as store from '../store.js';
import { esc, money, parseAmount, todayISO, toISODate, openModal, closeModal, toast, toastUndo, confirmDialog, pref, setPref } from '../util.js';
import { round2, sumBy } from '../stats.js';
import { ring } from '../charts.js';

store.registerCollections(['weddingTasks']);

const SECTIONS = [
  ['Legal & big picture', '📜'], ['Venue & rentals', '🏛️'], ['Food', '🍽️'], ['Bar & drinks', '🍹'], ['Cake & cookies', '🎂'],
  ['Outfits', '👗'], ['Flowers & decor', '💐'], ['Music', '🎶'], ['Photo & video', '📸'], ['Guests & website', '💌'],
  ['Day-of timeline', '🕒'], ['Bridal shower', '🥂'], ['Bachelor & bachelorette', '🎉'], ['After the wedding', '💛'], ['Other', '✨'],
];
const ICON = new Map(SECTIONS);
const STATUS = { todo: 'To do', doing: 'In progress', done: 'Done' };
const FILTERS = [
  ['open', 'Still open', (t) => t.status !== 'done'],
  ['doing', 'In progress', (t) => t.status === 'doing'],
  ['ideas', '💡 Ideas', (t) => t.kind === 'idea' && t.status !== 'done'],
  ['pay', '$ To pay', (t) => t.status !== 'done' && Number(t.amount) > 0],
  ['done', 'Done', (t) => t.status === 'done'],
  ['all', 'All', () => true],
];

const shiftDay = (iso, n) => { const d = new Date(`${iso}T12:00`); d.setDate(d.getDate() + n); return toISODate(d); };
const daysUntil = (iso) => Math.round((new Date(`${iso}T12:00`) - new Date(`${todayISO()}T12:00`)) / 864e5);
const fmtDay = (iso) => new Date(`${iso}T12:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: iso.slice(0, 4) === todayISO().slice(0, 4) ? undefined : 'numeric' });
const hasBefore = (t) => t.before !== null && t.before !== undefined && t.before !== '' && Number.isFinite(Number(t.before));

export const taskDue = (t, weddingDate) => t.dueDate || (weddingDate && hasBefore(t) ? shiftDay(weddingDate, -Number(t.before)) : '');

function beforeLabel(n) {
  const v = Math.abs(n), side = n < 0 ? 'after' : 'before';
  if (v === 0) return 'on the day';
  if (v < 7) return `${v} day${v === 1 ? '' : 's'} ${side}`;
  if (v < 56) { const w = Math.round(v / 7); return `${w} week${w === 1 ? '' : 's'} ${side}`; }
  const m = Math.round(v / 30.4);
  return `${m} month${m === 1 ? '' : 's'} ${side}`;
}

// Date groups. With a wedding date they count from today; without one, from the wedding.
function dateGroup(t, date) {
  const due = taskDue(t, date);
  if (due) {
    const n = daysUntil(due);
    if (date && due > date) return [6, 'After the wedding'];
    if (n < 0) return [0, 'Catch up first'];
    if (n <= 30) return [1, 'Next 30 days'];
    if (n <= 90) return [2, '1 to 3 months from now'];
    if (n <= 180) return [3, '3 to 6 months from now'];
    return [4, 'Later'];
  }
  if (!hasBefore(t)) return [7, 'No date yet'];
  const b = Number(t.before);
  if (b < 0) return [6, 'After the wedding'];
  if (b >= 180) return [0, '6 or more months before'];
  if (b >= 90) return [1, '3 to 6 months before'];
  if (b >= 30) return [2, '1 to 3 months before'];
  if (b > 7) return [3, 'The last month'];
  return [4, 'The last week'];
}

// Only known fields, with sane types and lengths, ever reach the household data.
export function cleanTask(raw, order = 0) {
  const text = (v, max) => String(v ?? '').trim().slice(0, max);
  const title = text(raw?.title, 120);
  if (!title) return null;
  const before = raw.before === null || raw.before === undefined || raw.before === '' ? null : Math.round(Number(raw.before));
  const amount = Number(raw.amount);
  const link = text(raw.link, 300);
  return {
    title, note: text(raw.note, 1500), section: text(raw.section, 40) || 'Other',
    kind: raw.kind === 'idea' ? 'idea' : 'plan', status: STATUS[raw.status] ? raw.status : 'todo',
    before: Number.isFinite(before) ? before : null, dueDate: /^\d{4}-\d{2}-\d{2}$/.test(raw.dueDate || '') ? raw.dueDate : '',
    amount: amount > 0 ? round2(amount) : 0, who: text(raw.who, 60), phone: text(raw.phone, 30),
    link: /^https?:\/\//i.test(link) ? link : '', order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : order,
  };
}

// `getPlan` returns the wedding plan ({ date, ... }); `redraw` repaints the Wedding tab.
export function createChecklist({ getPlan, redraw }) {
  let tasks = [];
  let filter = 'open';
  let grouping = pref('wedGroup', 'topic') === 'date' ? 'date' : 'topic';
  const openGroups = new Set();

  const dueOf = (t) => taskDue(t, getPlan().date);
  const byDue = (a, b) => (dueOf(a) || '9999').localeCompare(dueOf(b) || '9999') || Number(b.before ?? -999) - Number(a.before ?? -999) || (a.order ?? 999) - (b.order ?? 999);

  // The three things worth doing now: your own tasks before ideas, earliest due first, started ones ahead on a tie.
  const upNext = () => tasks.filter((t) => t.status !== 'done')
    .sort((a, b) => (a.kind === 'idea') - (b.kind === 'idea') || byDue(a, b) || (b.status === 'doing') - (a.status === 'doing')).slice(0, 3);

  function dueLabel(t) {
    const due = dueOf(t);
    if (!due) return hasBefore(t) ? `<span>${esc(beforeLabel(Number(t.before)))}</span>` : '';
    const late = due < todayISO() && t.status !== 'done';
    return `<span class="${late && t.kind !== 'idea' ? 'bad' : ''}">${late ? (t.kind === 'idea' ? 'worth doing now' : `was due ${esc(fmtDay(due))}`) : `by ${esc(fmtDay(due))}`}</span>`;
  }

  function row(t, brief = false) {
    const done = t.status === 'done';
    const tel = String(t.phone || '').replace(/[^\d+]/g, '');
    return `
      <div class="task wl-task ${done ? 'done' : ''}" data-id="${esc(t.id)}">
        <button class="check-circle ${done ? 'on' : ''}" type="button" data-action="wl-done" data-id="${esc(t.id)}" aria-pressed="${done}" aria-label="${done ? 'Mark not done' : 'Mark done'}: ${esc(t.title)}">${done ? '✓' : ''}</button>
        <div class="task-main">
          <button class="task-title" type="button" data-action="wl-edit" data-id="${esc(t.id)}">${esc(t.title)}</button>
          <div class="task-meta small muted">
            ${t.kind === 'idea' && !done ? '<span class="wl-tag idea">💡 Idea</span>' : ''}
            ${done ? '' : `<button class="wl-tag ${t.status}" type="button" data-action="wl-start" data-id="${esc(t.id)}" title="Tap to switch between To do and In progress">${STATUS[t.status] || STATUS.todo}</button>`}
            ${Number(t.amount) > 0 ? `<b>${money(t.amount)}</b>` : ''}${dueLabel(t)}${t.who ? `<span>${esc(t.who)}</span>` : ''}
            ${tel ? `<a class="link" href="tel:${esc(tel)}">Call ${esc(t.phone)}</a>` : ''}${t.link ? `<a class="link" href="${esc(t.link)}" target="_blank" rel="noopener noreferrer">Open link</a>` : ''}
          </div>
          ${t.note && !brief ? `<p class="wl-note small">${esc(t.note)}</p>` : ''}
        </div>
        ${t.kind === 'idea' && !done && !brief ? `<button class="link wl-skip" type="button" data-action="wl-skip" data-id="${esc(t.id)}" aria-label="Skip this idea: ${esc(t.title)}">Skip</button>` : ''}
      </div>`;
  }

  function summaryCard() {
    const done = tasks.filter((t) => t.status === 'done').length;
    const doing = tasks.filter((t) => t.status === 'doing').length;
    const ideas = tasks.filter((t) => t.kind === 'idea' && t.status !== 'done').length;
    const toPay = round2(sumBy(tasks.filter((t) => t.status !== 'done'), (t) => Number(t.amount) || 0));
    const pct = tasks.length ? done / tasks.length : 0;
    const next = upNext();
    return `
      <section class="card">
        <div class="summary-top">
          ${ring(pct, `${Math.round(pct * 100)}%`, 'done')}
          <div class="wed-numbers">
            <div><span class="muted small">Done</span><b>${done} of ${tasks.length}</b></div>
            <div><span class="muted small">In progress</span><b>${doing}</b></div>
            <div><span class="muted small">Ideas to review</span><b>${ideas}</b></div>
            <div><span class="muted small">Still to pay</span><b>${money(toPay)}</b></div>
          </div>
        </div>
        ${getPlan().date ? '' : '<p class="muted small">Set your wedding date under Budget and every task gets a real due date.</p>'}
      </section>
      ${next.length ? `<section class="card wl-next"><div class="card-head"><h2>Do these next</h2></div>${next.map((t) => row(t, true)).join('')}</section>` : ''}`;
  }

  function groups(list) {
    const out = new Map();
    for (const t of list) {
      let key, rank, icon = '';
      if (grouping === 'date') [rank, key] = dateGroup(t, getPlan().date);
      else {
        key = t.section || 'Other';
        rank = SECTIONS.findIndex(([n]) => n === key);
        if (rank < 0) rank = SECTIONS.length;
        icon = ICON.get(key) || '✨';
      }
      if (!out.has(key)) out.set(key, { key, rank, icon, list: [] });
      out.get(key).list.push(t);
    }
    return [...out.values()].sort((a, b) => a.rank - b.rank || a.key.localeCompare(b.key));
  }

  function groupCard(g) {
    const inGroup = grouping === 'date' ? g.list : tasks.filter((t) => (t.section || 'Other') === g.key);
    const done = inGroup.filter((t) => t.status === 'done').length;
    const count = grouping === 'date' ? `${g.list.length}` : `${done} of ${inGroup.length} done`;
    return `
      <details class="card wl-group" data-group="${esc(g.key)}" ${openGroups.has(g.key) || filter !== 'open' ? 'open' : ''}>
        <summary><span class="wl-name">${g.icon ? `<span aria-hidden="true">${g.icon}</span> ` : ''}${esc(g.key)}</span><span class="muted small">${count}</span></summary>
        ${g.list.sort((a, b) => (a.status === 'done') - (b.status === 'done') || (a.kind === 'idea') - (b.kind === 'idea') || byDue(a, b)).map((t) => row(t)).join('')}
      </details>`;
  }

  function html() {
    if (!tasks.length) {
      return `
        <section class="card intro">
          <h2>Every wedding task in one place</h2>
          <p class="muted">Add tasks one at a time, or import a ready-made checklist. Everyone in your household sees the same list.</p>
          <button class="btn primary" type="button" data-action="wl-import">Import a checklist</button>
          <button class="btn" type="button" data-action="wl-add">Add a task</button>
        </section>`;
    }
    const shown = tasks.filter(FILTERS.find(([id]) => id === filter)[2]);
    return `
      ${summaryCard()}
      <div class="cal-filters wl-filters" role="group" aria-label="Filter tasks">
        ${FILTERS.map(([id, label, test]) => `<button class="fchip ${filter === id ? 'mine' : 'off'}" type="button" data-action="wl-filter" data-id="${id}" aria-pressed="${filter === id}">${label} ${tasks.filter(test).length}</button>`).join('')}
      </div>
      <div class="wl-bar">
        <div class="tabs" role="group" aria-label="Group tasks">
          ${[['topic', 'By topic'], ['date', 'By date']].map(([id, label]) => `<button class="tab ${grouping === id ? 'active' : ''}" type="button" data-action="wl-group" data-id="${id}" aria-pressed="${grouping === id}">${label}</button>`).join('')}
        </div>
        <button class="link" type="button" data-action="wl-import">Import</button>
      </div>
      ${groups(shown).map(groupCard).join('') || '<section class="card"><p class="muted">Nothing here right now.</p></section>'}`;
  }

  // ---------- modals ----------

  function taskModal(t) {
    const names = [...new Set([...SECTIONS.map(([n]) => n), ...tasks.map((x) => x.section).filter(Boolean)])];
    const due = t ? dueOf(t) : '';
    const dlg = openModal(`
      <form class="form" novalidate>
        <h2>${t ? 'Edit task' : 'Add a wedding task'}</h2>
        <label class="field"><span>What needs doing?</span><input class="input" name="title" maxlength="120" value="${esc(t?.title || '')}" ${t ? '' : 'autofocus'}></label>
        <div class="field-row">
          <label class="field grow"><span>Status</span><select class="input" name="status">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${t?.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
          <label class="field grow"><span>Topic</span><select class="input" name="section">${names.map((n) => `<option ${(t?.section || 'Other') === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
        </div>
        <label class="field"><span>Details</span><textarea class="input" name="note" rows="5" maxlength="1500">${esc(t?.note || '')}</textarea></label>
        <div class="field-row">
          <label class="field grow"><span>Due</span><input class="input" type="date" name="due" value="${esc(due)}"></label>
          <label class="field grow"><span>Still to pay</span><input class="input" name="amount" inputmode="decimal" placeholder="0.00" value="${t?.amount || ''}"></label>
        </div>
        <div class="field-row">
          <label class="field grow"><span>Who</span><input class="input" name="who" maxlength="60" value="${esc(t?.who || '')}"></label>
          <label class="field grow"><span>Phone</span><input class="input" name="phone" type="tel" maxlength="30" value="${esc(t?.phone || '')}"></label>
        </div>
        <p class="form-error" hidden></p>
        <div class="form-actions">
          ${t ? '<button type="button" class="btn danger" data-m="delete">Delete</button>' : ''}
          <span class="spacer"></span>
          <button type="button" class="btn" data-m="cancel">Cancel</button>
          <button type="submit" class="btn primary">Save</button>
        </div>
      </form>`);
    const form = dlg.querySelector('form');
    form.querySelector('[data-m=cancel]').onclick = closeModal;
    form.querySelector('[data-m=delete]')?.addEventListener('click', async () => {
      if (await confirmDialog({ title: `Delete “${t.title}”?`, body: 'It will be removed from your checklist.' })) removeTask(t, 'deleted');
      else taskModal(t);
    });
    form.onsubmit = (e) => {
      e.preventDefault();
      const err = form.querySelector('.form-error');
      const amount = form.amount.value.trim() === '' ? 0 : parseAmount(form.amount.value);
      if (!form.title.value.trim()) { err.textContent = 'Say what needs doing.'; err.hidden = false; form.title.focus(); return; }
      if (!(amount >= 0)) { err.textContent = 'The amount must be a number, zero or more.'; err.hidden = false; return; }
      // An untouched date keeps following the wedding date; a changed one becomes fixed.
      const moved = form.due.value !== due;
      const data = cleanTask({
        ...(t || {}), title: form.title.value, status: form.status.value, section: form.section.value, note: form.note.value,
        amount, who: form.who.value, phone: form.phone.value,
        ...(moved ? { dueDate: form.due.value, before: null } : {}), order: t?.order ?? tasks.length,
      });
      if (t) store.update('weddingTasks', t.id, { ...data, ...doneStamp(t, data.status) });
      else { openGroups.add(data.section); store.add('weddingTasks', { ...data, ...doneStamp({}, data.status) }); }
      closeModal();
      toast('Saved');
    };
  }

  const doneStamp = (t, status) => ({ doneAt: status === 'done' ? (t.status === 'done' && t.doneAt) || Date.now() : 0 });

  function removeTask(t, verb) {
    const copy = { ...t };
    store.remove('weddingTasks', t.id);
    toastUndo(`“${copy.title.slice(0, 40)}” ${verb}`, () => store.put('weddingTasks', copy.id, copy));
  }

  function importModal() {
    const dlg = openModal(`
      <form class="form" novalidate>
        <h2>Import a checklist</h2>
        <p class="muted small">Choose a checklist file, or paste its contents. Tasks you already have are left exactly as they are.</p>
        <label class="field"><span>File</span><input class="input" type="file" name="file" accept=".json,application/json,text/plain"></label>
        <label class="field"><span>Or paste it here</span><textarea class="input" name="text" rows="4"></textarea></label>
        <p class="form-error" hidden></p>
        <div class="form-actions"><span class="spacer"></span>
          <button type="button" class="btn" data-m="cancel">Cancel</button><button type="submit" class="btn primary">Import</button></div>
      </form>`);
    const form = dlg.querySelector('form');
    form.querySelector('[data-m=cancel]').onclick = closeModal;
    form.onsubmit = async (e) => {
      e.preventDefault();
      const err = form.querySelector('.form-error');
      const button = form.querySelector('[type=submit]');
      button.disabled = true;
      try {
        const text = form.file.files[0] ? await form.file.files[0].text() : form.text.value;
        if (!text.trim()) throw new Error('Choose a file or paste a checklist first.');
        let parsed;
        try { parsed = JSON.parse(text); } catch { throw new Error('That isn’t a checklist file.'); }
        const list = parsed?.data?.weddingTasks || parsed?.weddingTasks;
        if (!Array.isArray(list) || !list.length) throw new Error('No wedding tasks found in that file.');
        const have = new Set(tasks.map((t) => t.id));
        const fresh = [];
        for (const [i, raw] of list.slice(0, 1000).entries()) {
          const task = cleanTask(raw, i);
          const id = /^[\w-]{1,60}$/.test(raw?.id || '') ? raw.id : null;
          if (!task || (id && have.has(id))) continue;
          if (id) have.add(id);
          fresh.push({ ...task, ...doneStamp({}, task.status), ...(id ? { id } : {}) });
        }
        if (fresh.length) await store.bulkPut('weddingTasks', fresh);
        closeModal();
        toast(fresh.length ? `Added ${fresh.length} task${fresh.length === 1 ? '' : 's'}` : 'You already have every task in that file');
      } catch (ex) {
        err.textContent = ex.message || String(ex);
        err.hidden = false;
        button.disabled = false;
      }
    };
  }

  // ---------- events ----------

  function onClick(action, id) {
    const t = tasks.find((x) => x.id === id);
    switch (action) {
      case 'wl-add': taskModal(null); break;
      case 'wl-import': importModal(); break;
      case 'wl-filter': filter = id; redraw(); break;
      case 'wl-group': grouping = id; setPref('wedGroup', id); openGroups.clear(); redraw(); break;
      case 'wl-edit': if (t) taskModal(t); break;
      case 'wl-skip': if (t) removeTask(t, 'skipped'); break;
      case 'wl-start': if (t) store.update('weddingTasks', t.id, { status: t.status === 'doing' ? 'todo' : 'doing' }); break;
      case 'wl-done': {
        if (!t) break;
        const status = t.status === 'done' ? 'todo' : 'done';
        store.update('weddingTasks', t.id, { status, ...doneStamp(t, status) });
        if (status === 'done') toastUndo(`Done: ${t.title.slice(0, 40)}`, () => store.update('weddingTasks', t.id, { status: t.status, doneAt: 0 }));
        break;
      }
      default:
    }
  }

  return {
    html,
    onClick,
    count: () => tasks.length,
    openCount: () => tasks.filter((t) => t.status !== 'done').length,
    setTasks: (list) => { tasks = list; },
    onToggle: (d) => { if (filter === 'open' && d.dataset.group) d.open ? openGroups.add(d.dataset.group) : openGroups.delete(d.dataset.group); },
  };
}
