import { resolveAnyEngineAlias, engineAliasPattern, resolveEngineAlias, MODEL_ALIAS_PATTERN, ENGINE_ALIAS_KEYS, ALL_ENGINE_ALIAS_PATTERN } from '../shared/constants.js'
import { ENGINES, type EngineName } from '../shared/engines/index.js'

// Global command prefixes — gated on the operator (operatorIds). Thread-scoped
// commands (fork, watch, build, respawn, resume) are excluded: those are
// gated on session ownership, not on the operator, so other users
// can never trigger them.
export const COMMAND_PREFIXES = [
  'new session:', 'spawn:', '/spawn', 'spawn-wt:', '/spawn-wt',
  ...ENGINE_ALIAS_KEYS.flatMap(a => [`spawn ${a}:`, `new session ${a}:`, `spawn-wt ${a}:`]),
  'kill session:', 'kill:', '/kill',
  '/sessions', 'list sessions',
  '/restart', 'restart daemon', 'restart',
  '/health', 'health', 'status',
  '/protocols', 'protocols',
  '/reconnect', 'reconnect',
  '/recover', 'recover',
  '/commands', 'commands', '/help', 'help',
  '/usage', 'usage',
  '/history', 'history',
]
export const COMMAND_RE = new RegExp(
  `^(?:${COMMAND_PREFIXES.map(p => p.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&')).join('|')})(?:\\s|$)`, 'i',
)
/** `@bot spawn: x` is the command `spawn: x`: the bot's own leading tag is dropped before commands are matched. */
export function withoutLeadingTag(content: string, botId: string | null): string {
  if (!botId) return content
  return content.replace(new RegExp(`^<@!?${botId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}>\\s*`), '')
}
export const SPAWN_MODEL_RE = new RegExp(`^(?:new session|spawn)\\s+(${MODEL_ALIAS_PATTERN}):\\s*([\\s\\S]+)`, 'i')
export const SPAWN_CODEX_RE = /^(?:new session|spawn)\s+codex(?:\s+(\S+))?:\s*([\s\S]+)/i
// An alias of Codex, omp or agy selects both the model and the engine. It takes three chat forms: `spawn <alias>: topic`, `spawn-wt <alias>: repo topic`,
// and a bare `<alias>` with no topic (answered with a hint). They are made for every engine in the list but Claude, whose aliases take the older forms below;
// no alias is in two engines' profiles (shared/__tests__/constants.test.ts), so the order decides nothing. Exported for tests.
export const aliasForms = (pattern: string) => ({
  spawn: new RegExp(`^(?:new session|spawn)\\s+(${pattern}):\\s*([\\s\\S]+)`, 'i'),
  spawnWt: new RegExp(`^(?:spawn-wt|/spawn-wt)\\s+(${pattern}):\\s*(\\S+)\\s+([\\s\\S]+)`, 'i'),
  bare: new RegExp(`^(${pattern}):?$`, 'i'),
})
export const ENGINE_ALIAS_FORMS = ENGINES.filter(e => e !== 'claude').map(engine => ({ engine, ...aliasForms(engineAliasPattern(engine)) }))
export const SPAWN_WT_MODEL_RE = new RegExp(`^(?:spawn-wt|/spawn-wt)\\s+(${MODEL_ALIAS_PATTERN}):\\s*(\\S+)\\s+([\\s\\S]+)`, 'i')
export const FORK_MODEL_RE = new RegExp(`^(?:fork|/fork)\\s+(${ALL_ENGINE_ALIAS_PATTERN}):\\s*([\\s\\S]+)`, 'i')
export const BARE_ALIAS_RE = new RegExp(`^(${MODEL_ALIAS_PATTERN}):?$`, 'i')
export const BARE_CODEX_RE = /^codex:?\s*$/i

