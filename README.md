# CriticMarkup review for Claude Code

Review [CriticMarkup](http://criticmarkup.com/) suggestions in a Markdown draft the way you
would review tracked changes in a word processor, from a pane beside the chat in Claude Code
(the desktop app's Code tab, or the `claude` terminal).

Ask Claude to mark up a draft. It writes its suggestions into the file as CriticMarkup, and the
pane opens on that file: the document is shown Word-style, with every change in place, and you
accept or reject each change on its own.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install criticmarkup-review --marketplace jgsw/claude-criticmarkup
```

Answer `y` to add the marketplace, then press Enter to install for your user, so it loads in
every session.

From a shell:

```bash
claude plugin install criticmarkup-review --marketplace jgsw/claude-criticmarkup
```

In the Claude desktop app, where `/plugin` does not run: click **+** next to the prompt box, then
**Plugins**, **Add marketplace** with `jgsw/claude-criticmarkup`, then **Add plugin**.

## Using it

- **Mark up a draft**: ask Claude to proofread, copy-edit, edit, revise, tighten, mark up,
  review or suggest changes to a Markdown draft of prose. The mod tells Claude to write its
  suggestions as CriticMarkup with a short reason after each (unless you ask it to change the
  text directly), and the pane opens on the file when Claude has edited it. Code, configuration
  and project READMEs are left to Claude's normal editing.
- **Open a file yourself**: `/critic path/to/draft.md` (relative to the session's folder, absolute,
  or starting `~/`). `/critic` on its own reopens the pane, or lists the Markdown files in the
  session's folder that hold suggestions.

The pane shows:

- **The document**, with insertions green and underlined, deletions red and struck through, a
  substitution as the struck-out old text followed by the new, highlights shaded, and comments
  marked 🗨. Each change carries a small number. Paragraphs without changes are folded;
  **Whole document** shows them.
- **A row for each change, under its paragraph**, whose Accept button names the text it applies
  to (`Accept +“new words”`, `Accept “old” → “new”`, `Accept −“deleted”`), with **Reject** and
  **Ask Claude**, which quotes the change into the prompt so you can ask about it.
- **A review bar** to step through the changes: click the pane, then press `a` to accept, `r` to
  reject, `n` for next and `p` for previous. Accepting or rejecting moves on to the next change.
- **Accept all**, **Reject all**, **Undo** (the pane's last 20 changes), **Open in Zettlr** (or the
  file's default app) and **Other file**.

The pane re-reads the file every second and a half, so edits made in another editor show up. A
change that has been edited away elsewhere is never applied, and Undo refuses if the file has
changed since. Save in your editor before resolving changes in the pane, so the two don't clash.

## Semantics

| Markup | Accept | Reject |
| --- | --- | --- |
| `{++text++}` | `text` | (removed) |
| `{--text--}` | (removed) | `text` |
| `{~~old~>new~~}` | `new` | `old` |
| `{>>note<<}` | (removed) | (removed) |
| `{==text==}` | `text` | `text` |

A `{>>comment<<}` written directly after a change is its rationale: it is shown with the change
and removed when the change is resolved. Markup inside fenced code blocks is ignored, and nested
markup is not supported.

## Development

This is a Claude Code mod: a plugin of function hooks. `hooks/register.tsx` holds the pane and the
`/critic` command, `hooks/core.ts` the parser (shared with the
[VS Code extension](https://github.com/jgsw/vscode-criticmarkup)), and `tests/` the tests:

```bash
claude plugin validate .
claude plugin test .
```

## Licence

Apache License 2.0; see `LICENSE` and `NOTICE`.
