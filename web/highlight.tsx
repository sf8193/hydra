// Colours the words of a source file by its extension. Elements and text nodes only, as markdown.tsx: nothing is read as markup.
// ponytail: one regex per language, not a parser. A template's ${…} is coloured as string, and code inside an HTML page is not coloured.

import type { ComponentChildren } from 'preact'
import { codeLanguage, type CodeLanguage } from '../shared/web-files.js'

/** k keyword, s string, c comment, n number, t type or function; w is a word, sorted into one of them or none. */
type Rule = [kind: 'k' | 's' | 'c' | 'n' | 't' | 'w', source: string]

// Every open-ended form may also end at the end of the file (or line), so an unclosed one is read once, never again from each later place.
const END = '(?![\\s\\S])'
const span = (open: string, close: string) => `${open}[\\s\\S]*?(?:${close}|${END})`
/** A quoted run with backslash escapes, on one line unless `over` allows more. */
const quoted = (q: string, over = '\\n') => `${q}[^${q}\\\\${over}]*(?:\\\\[\\s\\S][^${q}\\\\${over}]*)*${q}?`
const BLOCK: Rule = ['c', span('\\/\\*', '\\*\\/')], SLASHES: Rule = ['c', '(?<!:)\\/\\/.*'], HASH: Rule = ['c', '#.*'], SPACED_HASH: Rule = ['c', '(?<![^\\s;])#.*']
const DOUBLE: Rule = ['s', quoted('"')], SINGLE: Rule = ['s', quoted("'")]
/** Not after a letter or a closing brace: an apostrophe in words ("don't", "{name}'s") opens nothing. */
const APART: Rule = ['s', `(?<![A-Za-z0-9}])${quoted("'")}`]
const NUMBER: Rule = ['n', '\\b\\d[\\w.]*'], WORD: Rule = ['w', '[A-Za-z_$][\\w$]*']
const KEY: Rule = ['t', '^[ \\t]*(?:- +)?[\\w.-]+(?=[ \\t]*[:=](?![^ \\t\\n]*\\/\\/))']
/** A template literal, with the templates and braces inside its ${…}. */
const TEMPLATE: Rule = ['s', '`(?:[^`\\\\$]+|\\\\[\\s\\S]|\\$(?!\\{)|\\$\\{(?:[^{}`]+|`(?:[^`\\\\]+|\\\\[\\s\\S])*`|\\{(?:[^{}`]+|`[^`]*`)*\\})*\\}?)*`?']

const JS = 'abstract as async await break case catch class const continue debugger declare default delete do else enum export extends false finally for from function get if implements import in instanceof interface keyof let new null of private protected public readonly return satisfies set static super switch this throw true try type typeof undefined var void while with yield'

