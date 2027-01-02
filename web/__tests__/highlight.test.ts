import { expect, test } from 'bun:test'
import type { VNode } from 'preact'
import { previewKind } from '../../shared/web-files.js'
import { linesOf, MAX_WORDS } from '../highlight.js'

/** Each line as its coloured pieces, "kind:words", and the words drawn. */
const read = (text: string, name: string) => {
  const lines = linesOf(text, name)
  return {
    coloured: lines.map(l => l.flatMap(p => typeof p === 'object' ? [`${(p as VNode<{ class: string }>).props.class.slice(3)}:${(p as VNode<{ children: string }>).props.children}`] : [])),
    drawn: lines.map(l => l.map(p => typeof p === 'object' ? (p as VNode<{ children: string }>).props.children : p).join('')).join('\n'),
  }
}

// Guards: a comment or string that runs over lines losing its colour on the later ones, and a file's words or lines being changed.
test('colours across lines and keeps every character', () => {
  const ts = '/* a\n   b */ const x = `one\ntwo` // don\'t\nfoo(1, "/*", /\\/*/, <b>it\'s</b>)'
  expect(read(ts, 'a.ts')).toEqual({ drawn: ts, coloured: [['c:/* a'], ['c:   b */', 'k:const', 's:`one'], ['s:two`', "c:// don't"], ['t:foo', 'n:1', 's:"/*"', 's:/\\/*/']] })
  expect(read('x = """a\n# not a comment\n""" # yes', 'a.py').coloured).toEqual([['s:"""a'], ['s:# not a comment'], ['s:"""', 'c:# yes']])
  expect(read("fn f<'a>(x: &'a str) -> char { 'y' }", 'a.rs').coloured).toEqual([['k:fn', "s:'y'"]])
  expect(read('echo "${#x} $#" # n\na=$HOME', 'a.sh').coloured).toEqual([['s:"${#x} $#"', 'c:# n'], ['t:$HOME']])
})

// Guards: a common line colouring the lines after it, or a property or a plain word taken for a keyword or a type.
test('common code does not run away or colour plain names', () => {
  const after = (first: string, name: string) => read(`${first}\nzz`, name).coloured.at(-1)
  for (const first of ['const r = /[\\s<>[\\]()`|]/', 'xs.filter(x => /`/.test(x))', 'f(`K ${k.map(x => `- \\`${x}\\``)}`)']) expect(after(first, 'a.ts')).toEqual([])
  for (const first of ['echo \\"hi\\"', "awk -F'|' x", "cut -d'/' x"]) expect(after(first, 'a.sh')).toEqual([])
  expect(read('m.get(k); Array.from(x); p.catch(f); [...new Set()]', 'a.ts').coloured[0]).toEqual(['t:get', 't:Array', 't:from', 't:catch', 'k:new', 't:Set'])
  expect(read('total! / count // avg', 'a.ts').coloured[0]).toEqual(['c:// avg'])
  expect(read('name: Deploy to Production', 'a.yml').coloured[0]).toEqual(['t:name'])
})

test('each language has its own comments, keys and keywords', () => {
  const first = (text: string, name: string) => read(text, name).coloured[0]
  expect(first('func Run() { return nil } // x', 'a.go')).toEqual(['k:func', 't:Run', 'k:return', 'k:nil', 'c:// x'])
  expect(first('def go = :ok # x', 'a.rb')).toEqual(['k:def', 'n::ok', 'c:# x'])
  expect(first('a { color: #fff; margin: 2px }', 'a.css')).toEqual(['t:color', 'n:#fff', 't:margin', 'n:2px'])
  expect(first('{"a": "b", "n": -1, "t": true}', 'a.json')).toEqual(['t:"a"', 's:"b"', 't:"n"', 'n:-1', 't:"t"', 'k:true'])
  expect(first('port = 80 # x', 'a.toml')).toEqual(['t:port', 'n:80', 'c:# x'])
  expect(first('- url: https://x/#a it\'s', 'a.yml')).toEqual(['t:- url'])
  expect(first("SELECT 'it''s' FROM t -- x", 'a.sql')).toEqual(['k:SELECT', "s:'it'", "s:'s'", 'k:FROM', 'c:-- x'])
  expect(first('<a href="u">it\'s</a><!-- x -->', 'a.html')).toEqual(['k:<a', 't:href', 's:"u"', 'k:>', 'k:</a', 'k:>', 'c:<!-- x -->'])
  expect(read('@@ -1 +1 @@\n-old\n+new\n same', 'a.diff').coloured).toEqual([['t:@@ -1 +1 @@'], ['n:-old'], ['s:+new'], []])
})

// Guards: an unknown or overlong file being coloured, markup in a file becoming markup, and one that is all openers stalling the page.
test('leaves the rest as plain words, and reads a hostile file once', () => {
  for (const [text, name] of [['const "a" // b', 'a.txt'], ['const x\n'.repeat(MAX_WORDS / 4), 'a.ts']] as const) expect(read(text, name).coloured.flat()).toEqual([])
  expect(linesOf('<img src=x onerror=alert(1)>', 'a.txt')).toEqual([['<img src=x onerror=alert(1)>']])
  const started = performance.now()
  for (const [open, name] of [['/*', 'a.ts'], ['"\\', 'a.ts'], ['/[', 'a.ts'], ['"""', 'a.py'], ['<!--', 'a.html'], ['a ', 'a.css'], [' ', 'a.yaml']] as const)
    expect(read(open.repeat(50_000 / open.length), name).drawn.length).toBeGreaterThan(0)
  expect(performance.now() - started).toBeLessThan(2000)
})

test('an attached code file is shown in Preview as its source, a page and a drawing as before', () => {
  expect(['a.ts', 'a.GO', 'a.patch', 'a.html', 'a.svg', 'a.md', 'a.mmd', 'a.txt', 'a.csv'].map(previewKind)).toEqual(['source', 'source', 'source', 'page', 'drawing', 'words', 'diagram', undefined, undefined])
})
