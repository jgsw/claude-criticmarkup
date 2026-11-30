import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { ReviewDoc } from '../types'
import { type Action, type Change, applyToText, countByKind, kindLabel, parseChanges, summarise } from './core'

const PLUGIN = 'criticmarkup-review'
const PANE = 'criticmarkup'
const COMMAND = 'critic'
/** Characters of a change quoted on its Accept button, as the extension's CodeLens. */
const SUMMARY = 32
const MAX_UNDO = 20
const POLL_MS = 1500

// Change a shape tag when a stored value's fields change: an older value is
// then read as the initial one instead of being misread.
const docAtom = atom({ plugin: 'criticmarkup-review', key: 'doc' } as const, null, { shape: 'doc-1' })
const undoAtom = atom({ plugin: 'criticmarkup-review', key: 'undo' } as const, [], { shape: 'undo-1' })
const currentAtom = atom({ plugin: 'criticmarkup-review', key: 'current' } as const, 0, { shape: 'current-1' })
const showAllAtom = atom({ plugin: 'criticmarkup-review', key: 'showAll' } as const, false, { shape: 'showAll-1' })

const GUIDE = [
  'CriticMarkup review: when the person asks you to proofread, copy-edit, edit, revise, tighten, mark up, comment on, review',
  'or suggest changes to a Markdown draft of prose (an essay, paper, chapter, letter, reference or notes; not code, configuration or a project README),',
  'write your suggestions into the file itself as CriticMarkup rather than rewriting the text, unless they ask you to change the text directly:',
  '{++insert++}, {--delete--}, {~~old~>new~~}, {==highlight==} and {>>comment<<}.',
  'Put a short reason straight after a change where it helps, as in {~~old~>new~~}{>>why<<}.',
  'Keep each change small and local, so it can be accepted or rejected on its own; never nest markup or put it inside code blocks or front matter,',
  'and leave existing markup alone unless asked to resolve it.',
  'The person accepts or rejects each change in the CriticMarkup pane, which follows the Markdown file you last marked up',
  `(they can also open it with /${COMMAND} <file>), so do not resolve the markup for them.`,
].join(' ')

type $ = EngineInterface

const isMarkdown = (path: string) => /\.(md|markdown|mdown|txt)$/i.test(path)
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const dirName = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
const SUPERSCRIPT = '⁰¹²³⁴⁵⁶⁷⁸⁹'
const sup = (n: number) => [...String(n)].map(d => SUPERSCRIPT[Number(d)]).join('')

/** The raw source of a change, its attached comment included: how a press finds it again. */
const sourceOf = (text: string, c: Change) => text.slice(c.start, c.fullEnd)

/** The change the review bar is on: the first starting at or after `offset`, else the first. */
const currentOf = (changes: Change[], offset: number) => changes.find(c => c.start >= offset) ?? changes[0]

/** What an Accept button says, naming the change it applies to, as the extension's CodeLens does. */
function acceptLabel(c: Change) {
  const quoted = summarise(c, SUMMARY)
  switch (c.kind) {
    case 'addition':
      return `Accept +${quoted}`
    case 'deletion':
      return `Accept −${quoted}`
    case 'substitution':
      return `Accept ${quoted}`
    case 'comment':
      return `Resolve comment “${quoted}”`
    case 'highlight':
      return `Clear highlight ${quoted}`
  }
}

/**
 * The document's blocks (paragraphs, headings, list runs) as offset ranges,
 * split at blank lines that no change spans.
 */
function blocksOf(text: string, changes: Change[]): [number, number][] {
  const blocks: [number, number][] = []
  const re = /\n[ \t]*\n\s*/g
  let from = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const at = m.index
    if (changes.some(c => c.start < at && c.fullEnd > at)) continue
    blocks.push([from, at])
    from = at + m[0].length
  }
  blocks.push([from, text.length])
  return blocks.filter(([a, b]) => text.slice(a, b).trim() !== '')
}

