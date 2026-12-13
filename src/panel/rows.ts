// Draws grouped rows, with a switch or a picker at the end where a row can be changed in place.
import type { JsonValue } from '../protocol.ts'
import { el, icon } from './dom.ts'
import type { Change, Control, Group, Page, Row } from './view-model.ts'

export type Actions = {
  open(page: Page): void
  /**
   * Saves one change; the value undefined goes back to the default. Answers whether it worked.
   * `saved` runs before the page is drawn again.
   */
  apply(change: Change, value: JsonValue | undefined, saved?: () => void): Promise<boolean>
}

export function note(text: string): HTMLElement {
  return el('p', { className: 'note' }, text)
}

export function section(title: string, ...content: HTMLElement[]): HTMLElement {
  return el('section', {}, title && el('h2', {}, title), el('div', { className: 'group' }, ...content))
}

/** Names a control across redraws, so the keyboard focus can return to it. */
function keyOf(change: Change): string {
  return JSON.stringify(change.kind === 'setting' ? [change.cli, change.path] : change)
}

function drawControl(control: Control, label: string, actions: Actions): HTMLElement {
  const attrs = { 'aria-label': label, 'data-key': keyOf(control.change) }
  if (control.kind === 'switch') {
    const { on, choices, change } = control
    const props = {
      className: 'switch',
      attrs: { ...attrs, role: 'switch', 'aria-checked': String(on) },
      onclick: () => {
        button.setAttribute('aria-checked', String(!on))
        button.disabled = true
        void actions.apply(change, choices[on ? 1 : 0].value)
      }
    }
    const button = el('button', props)
    return button
  }
  const { choices, selected, change } = control
  const options = choices.map((c, i) =>
    el('option', { value: String(i), selected: i === selected, title: c.description ?? '' }, c.label)
  )
  const select = el('select', { attrs }, ...options)
  select.addEventListener('change', () => {
    select.disabled = true
    void actions.apply(change, choices[Number(select.value)].value)
  })
  return el('span', { className: 'select' }, select, icon('next'))
}

export function drawRow(row: Row, actions: Actions): HTMLElement {
  const { page, control } = row
  const className = row.muted ? 'row muted' : 'row'
  const title = el('span', { className: 'row-title', title: row.hint ?? row.title }, row.title)
  const lead = row.icon && el('span', { className: 'row-icon' }, icon(row.icon))
  const dot = row.changed && el('span', { className: 'dot', title: 'Set by you' })
  if (control) {
    const main = page
      ? el('button', { className: 'row-main', onclick: () => actions.open(page) }, lead, title, dot)
      : el('span', { className: 'row-main' }, lead, title, dot)
    return el('div', { className }, main, drawControl(control, row.title, actions))
  }
  const value = el('span', { className: 'row-value', title: row.value ?? '' }, row.value)
  if (!page) return el('div', { className }, lead, title, dot, value)
  return el('button', { className, onclick: () => actions.open(page) }, lead, title, dot, value, icon('next'))
}

export function drawGroups(groups: Group[], emptyText: string, actions: Actions): HTMLElement[] {
  if (groups.length === 0) return emptyText ? [note(emptyText)] : []
  return groups.map((g) => section(g.title, ...g.rows.map((row) => drawRow(row, actions))))
}

/** A row that does something hard to undo, so the first press only asks. */
export function askFirst(label: string, question: string, run: () => void): HTMLElement {
  let asked = false
  const onclick = () => {
    if (asked) return run()
    asked = true
    button.textContent = question
  }
  const button = el('button', { className: 'row action', onclick }, label)
  return button
}
