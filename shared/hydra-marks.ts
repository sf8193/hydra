/** The marks hydra's own lines begin with: a card's head (🧭 ask, ☑ confirm, ⚡ act), its rule (📜), and its notices and closings (⚠ ⏳ ✅ 🚫 ↩).
 *  The one list: `decisionMessage` and the closings draw only these (a test scans the source for any other), and `cutMarks` removes them, so
 *  a session's words cannot begin a line, or a Slack block, as one of hydra's. Written without their emoji variation selector. */
export const HYDRA_MARKS = ['🧭', '☑', '⚡', '📜', '⚠', '⏳', '✅', '🚫', '↩'] as const

/** What marks a line as hydra's own: a mark, an emoji shortcode, which Slack draws as the emoji it names (`:scroll:` is 📜; `::scroll::` too,
 *  but only when a space or the end follows, so `::std::vector` and `::ffff:10.0.0.1` stay words), and a Discord custom emoji (`<:name:id>`). */
const MARK = String.raw`[${HYDRA_MARKS.join('')}\uFE0E\uFE0F]|:[\w+-]+:|::[\w+-]+::(?!\w)|<a?:\w+:\d+>`
/** What opens a line without being a word: space, the braille blank, a combining mark, quote, heading, bullet, ordered or `+` list, escape,
 *  bold, italic, strike, code, table bar, link bracket. */
const OPENER = String.raw`(?:[\s\u2800\u0300-\u036F>#*_~\x60|\[•+\\-]|\d{1,3}[.)])`
const MARKED_LINE = new RegExp(String.raw`^${OPENER}*(?:${MARK})(?:${MARK}|\]\([^)\s]*\)|[\s*_~\x60\]])*`, 'u')

/** A line without its hydra-marked opening, cut again until it stops changing: what one cut leaves can open with another (`📜- 📜 x`). */
export const cutMarks = (line: string): string => { for (let prev = ''; prev !== line;) { prev = line; line = line.replace(MARKED_LINE, '') } return line }

/** `text` with its first line cut: for a piece that begins in the middle of a line (a block's hard split, the words after a code fence). */
export const cutFirstLine = (text: string): string => text.replace(/^[^\n]*/, cutMarks)