async function resolvePath($: $, raw: string): Promise<string> {
  let p = raw.trim().replace(/^(["'])(.*)\1$/, '$2')
  if (p.startsWith('~/')) p = `${(await $.env.get('HOME')) ?? ''}${p.slice(1)}`
  if (!p.startsWith('/')) p = `${await $.session.cwd()}/${p}`
  return p
}

async function statDoc($: $, path: string): Promise<ReviewDoc> {
  try {
    const { mtimeMs } = await $.fs.stat(path)
    return { path, mtimeMs, isMissing: false }
  } catch {
    return { path, mtimeMs: 0, isMissing: true }
  }
}

/** Reviews `path` in the pane, from its first change, and shows the pane. */
async function follow($: $, path: string) {
  const doc = await statDoc($, path)
  const before = await read($, docAtom)
  await update($, docAtom, () => doc)
  if (before?.path !== path) await update($, currentAtom, () => 0)
  await $.ui.open({ id: PANE, title: `Review: ${baseName(path)}` })
}

/** Brings the row of the change at or after `offset` into view. */
async function reveal($: $, text: string, offset: number) {
  const next = currentOf(parseChanges(text), offset)
  if (next) await $.ui.scroll({ to: { key: `row-${next.start}` }, in: PANE, block: 'center' }).catch(() => undefined)
}

/** Writes the pane's own change to the file, keeping what it replaced for Undo. */
async function writeDoc($: $, path: string, before: string, after: string, label: string) {
  await $.fs.write(path, after)
  await update($, undoAtom, list => [...list, { path, text: before, after, label }].slice(-MAX_UNDO))
  const doc = await statDoc($, path)
  await update($, docAtom, cur => (cur?.path === path ? doc : cur))
}

/**
 * Applies `action` to one change, then makes the next change current. The file
 * is read afresh and the change found again by its source nearest where it was
 * drawn, so an edit made in another editor since the pane last drew never puts
 * the wrong text in.
 */
async function act($: $, path: string, start: number, raw: string, action: Action, label: string) {
  let text: string
  try {
    text = await $.fs.read(path)
  } catch {
    $.ui.toast(`Couldn't read ${baseName(path)}.`)
    return
  }
  const same = parseChanges(text).filter(c => sourceOf(text, c) === raw)
  const change = same.sort((a, b) => Math.abs(a.start - start) - Math.abs(b.start - start))[0]
  if (!change) {
    $.ui.toast('That change is no longer in the file; the pane has been refreshed.')
    const doc = await statDoc($, path)
    await update($, docAtom, cur => (cur?.path === path ? { ...doc, mtimeMs: -1 } : cur))
    return
  }
  const after = applyToText(text, [change], action)
  await writeDoc($, path, text, after, label)
  await update($, currentAtom, () => change.start)
  await reveal($, after, change.start)
}

async function actOnAll($: $, path: string, action: Action) {
  const text = await $.fs.read(path)
  const changes = parseChanges(text)
  if (changes.length === 0) return
  const label = `${action === 'accept' ? 'Accept' : 'Reject'} all (${changes.length})`
  await writeDoc($, path, text, applyToText(text, changes, action), label)
  await update($, currentAtom, () => 0)
}

async function undo($: $, path: string) {
  const list = await read($, undoAtom)
  const last = list.findLast(u => u.path === path)
  if (!last) return
  const now = await $.fs.read(path).catch(() => undefined)
  if (now !== last.after) {
    $.ui.toast(`${baseName(path)} has changed since “${last.label}”, so it can't be undone safely.`)
    await update($, undoAtom, l => l.filter(u => u.path !== path))
    return
  }
  await $.fs.write(path, last.text)
  await update($, undoAtom, l => {
    const i = l.findLastIndex(u => u.path === path)
    return i < 0 ? l : [...l.slice(0, i), ...l.slice(i + 1)]
  })
  const doc = await statDoc($, path)
  await update($, docAtom, cur => (cur?.path === path ? doc : cur))
  $.ui.toast(`Undid “${last.label}”.`)
}

/** Moves the review bar to the change before or after the current one, wrapping, and shows it. */
async function step($: $, path: string, by: 1 | -1) {
  const text = await $.fs.read(path).catch(() => '')
  const changes = parseChanges(text)
  if (changes.length === 0) return
  const offset = await read($, currentAtom)
  const at = changes.indexOf(currentOf(changes, offset) as Change)
  const target = changes[(at + by + changes.length) % changes.length] as Change
  await update($, currentAtom, () => target.start)
  await $.ui.scroll({ to: { key: `row-${target.start}` }, in: PANE, block: 'center' }).catch(() => undefined)
}

async function openInEditor($: $, path: string) {
  try {
    const zettlr = await $.process.run(['open', '-a', 'Zettlr', path])
    if (zettlr.exitCode === 0) return
    const plain = await $.process.run(['open', path])
    if (plain.exitCode !== 0) $.ui.toast(`Couldn't open ${baseName(path)}.`)
  } catch {
    $.ui.toast(`Couldn't open ${baseName(path)}.`)
  }
}

function lineOf(text: string, offset: number) {
  let line = 1
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) line++
  return line
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: COMMAND,
      description: 'Review the CriticMarkup in a Markdown file: accept or reject each change in a pane',
      argumentHint: '[file.md]',
    })
    $.clock.every(POLL_MS, () => {
      void (async () => {
        const doc = await read($, docAtom)
        if (!doc) return
        const now = await statDoc($, doc.path)
        if (now.mtimeMs !== doc.mtimeMs || now.isMissing !== doc.isMissing) {
          await update($, docAtom, cur => (cur?.path === doc.path ? now : cur))
        }
      })().catch(() => undefined)
    })

    return next(e)
  })

  on('command.run', { command: 'critic' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg === '') {
      const doc = await read($, docAtom)
      await $.ui.open({ id: PANE, title: doc ? `Review: ${baseName(doc.path)}` : 'CriticMarkup review' })
      return { text: doc ? `Reviewing ${doc.path}.` : 'CriticMarkup pane opened: pick a file in it.' }
    }
    const path = await resolvePath($, arg)
    if (!(await $.fs.exists(path))) return { text: `No file at ${path}.` }
    await follow($, path)
    return { text: `Reviewing ${path} in the CriticMarkup pane.` }
  })

  // Follow the Markdown file Claude has just marked up.
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    const tool = String(e.tool)
    if (tool !== 'Edit' && tool !== 'Write' && tool !== 'MultiEdit') return result
    const path = (e as { file_path?: unknown }).file_path
    if (typeof path !== 'string' || !isMarkdown(path)) return result
    try {
      const text = await $.fs.read(path)
      if (parseChanges(text).length > 0) await follow($, await resolvePath($, path))
    } catch {
      // The edit failed or the file went away: nothing to follow.
    }

    return result
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)

    return {
      sections: [...composed.sections, { id: `${PLUGIN}:conventions`, text: GUIDE, scope: 'session' as const }],
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const doc = await read($, docAtom)

    // No file chosen yet: offer the Markdown files here that hold markup.
    if (!doc) {
      const cwd = await $.session.cwd()
      const entries = (await $.fs.list(cwd).catch(() => []))
        .filter(f => f.kind === 'file' && isMarkdown(f.name))
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 40)
      const marked: { name: string; count: number }[] = []
      for (const f of entries) {
        const text = await $.fs.read(`${cwd}/${f.name}`, { length: 1_000_000 }).catch(() => '')
        const count = parseChanges(text).length
        if (count > 0) marked.push({ name: f.name, count })
      }

      return (
        <Box flexDirection="column" gap={1}>
          <Text>
            Ask Claude to mark up a draft and this pane follows the file, or run /{COMMAND} path/to/draft.md.
          </Text>
          {marked.length > 0 && <Text dimColor>Files here with suggestions:</Text>}
          {marked.map(f => (
            <Button key={`file-${f.name}`} plain onPress={() => follow($, `${cwd}/${f.name}`)}>
              {f.name} <Text dimColor>{f.count} {f.count === 1 ? 'change' : 'changes'}</Text>
            </Button>
          ))}
        </Box>
      )
    }

    const path = doc.path
    const name = baseName(path)
    const text = doc.isMissing ? undefined : await $.fs.read(path).catch(() => undefined)
    const undoList = await read($, undoAtom)
    const lastUndo = undoList.findLast(u => u.path === path)
    const showAll = await read($, showAllAtom)
    const offset = await read($, currentAtom)

    const title = (
      <Box flexDirection="column">
        <Text size="heading" weight="semibold">
          {name}
        </Text>
        <Text dimColor size="footnote">
          {dirName(path)}
        </Text>
      </Box>
    )

    if (text === undefined) {
      return (
        <Box flexDirection="column" gap={1}>
          {title}
          <Text color="text-danger">The file can't be read: it may have been moved or deleted.</Text>
          <Button key="close-doc" onPress={() => update($, docAtom, () => null)}>
            Choose another file
          </Button>
        </Box>
      )
    }

    const changes = parseChanges(text)
    const number = new Map(changes.map((c, i) => [c, i + 1]))
    const current = currentOf(changes, offset)
    const n = countByKind(changes)
    const tally = [
      [n.addition, 'insertion'],
      [n.deletion, 'deletion'],
      [n.substitution, 'replacement'],
      [n.comment, 'comment'],
      [n.highlight, 'highlight'],
    ]
      .filter(([count]) => (count as number) > 0)
      .map(([count, word]) => `${count} ${word}${count === 1 ? '' : 's'}`)
      .join(' · ')

    const labelFor = (c: Change, action: Action) =>
      `${action === 'accept' ? acceptLabel(c) : `Reject ${kindLabel(c.kind).toLowerCase()}`}, line ${lineOf(text, c.start)}`
    const resolve = (c: Change, action: Action) => () =>
      act($, path, c.start, sourceOf(text, c), action, labelFor(c, action))
    const select = (c: Change) => () => update($, currentAtom, () => c.start)
    const ask = (c: Change) => () =>
      $.prompt.fill({
        text: `In ${name} (line ${lineOf(text, c.start)}), about suggestion ${number.get(c)}, ${oneLine(sourceOf(text, c))}: `,
        mode: 'insert',
      })

    /** A change in the running text, Word-like: insertions green and underlined, deletions red and struck through. */
    const drawChange = (c: Change) => {
      const isCurrent = c === current
      const mark = (
        <Text color={isCurrent ? 'on-accent' : 'text-accent'} backgroundColor={isCurrent ? 'fill-accent' : undefined} bold>
          {sup(number.get(c) ?? 0)}
        </Text>
      )
      const inserted = (s: string) => (
        <Text color="text-success" underline bold={isCurrent}>
          {s}
        </Text>
      )
      const deleted = (s: string) => (
        <Text color="text-danger" strikethrough bold={isCurrent}>
          {s}
        </Text>
      )
      const body = (() => {
        switch (c.kind) {
          case 'addition':
            return [inserted(c.text)]
          case 'deletion':
            return [deleted(c.text)]
          case 'substitution':
            return [deleted(c.oldText), inserted(c.newText)]
          case 'highlight':
            return [
              <Text backgroundColor="bg-warning" bold={isCurrent}>
                {c.text}
              </Text>,
            ]
          case 'comment':
            return [
              <Text color="text-accent" italic bold={isCurrent}>
                🗨 {c.text.trim()}
              </Text>,
            ]
        }
      })()
      const comment =
        c.comment === undefined
          ? []
          : [
              <Text color="text-accent" italic>
                {' '}
                🗨 {c.comment.trim()}
              </Text>,
            ]
      return [mark, ...body, ...comment]
    }

    /** One block of the document with its changes in place, then a row of controls for each change. */
    const drawBlock = ([from, to]: [number, number]) => {
      const inBlock = changes.filter(c => c.start >= from && c.start < to)
      const heading = /^#{1,6}\s+/.exec(text.slice(from, to))
      let pos = heading && !inBlock.some(c => c.start < from + heading[0].length) ? from + heading[0].length : from
      const parts: RenderChildren[] = []
      for (const c of inBlock) {
        if (c.start > pos) parts.push(text.slice(pos, c.start))
        parts.push(...drawChange(c))
        pos = c.fullEnd
      }
      if (pos < to) parts.push(text.slice(pos, to))

      return (
        <Box key={`block-${from}`} flexDirection="column">
          {heading ? (
            <Text size="heading" weight="semibold">
              {parts}
            </Text>
          ) : (
            <Text>{parts}</Text>
          )}
          {inBlock.map(c => {
            const isCurrent = c === current
            const resolvesOnly = c.kind === 'comment' || c.kind === 'highlight'
            return (
              <Box key={`row-${c.start}`} flexDirection="row" flexWrap="wrap" gap={1} paddingLeft={2}>
                <Button key={`select-${c.start}`} plain dimColor={!isCurrent} onPress={select(c)}>
                  {isCurrent ? '▶' : ' '}
                  {sup(number.get(c) ?? 0)}
                </Button>
                <Button
                  key={`accept-${c.start}`}
                  variant={isCurrent ? 'primary' : undefined}
                  onPress={resolve(c, 'accept')}
                >
                  {acceptLabel(c)}
                </Button>
                {!resolvesOnly && (
                  <Button key={`reject-${c.start}`} onPress={resolve(c, 'reject')}>
                    Reject
                  </Button>
                )}
                <Button key={`ask-${c.start}`} dimColor onPress={ask(c)}>
                  Ask Claude
                </Button>
              </Box>
            )
          })}
        </Box>
      )
    }

    // Headings and blocks with changes; with showAll, every block. Skipped runs show as a dim gap.
    const blocks = blocksOf(text, changes)
    const drawn: RenderChildren[] = []
    let skipped = 0
    for (const block of blocks) {
      const [from, to] = block
      const wanted =
        showAll || /^#{1,6}\s/.test(text.slice(from, to)) || changes.some(c => c.start >= from && c.start < to)
      if (!wanted) {
        skipped++
        continue
      }
      if (skipped > 0) {
        drawn.push(
          <Text key={`gap-${from}`} dimColor>
            ⋯ {skipped} {skipped === 1 ? 'paragraph' : 'paragraphs'} without changes
          </Text>,
        )
        skipped = 0
      }
      drawn.push(drawBlock(block))
    }
    if (skipped > 0) {
      drawn.push(
        <Text key="gap-end" dimColor>
          ⋯ {skipped} {skipped === 1 ? 'paragraph' : 'paragraphs'} without changes
        </Text>,
      )
    }

    const reviewBar =
      current === undefined ? (
        <Text dimColor>No suggestions left in this file.</Text>
      ) : (
        <Box flexDirection="column" borderStyle="round" borderColor="border-accent" paddingX={1}>
          <Text>
            <Text bold>
              Change {number.get(current)} of {changes.length}
            </Text>
            <Text dimColor>
              {' '}
              · {kindLabel(current.kind)} · line {lineOf(text, current.start)}
            </Text>
          </Text>
          <Box flexDirection="row" flexWrap="wrap" gap={1}>
            <Button key="prev" hotkey="p" onPress={() => step($, path, -1)}>
              Previous
            </Button>
            <Button key="next" hotkey="n" onPress={() => step($, path, 1)}>
              Next
            </Button>
            <Button key="accept-current" hotkey="a" variant="primary" onPress={resolve(current, 'accept')}>
              {current.kind === 'comment' ? 'Resolve' : current.kind === 'highlight' ? 'Clear' : 'Accept'}
            </Button>
            {current.kind !== 'comment' && current.kind !== 'highlight' && (
              <Button key="reject-current" hotkey="r" onPress={resolve(current, 'reject')}>
                Reject
              </Button>
            )}
          </Box>
          <Text dimColor size="footnote">
            Click the pane, then: a accept · r reject · n next · p previous. Each one moves on to the next change.
          </Text>
        </Box>
      )

    return (
      <Box flexDirection="column" gap={1}>
        {title}
        <Text dimColor>{changes.length === 0 ? 'No suggestions left in this file.' : tally}</Text>
        <Box flexDirection="row" flexWrap="wrap" gap={1}>
          {changes.length > 0 && (
            <Button key="accept-all" onPress={() => actOnAll($, path, 'accept')}>
              Accept all
            </Button>
          )}
          {changes.length > 0 && (
            <Button key="reject-all" onPress={() => actOnAll($, path, 'reject')}>
              Reject all
            </Button>
          )}
          {lastUndo && (
            <Button key="undo" onPress={() => undo($, path)}>
              Undo
            </Button>
          )}
          <Button key="show-all" dimColor onPress={() => update($, showAllAtom, v => !v)}>
            {showAll ? 'Only changed paragraphs' : 'Whole document'}
          </Button>
          <Button key="open" dimColor onPress={() => openInEditor($, path)}>
            Open in Zettlr
          </Button>
          <Button key="other" dimColor onPress={() => update($, docAtom, () => null)}>
            Other file
          </Button>
        </Box>
        {changes.length > 0 && reviewBar}
        {drawn}
      </Box>
    )
  })
}
