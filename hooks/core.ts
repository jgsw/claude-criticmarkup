/**
 * Pure CriticMarkup core: parsing, resolving (accept/reject) and navigation.
 * No dependency on the VS Code API so it can be unit-tested with plain Node.
 *
 * Syntax (http://criticmarkup.com):
 *   {++addition++}  {--deletion--}  {~~old~>new~~}  {>>comment<<}  {==highlight==}
 */

export type Kind = 'addition' | 'deletion' | 'substitution' | 'comment' | 'highlight';
export type Action = 'accept' | 'reject';

export interface Change {
  kind: Kind;
  /** Offset of the opening `{`. */
  start: number;
  /** Offset just past the closing `}` of the markup itself. */
  end: number;
  /** End including an attached trailing `{>>comment<<}` (equals `end` when there is none). */
  fullEnd: number;
  /** Inner text for addition / deletion / comment / highlight. Empty for substitution. */
  text: string;
  /** Substitution parts. Empty for other kinds. */
  oldText: string;
  newText: string;
  /** Offsets of the inner content (for decorations). For substitution: old text. */
  bodyStart: number;
  bodyEnd: number;
  /** Substitution only: offset of `~>` and of the new text. */
  arrow?: number;
  newStart?: number;
  newEnd?: number;
  /** An attached comment placed immediately after the markup, if any. */
  comment?: string;
  commentStart?: number;
}

export interface ResolveOptions {
  /** Remove a comment attached directly after the change (default true). */
  removeAttachedComments?: boolean;
}

const OPEN = '{';
// The substitution's old text is "tempered" so it cannot run past a `~~}`: otherwise `{~~a~~}` (no arrow)
// followed later by a real substitution would swallow all the text in between.
const RE = /\{\+\+([\s\S]*?)\+\+\}|\{--([\s\S]*?)--\}|\{~~((?:(?!~~\})[\s\S])*?)~>([\s\S]*?)~~\}|\{>>([\s\S]*?)<<\}|\{==([\s\S]*?)==\}/g;

/** Offset ranges of fenced code blocks (``` or ~~~), where markup is treated as literal text. */
export function fencedCodeRanges(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const re = /^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const fence = m[1]!;
    const closeRe = new RegExp(`^[ \\t]{0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}[ \\t]*$`, 'gm');
    closeRe.lastIndex = re.lastIndex;
    const c = closeRe.exec(text);
    const end = c ? c.index + c[0].length : text.length;
    out.push([m.index, end]);
    re.lastIndex = end;
  }
  return out;
}

/** Parse all CriticMarkup in `text`, in document order. Comments directly following a change are attached to it. */
export function parseChanges(text: string): Change[] {
  const raw: Change[] = [];
  const fences = fencedCodeRanges(text);
  RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RE.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    const fence = fences.find(f => start >= f[0] && start < f[1]);
    if (fence) { RE.lastIndex = fence[1]; continue; }
    if (m[1] !== undefined) {
      raw.push({ kind: 'addition', start, end, fullEnd: end, text: m[1], oldText: '', newText: '', bodyStart: start + 3, bodyEnd: end - 3 });
    } else if (m[2] !== undefined) {
      raw.push({ kind: 'deletion', start, end, fullEnd: end, text: m[2], oldText: '', newText: '', bodyStart: start + 3, bodyEnd: end - 3 });
    } else if (m[3] !== undefined) {
      const arrow = start + 3 + m[3].length;
      raw.push({
        kind: 'substitution', start, end, fullEnd: end, text: '', oldText: m[3], newText: m[4] ?? "",
        bodyStart: start + 3, bodyEnd: arrow, arrow, newStart: arrow + 2, newEnd: end - 3,
      });
    } else if (m[5] !== undefined) {
      raw.push({ kind: 'comment', start, end, fullEnd: end, text: m[5], oldText: '', newText: '', bodyStart: start + 3, bodyEnd: end - 3 });
    } else if (m[6] !== undefined) {
      raw.push({ kind: 'highlight', start, end, fullEnd: end, text: m[6], oldText: '', newText: '', bodyStart: start + 3, bodyEnd: end - 3 });
    }
  }

  // Attach comments that immediately follow a non-comment change.
  const out: Change[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    const next = raw[i + 1];
    if (c.kind !== 'comment' && next && next.kind === 'comment' && next.start === c.end) {
      c.comment = next.text;
      c.commentStart = next.start;
      c.fullEnd = next.end;
      i++; // swallow the comment
    }
    out.push(c);
  }
  return out;
}