/** `spawn <model>: task` in its three forms: Codex's own, another engine's alias, a Claude alias. One reading for chat and the web app's box. */
export function parseModelSpawn(content: string): { topic: string; model?: string; engine?: EngineName } | undefined {
  const codex = SPAWN_CODEX_RE.exec(content), codexTopic = codex?.[2]!.trim()
  if (codex && codexTopic) return { topic: codexTopic, model: codex[1] || undefined, engine: 'codex' }
  for (const { engine, spawn } of ENGINE_ALIAS_FORMS) {
    const match = spawn.exec(content), topic = match?.[2]!.trim()
    if (match && topic) return { topic, model: resolveEngineAlias(engine, match[1]!), engine }
  }
  const claude = SPAWN_MODEL_RE.exec(content), topic = claude?.[2]!.trim()
  return claude && topic ? { topic, model: claude[1] } : undefined
}

/** The alias a task is when it is only one (`sonnet:`, `codex`): a spawn of nothing. */
export function bareSpawnAlias(topic: string): string | undefined {
  const match = topic.match(BARE_ALIAS_RE) || ENGINE_ALIAS_FORMS.map(({ bare }) => topic.match(bare)).find(Boolean) || topic.match(BARE_CODEX_RE)
  return match ? match[1] || 'codex' : undefined
}

/** The alias of a `spawn <alias>:` or `spawn: <alias>:` with no task after it. */
export function spawnWithoutTask(text: string): string | undefined {
  const prefixed = /^(?:new session|spawn)\s+|^(?:new session:|spawn:|\/spawn)\s*/i.exec(text)
  return prefixed ? bareSpawnAlias(text.slice(prefixed[0].length).trim()) : undefined
}

// Chat command patterns, matched in routeMessage. Exported for tests.
export const SPAWN_RE = /^(?:new session:|spawn:|\/spawn)\s*([\s\S]+)/i
export const SPAWN_WT_RE = /^(?:spawn-wt:|\/spawn-wt)\s*(\S+)\s+([\s\S]+)/i
export const KILL_RE = /^(?:kill session:|kill:|\/kill)(?!\s*(?:!|--cascade)?(?:\s*\+(?:d|destroy))?\s*$)\s*(.+)/i
export const LIST_RE = /^(?:\/sessions|list sessions)\s*$/i
export const RESTART_RE = /^(?:\/restart|restart daemon|restart)(?:\s+\+(?:fast|force))*\s*$/i
export const HEALTH_RE = /^(?:\/health|health|status)\s*$/i
export const RECONNECT_RE = /^(?:\/reconnect|reconnect)\s*$/i
export const COMMANDS_RE = /^(?:\/commands|commands|list commands|show commands|\/help|help)\s*$/i
export const THREAD_KILL_RE = /^(?:kill|\/kill)(!|\s+--cascade)?(?:\s*\+(d|destroy))?\s*$/i
export const DESTROY_RE = /^(?:destroy|\/destroy)\s*$/i
export const KILL_REVIEW_RE = /^(?:kill review|kill review_v2)\s*$/i
/**
 * A message that starts with a protocol word but is prose, not the command:
 * "review the timeout path too", "reviewer should…". The command form is the
 * word, then counts, `+modifiers` and `model:` aliases, then a colon or the
 * end (`review`, `review 3`, `review +op: x`, `review opus: x`).
 */
export function isProtocolProse(content: string): boolean {
  return /^\/?(?:review|build|delegate|spike)/i.test(content)
    && !/^\/?(?:review|build|delegate!?|spike)(?:_v2)?(?:\s+(?:\d+|\+[\w-]+!?|[^\s:+]+(?=:)))*\s*(?::|$)/i.test(content)
}
export const USAGE_RE = /^(?:\/usage|usage)\s*$/i
export const FORK_RE = /^(?:fork|\/fork)(?::\s*([\s\S]+))?$/i
export const FORKS_RE = /^(?:forks|\/forks)\s*$/i
// A model alias never starts with `+`: `review +op: topic` is a modifier, then the topic.
export const REVIEW_RE = /^(?:\/review_v2|review_v2|\/review|review)\s*(?:([^\s+]\S*?):\s+)?(\d+)?\s*(?:([^\s+]\S*?):\s+)?([\s\S]+)?$/i
export const BUILD_RE = /^(?:\/build_v2|build_v2|\/build|build)\s*(?:(\S+?):\s+)?(\d+)?\s*(?:(\S+?):\s+)?([\s\S]+)?$/i

