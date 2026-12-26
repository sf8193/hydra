// The files a session names in a message: what the page makes tappable and what the server opens. Both read the message with this, so
// "the second file of that message" means the same to both, and no path is ever sent by the browser.

export type Cite = { /** The words between the backticks. */ span: string; path: string; line?: number }

const MAX_CITES = 40
/** A path ending in a known file type, with a line or a range of lines after it or not. No `.` or `..` beyond a leading folder. */
const CITE = /^((?:~\/|\/)?(?:\.?[\w@-][\w.@-]*\/)*[\w@-][\w.@-]*\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|sh|zsh|md|json|toml|yaml|yml|css|scss|html|sql|txt|csv|tf|proto|plist|mmd|svg))(?::(\d{1,7})(?:-\d+)?)?$/

export function citedIn(text: string): Cite[] {
  const out: Cite[] = []
  for (const [, span] of text.replace(/^ *```[\s\S]*?^ *```/gm, '').matchAll(/`([^`\n]{1,300})`/g)) {
    const [, path, line] = CITE.exec(span!) ?? []
    if (path && !out.some(c => c.span === span)) out.push({ span: span!, path, ...(line && { line: Number(line) }) })
  }
  return out.slice(0, MAX_CITES)
}

/** GET /api/chats/:thread/cited: for each message of the chat that names a file, by its id, the spans that open. */
export type CitedResponse = { open: Record<string, string[]> }
/** GET /api/chats/:thread/cited/:message/:n. `cursor`: the address that opens it in Cursor, only for a browser on hydra's own computer. */
export type CitedFileResponse = { name: string; line?: number; text: string; cursor?: string }
