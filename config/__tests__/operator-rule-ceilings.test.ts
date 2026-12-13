// `[operator_rules] ask_only` and `confirm`: the highest kind of decision a listed file's rules may back. Each must be a listed file.
import { expect, test } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { testLoadEnv } from './load-env.js'

const load = (rules: string) => loadHydraConfig(`operator = "op"\n[people.op]\naddresses = ["discord:100000000000000001"]\n[operator_rules]\nfiles = ["/r/hard.md", "/r/work.md", "/r/grant.md"]\n${rules}`, testLoadEnv())

test('ask_only and confirm set each listed file\'s ceiling; a file in neither has none', () => {
  const r = load('ask_only = ["/r/hard.md"]\nconfirm = ["/r/work.md"]\n')
  if (!r.ok) throw new Error(r.errors.map(e => `${e.path}: ${e.message}`).join('\n'))
  expect(r.config.operatorRuleCeilings).toEqual({ '/r/hard.md': 'ask', '/r/work.md': 'confirm' })
  const none = load('')
  expect(none.ok && none.config.operatorRuleCeilings).toBeUndefined()
})

test('a file not in files, in both lists or twice in one, is an error that names the key', () => {
  for (const [text, path, says] of [
    ['ask_only = ["/r/other.md"]\n', 'operator_rules.ask_only[0]', 'not in operator_rules.files'],
    ['confirm = ["/r/other.md"]\n', 'operator_rules.confirm[0]', 'not in operator_rules.files'],
    ['ask_only = ["/r/hard.md"]\nconfirm = ["/r/hard.md"]\n', 'operator_rules.confirm[0]', 'both'],
    ['ask_only = ["/r/hard.md", "/r/hard.md"]\n', 'operator_rules.ask_only[1]', 'listed twice'],
  ]) {
    const r = load(text)
    expect(r.ok ? [] : r.errors.map(e => `${e.path}: ${e.message}`)).toEqual([expect.stringMatching(new RegExp(`^${path.replace(/[.[\]]/g, '\\$&')}: .*${says}`))])
  }
})