/** A model the sender put in the topic instead of before the colon, so the command would run the default model with the alias as part of the topic. Returns the hint to send, or undefined for a topic that merely starts with a word that is also an alias ("opus is slow"). Refused: an alias then a count (`fable 3 topic`), an alias then a spaced dash (`fable - topic`), or a versioned alias such as `fable-5-2` (the form that is easy to type in place of `fable-5-2:`; a task that opens by naming a versioned model is refused too, and is retyped). The separator is a space or tab, so a list or number on the alias's next line is not read as one. */
export function misplacedModelHint(command: 'review' | 'build', topic: string, isSessionName: (word: string) => boolean = () => false): string | undefined {
  const counted = topic.match(/^(\S+)[ \t]+(\d+)(?=\s|$)/)
  const known = (w: string) => resolveAnyEngineAlias(w)
  if (counted && known(counted[1])) {
    return `_Model syntax: \`/${command} ${counted[2]} ${counted[1]}: topic\` or \`/${command} ${counted[1]}: ${counted[2]} topic\`_`
  }
  const lead = topic.match(/^(\S+)([ \t]+[-\u2013\u2014](?=\s))?/)
  if (lead && known(lead[1]) && (lead[2] || lead[1].includes('-'))) {
    return `_Model syntax: \`${command} ${lead[1].toLowerCase()}: topic\`_`
  }
  // A model one slip off (`neom`) is no alias, so the line would run the default model with the word in the topic and say nothing. Only where a
  // model name would stand: a count, a spaced dash or a `+modifier` follows it. Prose that opens with such a word (`tera of data…`) goes on.
  const slip = topic.match(/^([a-z][a-z-]*)[ \t]+((?:\d+|[-\u2013\u2014]|\+[\w-]+!?)(?=\s|$)[\s\S]*)$/i)
  if (slip && !isSessionName(slip[1].toLowerCase())) {
    const alias = nearAlias(slip[1])
    // The dash that stood where the model's colon belongs goes, after any `+modifiers`: `neom +op - x` → `neon: +op x`.
    const rest = slip[2].replace(/^((?:\+[\w-]+!?\s+)*)[-\u2013\u2014]\s+/, '$1')
    if (alias) return `_Did you mean \`${command} ${alias}: ${rest}\`? Nothing started. To ${command} it as typed, put another word before \`${slip[1]}\`._`
  }
  return undefined
}

/** Whether `a` is one slip from `b`: a letter added, dropped or changed, or two neighbouring letters swapped. */
const oneSlipFrom = (a: string, b: string): boolean => {
  if (Math.abs(a.length - b.length) > 1) return false
  if (a.length === b.length) {
    const at = [...a].flatMap((c, i) => (c === b[i] ? [] : [i]))
    return at.length === 1 || (at.length === 2 && at[1] === at[0] + 1 && a[at[0]] === b[at[1]] && a[at[1]] === b[at[0]])
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a]
  return [...long].some((_, i) => long.slice(0, i) + long.slice(i + 1) === short)
}

/**
 * The alias a word is one slip from, if any. A word of three letters or fewer never matches, nor does an alias of three or fewer count: a short
 * word needs an exact alias. An exact alias is no slip. Alone, it knows no session name or word position (misplacedModelHint sets those).
 */
export function nearAlias(word: string): string | undefined {
  const w = word.toLowerCase()
  if (w.length < 4 || ENGINE_ALIAS_KEYS.includes(w)) return undefined
  return ENGINE_ALIAS_KEYS.find(k => k.length >= 4 && oneSlipFrom(w, k))
}

export const LISTEN_RE = /^(listen|unlisten)\s*$/i
export const PAUSE_RE = /^(pause|unpause)\s*$/i
export const KEYS_RE = /^(?:\/keys|keys)\s+([\s\S]+)/i

