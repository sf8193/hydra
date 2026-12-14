// A client for the local chat (gateways/local-server.ts): act as any user from a terminal or an agent. Plain-text output with ids.
//   bun scripts/local-chat.ts [--port <n>] channels [--as <user>]
//   bun scripts/local-chat.ts send --as <user> --to <conversation> <text...>
//   bun scripts/local-chat.ts send --as <user> --thread-on <message id> <text...>     reply in the thread on a message (opened if none)
//   bun scripts/local-chat.ts read --in <conversation> [--as <user>] [--since <cursor>] [--wait <seconds>]
//   bun scripts/local-chat.ts click --as <user> <message id> <button id>
//   bun scripts/local-chat.ts react --as <user> <message id> <emoji>
// A conversation is c:<channel> (or just <channel>), dm (your own DM), dm:<user>, or a thread t:<n>. The port is --port, else LOCAL_CHAT_PORT, else the default.
// `read` prints a cursor: pass it back as --since to see only what changed after (new messages, and edits such as cleared buttons).

import { localChatPort } from '../shared/gateways/local.js'

type Msg = {
  id: string; in: string; rev: number; authorId: string; text: string; createdAt: string; buttons: Array<{ id: string; label: string }>
  edited: boolean; deleted: boolean; pinned: boolean; reactions: Record<string, string[]>; replyTo: string | null; threadId: string | null; files: string[]
}
type Conv = { id: string; kind: string; name: string; parentId: string | null }

const USAGE = 'usage: local-chat.ts [--port <n>] channels [--as <user>] | send --as <user> (--to <conversation> | --thread-on <message id>) <text> | read --in <conversation> [--as <user>] [--since <cursor>] [--wait <s>] | click --as <user> <message id> <button id> | react --as <user> <message id> <emoji>'

function parse(argv: string[]): { flags: Map<string, string>; rest: string[] } {
  const flags = new Map<string, string>()
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const v = argv[i + 1]
      if (v === undefined) throw new Error(`${argv[i]} needs a value`)
      flags.set(argv[i].slice(2), v)
      i++
    } else rest.push(argv[i])
  }
  return { flags, rest }
}

/** `general` → `c:general`; `dm` → the user's own DM. */
const conversation = (to: string, as?: string): string =>
  to === 'dm' && as ? `dm:${as}` : /^(c|t|dm):/.test(to) ? to : `c:${to}`

function show(m: Msg): string {
  const lines = [`[${m.id}] ${m.authorId}${m.replyTo ? ` (reply to ${m.replyTo})` : ''}${m.edited ? ' (edited)' : ''}${m.deleted ? ' (deleted)' : ''}: ${m.text}`]
  if (m.buttons.length) lines.push(`    buttons: ${m.buttons.map(b => `[${b.id}] ${b.label}`).join('  ')}`)
  const reacts = Object.entries(m.reactions).map(([e, who]) => `${e} ${who.join(',')}`)
  if (reacts.length) lines.push(`    reactions: ${reacts.join('  ')}`)
  if (m.threadId) lines.push(`    thread: ${m.threadId}`)
  if (m.files.length) lines.push(`    files: ${m.files.join(', ')}`)
  return lines.join('\n')
}

async function main(argv: string[]): Promise<number> {
  const { flags, rest } = parse(argv)
  const port = flags.has('port') ? localChatPort(flags.get('port')) : localChatPort(process.env.LOCAL_CHAT_PORT)
  if (port === undefined) throw new Error('the port must be a number 1-65535')
  const base = `http://127.0.0.1:${port}`
  const call = async <T>(path: string, body?: object): Promise<T> => {
    const res = await fetch(`${base}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined)
    const out = await res.json() as T & { error?: string }
    if (!res.ok) throw new Error(out.error ?? `HTTP ${res.status}`)
    return out
  }
  const as = flags.get('as')
  const need = (name: string): string => {
    const v = flags.get(name)
    if (!v) throw new Error(`--${name} is required\n${USAGE}`)
    return v
  }
  const [cmd, ...args] = rest
  if (cmd === 'channels') {
    const { conversations } = await call<{ conversations: Conv[] }>(`/conversations${as ? `?as=${encodeURIComponent(as)}` : ''}`)
    for (const c of conversations) console.log(`${c.id}  ${c.kind}  ${c.name}${c.parentId ? `  (in ${c.parentId})` : ''}`)
    return 0
  }
  if (cmd === 'send') {
    const user = need('as')
    const text = args.join(' ')
    const where = flags.has('thread-on') ? { thread_on: flags.get('thread-on') } : { to: conversation(need('to'), user) }
    const r = await call<{ id: string; in: string; cursor: number }>('/messages', { as: user, text, ...where })
    console.log(`sent ${r.id} in ${r.in} (cursor ${r.cursor})`)
    return 0
  }
  if (cmd === 'read') {
    const q = new URLSearchParams({ in: conversation(need('in'), as), since: flags.get('since') ?? '0', wait: flags.get('wait') ?? '0', ...(as && { as }) })
    const r = await call<{ messages: Msg[]; cursor: number }>(`/messages?${q}`)
    for (const m of r.messages) console.log(show(m))
    console.log(`cursor ${r.cursor}`)
    return 0
  }
  if (cmd === 'click' && args.length === 2) {
    await call('/click', { as: need('as'), message: args[0], button: args[1] })
    console.log(`clicked ${args[1]} on ${args[0]}`)
    return 0
  }
  if (cmd === 'react' && args.length === 2) {
    await call('/react', { as: need('as'), message: args[0], emoji: args[1] })
    console.log(`reacted ${args[1]} on ${args[0]}`)
    return 0
  }
  console.error(USAGE)
  return 64
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(code => process.exit(code), err => { console.error(`error: ${err instanceof Error ? err.message : err}`); process.exit(1) })
}
