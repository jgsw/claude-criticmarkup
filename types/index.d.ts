/** The Markdown file under review, and its modification time when last seen. */
export type ReviewDoc = { path: string; mtimeMs: number; isMissing: boolean }

/**
 * One of the pane's own writes: the file's text before (`text`) and after
 * (`after`), so it can be undone while nobody has changed the file since.
 */
export type ReviewUndo = { path: string; text: string; after: string; label: string }

declare module 'claude-code' {
  interface PluginState {
    'criticmarkup-review': {
      doc: Shaped<ReviewDoc | null>
      undo: Shaped<ReviewUndo[]>
      /** Offset of the current change: the first change starting at or after it. */
      current: Shaped<number>
      /** Draw every paragraph, not only headings and paragraphs with changes. */
      showAll: Shaped<boolean>
    }
  }
}