// Map lowercase → canonical tmux key name (tmux is case-sensitive)
export const TMUX_KEY_MAP = new Map<string, string>()
for (const k of [
  'Enter', 'Escape', 'Tab', 'BTab', 'Space', 'BSpace', 'Delete', 'DC',
  'Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown',
  'PPage', 'NPage', 'IC',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
  'C-a', 'C-b', 'C-c', 'C-d', 'C-e', 'C-f', 'C-g', 'C-h', 'C-i', 'C-j',
  'C-k', 'C-l', 'C-m', 'C-n', 'C-o', 'C-p', 'C-q', 'C-r', 'C-s', 'C-t',
  'C-u', 'C-v', 'C-w', 'C-x', 'C-y', 'C-z',
]) TMUX_KEY_MAP.set(k.toLowerCase(), k)
// Single characters or recognized key names → raw mode
export function resolveTmuxKey(t: string): string | null {
  if (t.length === 1) return t
  return TMUX_KEY_MAP.get(t.toLowerCase()) ?? null
}


/**
 * `handoff [model][: note]`. The note follows a colon (or a spaced `-`, `–` or `—`), so chat that merely starts with
 * the word ("handoff looks broken?", "handoff-related bug") is never a command. With a note, the
 * word before it must be a known model; otherwise ("handoff status: is it done?") the line is chat.
 */
export function parseHandoffCommand(content: string): { model?: string; note?: string } | null {
  const m = content.match(/^\/?handoff(?:\s+([a-z][\w.-]*))?(?:(?::\s*|\s+[-–—]\s+)([\s\S]*?))?\s*$/i)
  if (!m) return null
  const [, model, rawNote] = m
  if (model && rawNote !== undefined && !resolveAnyEngineAlias(model)) return null
  const note = rawNote?.trim()
  return { ...(model ? { model } : {}), ...(note ? { note } : {}) }
}

/**
 * A line that looks like an attempted `handoff: note` but didn't parse: a separator (`-`, `--`,
 * `–`, `—`, `:`) right after `handoff [word]`, spaced on at least one side. Hyphenated words
 * ("handoff-related") don't count. The line still goes to the session as chat; the requester is
 * told how to write the command, so a lost note is never silent.
 */
export function isHandoffNearMiss(content: string): boolean {
  if (parseHandoffCommand(content)) return false
  return /^\/?handoff(?:\s+[a-z][\w.-]*)?(?:\s+(?:--?|[–—:])|\s*(?:--?|[–—:])\s)/i.test(content)
}

// Typed commands the router matches inline, owned here so the router and the late-command check read one pattern.
export const SPAWN_MOD_RE = /^(?:new session|spawn)\s+((?:\+\w+\s*)+):\s*([\s\S]+)/i
export const TEMPLATES_RE = /^(?:\/templates|templates)\s*$/i
export const PROTOCOLS_RE = /^(?:\/protocols|protocols)\s*$/i
export const HISTORY_RE = /^(?:\/history|history)\s*$/i
export const RECOVER_RE = /^(?:recover|\/recover)(?:\s+(.+))?$/i
export const RESUME_RE = /^(?:resume|\/resume)(?:\s+([\w-]+))?\s*$/i
export const PEEK_RE = /^(?:peek|\/peek|screenshot|\/screenshot)(?:\s+(\S+))?\s*$/i
export const FORK_EPH_RE = /^(?:fork-e|\/fork-e)(?::\s*([\s\S]+))?$/i
export const DELEGATE_QUICK_RE = /^(?:\/delegate!|delegate!)\s*(?:(\S+?):\s+)?(\d+)?\s*(?:(\S+?):\s+)?([\s\S]+)?$/i
export const DELEGATE_RE = /^(?:\/delegate|delegate)\s*(?:(\S+?):\s+)?(\d+)?\s*(?:(\S+?):\s+)?([\s\S]+)?$/i
export const KILL_DELEGATE_RE = /^(?:kill delegate|kill delegated-build)\s*$/i
export const KILL_BUILD_RE = /^(?:kill build|kill build_v2)\s*$/i
export const SPIKE_RE = /^(?:\/spike_v2|spike_v2|\/spike|spike)\s*(?:(\S+?):\s+)?([\s\S]+)?$/i
export const KILL_SPIKE_RE = /^(?:kill spike|kill spike_v2)\s*$/i
export const UNWATCH_RE = /^(?:\/unwatch|unwatch)\s+<?(?:(https:\/\/[^\s|>]+)(?:\|[^>]*)?)>?\s*$/i
export const WATCHES_RE = /^(?:\/watches|watches)\s*$/i
export const PERM_REPLY_RE = /^(allow|deny)\s*$/i