const LANGUAGES: Record<CodeLanguage, { rules: Rule[]; keywords?: string; anyCase?: boolean; /** A capitalised word is a type here. */ types?: boolean }> = {
  js: { keywords: JS, types: true, rules: [BLOCK, SLASHES, DOUBLE, APART, TEMPLATE,
    // A regex, told from a division by what stands before it, so a slash and star inside one opens no comment.
    ['s', '\\/(?<=(?:^|[(,=:[&|?{;]|=>|(?<![\\w$)\\]#])!|return)[ \\t]*\\/)(?![*/>])(?:\\\\.|\\[(?:\\\\.|[^\\]\\\\\\n]){0,100}\\]|[^/\\\\\\n[])+\\/[a-z]*'], NUMBER, WORD] },
  go: { types: true, keywords: 'break case chan const continue default defer else fallthrough false for func go goto if import interface map nil package range return select struct switch true type var',
    rules: [BLOCK, SLASHES, DOUBLE, SINGLE, ['s', span('`', '`')], NUMBER, WORD] },
  python: { types: true, keywords: 'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield',
    rules: [HASH, ['s', span('"""', '"""')], ['s', span("'''", "'''")], DOUBLE, SINGLE, NUMBER, WORD] },
  // A quote that does not close at once is a lifetime.
  rust: { types: true, keywords: 'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while',
    rules: [BLOCK, SLASHES, ['s', span('r#"', '"#')], ['s', quoted('"', '')], ['s', "'(?:\\\\[^'\\n]{1,8}|[^'\\\\\\n])'"], NUMBER, WORD] },
  ruby: { types: true, keywords: 'BEGIN END alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield require require_relative attr_accessor attr_reader',
    rules: [['c', span('^=begin', '^=end.*')], HASH, DOUBLE, SINGLE, ['n', '(?<![\\w:]):[A-Za-z_]\\w*'], NUMBER, WORD] },
  shell: { keywords: 'if then elif else fi for while until do done case esac in function select return exit export local readonly set unset source shift trap',
    // An escaped character is read first, so \" opens nothing; a quote right after a flag letter (-F'|') does open.
    rules: [['w', '\\\\[\\s\\S]'], SPACED_HASH, ['s', quoted('"', '')], ['s', span("(?:(?<![A-Za-z0-9\\\\])|(?<=(?:^|\\s)-[A-Za-z]))'", "'")], ['t', '\\$(?:\\{[^}\\n]*\\}?|\\w+|[#?@*$!-])'], NUMBER, ['w', '[A-Za-z_][\\w-]*']] },
  sql: { anyCase: true, keywords: 'add all alter and as asc begin between by case check column commit constraint create cross default delete desc distinct drop else end exists foreign from full group having in index inner insert into is join key left like limit not null offset on or order outer primary references returning right rollback select set table then transaction union unique update using values view when where with',
    rules: [BLOCK, ['c', '--.*'], ['s', "'[^']*'?"], DOUBLE, NUMBER, WORD] },
  css: { rules: [BLOCK, DOUBLE, SINGLE, ['k', '@[\\w-]+'], ['t', '(?<=(?:^|[{;])[ \\t]{0,40})[-\\w]+(?!:[\\w-]+,[ \\t]*$)(?=[ \\t]*:[^:{\\n]{0,120}(?:[;}]|$))'], ['n', '#[\\da-fA-F]{3,8}\\b|(?<![\\w-])-?\\.?\\d[\\w.%]*'], ['w', '[A-Za-z_-][\\w-]*']] },
  json: { keywords: 'true false null', rules: [SLASHES, BLOCK, ['t', `"[^"\\\\\\n]*(?:\\\\.[^"\\\\\\n]*)*"(?=\\s*:)`], DOUBLE, ['n', '-?\\b\\d[\\w.+-]*'], WORD] },
  toml: { keywords: 'true false', rules: [HASH, ['s', span('"""', '"""')], ['s', span("'''", "'''")], ['t', '^[ \\t]*\\[\\[?[A-Za-z_][^\\]\\n]*\\]\\]?(?=[ \\t]*(?:#|$))'], KEY, DOUBLE, APART, NUMBER, ['w', '[A-Za-z_][\\w-]*']] },
  yaml: { keywords: 'true false null yes no on off', rules: [SPACED_HASH, KEY, DOUBLE, APART, NUMBER, ['w', '[A-Za-z_][\\w-]*']] },
  markup: { rules: [['c', span('<!--', '-->')], ['k', '<[!?\\/]?[A-Za-z][\\w:.-]*|[\\/?]?>'], ['s', `(?<==)(?:"[^"]*"?|'[^']*'?)`], ['t', '(?<![\\w:.-])[A-Za-z_:][\\w:.-]*(?==["\'])']] },
  // Whole lines. A diff's added lines take the string colour and its removed ones the number colour.
  diff: { rules: [['t', '^(?:diff |index |\\+\\+\\+ |--- |@@).*'], ['s', '^\\+.*'], ['n', '^-.*']] },
}

/** Past this, in characters, a file is not coloured, and an attached one is not drawn at all: the page would stall. */
export const MAX_WORDS = 400_000

/** The file's lines, each as what to draw: coloured where the name says a language, else the words as they are. */
export function linesOf(text: string, name: string): ComponentChildren[][] {
  const language = codeLanguage(name)
  if (!language || text.length > MAX_WORDS) return text.split('\n').map(l => [l])
  const { rules, keywords, anyCase, types } = LANGUAGES[language], words = new Set(keywords?.split(' '))
  const lines: ComponentChildren[][] = [[]]
  const put = (part: string, kind?: string) => part.split('\n').forEach((piece, i) => {
    if (i) lines.push([])
    if (piece) lines.at(-1)!.push(kind ? <span class={`sx-${kind}`}>{piece}</span> : piece)
  })
  let at = 0
  for (const found of text.matchAll(new RegExp(rules.map(([, source]) => `(${source})`).join('|'), 'gm'))) {
    const [word] = found, end = found.index + word.length
    let kind: string | undefined = rules[found.findIndex((group, i) => i > 0 && group !== undefined) - 1]![0]
    // A name after one dot is a property or a method, whatever it spells.
    const member = text[found.index - 1] === '.' && text[found.index - 2] !== '.'
    if (kind === 'w') kind = !member && words.has(anyCase ? word.toLowerCase() : word) ? 'k' : text[end] === '(' || (types && /^[A-Z]\w*[a-z]/.test(word)) ? 't' : undefined
    put(text.slice(at, found.index))
    put(word, kind)
    at = end
  }
  put(text.slice(at))
  return lines
}