/** The text that should replace the range [change.start, change.fullEnd) when applying `action`. */
export function replacementFor(change: Change, action: Action, opts: ResolveOptions = {}): string {
  const removeComment = opts.removeAttachedComments !== false;
  let result: string;
  switch (change.kind) {
    case 'addition': result = action === 'accept' ? change.text : ''; break;
    case 'deletion': result = action === 'accept' ? '' : change.text; break;
    case 'substitution': result = action === 'accept' ? change.newText : change.oldText; break;
    case 'comment': result = ''; break;
    case 'highlight': result = change.text; break;
  }
  if (change.comment !== undefined && !removeComment) {
    result += `{>>${change.comment}<<}`;
  }
  return result;
}

/** Apply `action` to the given changes in `text`. Changes must come from parseChanges(text). */
export function applyToText(text: string, changes: Change[], action: Action, opts: ResolveOptions = {}): string {
  const sorted = [...changes].sort((a, b) => b.start - a.start);
  let out = text;
  for (const c of sorted) {
    out = out.slice(0, c.start) + replacementFor(c, action, opts) + out.slice(c.fullEnd);
  }
  return out;
}

/** Convenience: resolve every change in `text`. */
export function resolveAll(text: string, action: Action, opts: ResolveOptions = {}): string {
  return applyToText(text, parseChanges(text), action, opts);
}

/**
 * Changes that touch the offset range [from, to]. For a caret (from === to) the change the caret is
 * inside or at the start of wins; a caret just after a closing delimiter counts only when no change
 * starts there, so a caret between two adjacent changes resolves one change, not both.
 */
export function changesIn(changes: Change[], from: number, to: number): Change[] {
  if (to < from) [from, to] = [to, from];
  if (from === to) {
    const inside = changes.filter(c => c.start <= from && from < c.fullEnd);
    if (inside.length) return inside;
    return changes.filter(c => c.fullEnd === from);
  }
  return changes.filter(c => c.start < to && c.fullEnd > from);
}

/** First change starting at or after `offset`, wrapping to the beginning. */
export function nextChange(changes: Change[], offset: number): Change | undefined {
  if (changes.length === 0) return undefined;
  return changes.find(c => c.start >= offset) ?? changes[0];
}

/** Last change ending at or before `offset`, wrapping to the end. */
export function prevChange(changes: Change[], offset: number): Change | undefined {
  if (changes.length === 0) return undefined;
  for (let i = changes.length - 1; i >= 0; i--) {
    if (changes[i]!.fullEnd <= offset) return changes[i];
  }
  return changes[changes.length - 1];
}

export function kindLabel(kind: Kind): string {
  switch (kind) {
    case 'addition': return 'Insert';
    case 'deletion': return 'Delete';
    case 'substitution': return 'Replace';
    case 'comment': return 'Comment';
    case 'highlight': return 'Highlight';
  }
}

function squash(s: string, max: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

/** A one-line human summary of a change, e.g. `“old” → “new”`. */
export function summarise(change: Change, max = 60): string {
  switch (change.kind) {
    case 'addition': return `“${squash(change.text, max)}”`;
    case 'deletion': return `“${squash(change.text, max)}”`;
    case 'substitution': {
      const half = Math.max(12, Math.floor(max / 2));
      return `“${squash(change.oldText, half)}” → “${squash(change.newText, half)}”`;
    }
    case 'comment': return squash(change.text, max);
    case 'highlight': return `“${squash(change.text, max)}”`;
  }
}

export function countByKind(changes: Change[]): Record<Kind, number> {
  const n: Record<Kind, number> = { addition: 0, deletion: 0, substitution: 0, comment: 0, highlight: 0 };
  for (const c of changes) n[c.kind]++;
  return n;
}

export { OPEN };
