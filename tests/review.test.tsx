import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const DRAFT = 'Intro {++new++} and {~~old~>fresh~~}{>>why<<} end.\n\nNext {--gone--} para.\n\nNo changes here.'
const PATH = '/w/draft.md'
const TYPED = { command: 'critic', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } } as const
const at = (s: string) => DRAFT.indexOf(s)

const PANE = {
  plugin: 'criticmarkup-review',
  component: 'Pane',
  requestId: 'criticmarkup',
  props: {
    title: 'Review: draft.md',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

/** The engine beneath the mod, with an in-memory folder `/w` holding `files`. */
function world(on: On, files: Map<string, string>) {
  const mtimes = new Map<string, number>()
  const opened: string[] = []
  mock.clock(on)
  mock.env(on, { HOME: '/home/me' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', (_, e) => {
    opened.push(e.title ?? e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.toast', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: '/w' }))
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.stat', (_, e) =>
    files.has(e.path)
      ? { value: { kind: 'file', size: files.get(e.path)!.length, mtimeMs: mtimes.get(e.path) ?? 1, isLink: false } }
      : { deny: 'ENOENT' },
  )
  on('fs.read', (_, e) => (files.has(e.path) ? { value: files.get(e.path)! } : { deny: 'ENOENT' }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    mtimes.set(e.path, (mtimes.get(e.path) ?? 1) + 1)
    return { value: undefined }
  })
  on('fs.list', () => ({
    value: [...files.keys()].map(p => ({
      name: p.slice(p.lastIndexOf('/') + 1),
      kind: 'file' as const,
      size: 0,
      mtimeMs: 1,
      isLink: false,
    })),
  }))
  on('tool.call', () => ({ result: {} }))
  return { opened }
}

for (const surface of ['desktop', 'terminal'] as const) {
  test(`one change in a paragraph is resolved alone, then all, then undone (${surface})`, async ($, on) => {
    const files = new Map([[PATH, DRAFT]])
    world(on, files)
    await $.session.start({ cwd: '/w', surface, isInteractive: true })
    await $.command.run({ ...TYPED, args: 'draft.md' })

    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /insertion/ }))?.text).toBe('1 insertion · 1 deletion · 1 replacement')

    // Each change has its own row, and its Accept button names the text it applies to.
    expect((await ui.find({ key: `accept-${at('{++')}` }))?.text).toBe('Accept +“new”')
    expect((await ui.find({ key: `accept-${at('{~~')}` }))?.text).toBe('Accept “old” → “fresh”')
    expect((await ui.find({ key: `accept-${at('{--')}` }))?.text).toBe('Accept −“gone”')

    // Accepting the substitution leaves the insertion in the same paragraph untouched.
    await ui.press({ key: `accept-${at('{~~')}` })
    const accepted = DRAFT.replace('{~~old~>fresh~~}{>>why<<}', 'fresh')
    expect(files.get(PATH)).toBe(accepted)
    expect(files.get(PATH)).toContain('{++new++}')

    await ui.press({ key: 'reject-all' })
    expect(files.get(PATH)).toBe('Intro  and fresh end.\n\nNext gone para.\n\nNo changes here.')

    await ui.press({ key: 'undo' })
    expect(files.get(PATH)).toBe(accepted)
    await ui.unmount()
  })
}

test('the review bar steps through changes and moves on after each one', async ($, on) => {
  const files = new Map([[PATH, DRAFT]])
  world(on, files)
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await $.command.run({ ...TYPED, args: PATH })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect((await ui.find({ type: 'Text', text: /^Change \d/ }))?.text).toMatch(/^Change 1 of 3/)
  await ui.press({ key: 'next' })
  expect((await ui.find({ type: 'Text', text: /^Change \d/ }))?.text).toMatch(/^Change 2 of 3 · Replace/)

  // Reject the substitution: the bar moves on to the deletion, now change 2 of 2.
  await ui.press({ key: 'reject-current' })
  expect(files.get(PATH)).toBe(DRAFT.replace('{~~old~>fresh~~}{>>why<<}', 'old'))
  expect((await ui.find({ type: 'Text', text: /^Change \d/ }))?.text).toMatch(/^Change 2 of 2 · Delete/)

  await ui.press({ key: 'accept-current' })
  expect(files.get(PATH)).toContain('Next  para.')
  await ui.unmount()
})

test('paragraphs without changes are folded until the whole document is asked for', async ($, on) => {
  const files = new Map([[PATH, DRAFT]])
  world(on, files)
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await $.command.run({ ...TYPED, args: PATH })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect((await ui.find({ type: 'Text', text: /without changes/ }))?.text).toBe('⋯ 1 paragraph without changes')
  await ui.press({ key: 'show-all' })
  expect(await ui.find({ type: 'Text', text: /without changes/ })).toBeFalsy()
  expect((await ui.find({ type: 'Text', text: /No changes here/ }))?.text).toBe('No changes here.')
  await ui.unmount()
})

test('a change edited away in another editor is not applied', async ($, on) => {
  const files = new Map([[PATH, DRAFT]])
  world(on, files)
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await $.command.run({ ...TYPED, args: PATH })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  // The person resolves the insertion in Zettlr before pressing Accept here.
  const edited = DRAFT.replace('{++new++}', 'new')
  files.set(PATH, edited)
  await ui.press({ key: `accept-${at('{++')}` })
  expect(files.get(PATH)).toBe(edited)
  await ui.unmount()
})

test('the pane follows a Markdown file Claude marks up', async ($, on) => {
  const files = new Map([[PATH, DRAFT]])
  const { opened } = world(on, files)
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })

  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b', replace_all: false })
  expect(opened).toEqual(['Review: draft.md'])

  files.set('/w/notes.md', 'no markup')
  await $.tool.call({ tool: 'Edit', file_path: '/w/notes.md', old_string: 'a', new_string: 'b', replace_all: false })
  expect(opened).toEqual(['Review: draft.md'])
})

test('with no file chosen, the pane lists files that hold suggestions', async ($, on) => {
  const files = new Map([
    [PATH, DRAFT],
    ['/w/clean.md', 'nothing here'],
  ])
  world(on, files)
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect(await ui.find({ key: 'file-draft.md' })).toBeTruthy()
  expect(await ui.find({ key: 'file-clean.md' })).toBeFalsy()
  await ui.press({ key: 'file-draft.md' })
  expect((await ui.find({ type: 'Text', text: /insertion/ }))?.text).toBe('1 insertion · 1 deletion · 1 replacement')
  await ui.unmount()
})
