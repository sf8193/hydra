// One owner per dangerous primitive: CI fails when one appears outside the files allowed to
// use it (Sep 28, 2026: a raw `tmux kill-server` killed every live session). Lexical, not proof.
//   bun scripts/check-owners.ts
// Adding a file to an allowlist claims it owns that primitive — say why in the PR.
// Rule 2 names git's delete verbs only; rmSync of a worktree or `git update-ref -d` are not covered.

import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { fileURLToPath } from 'url'

type Rule = {
  name: string
  // Matched against the normalized text (see normalize): quotes/brackets/commas/parens are spaces,
  // `//` comments are gone, and consecutive lines are joined, so wrapped calls still match.
  // When `codeOnly` is true, matched line-by-line against comment- and string-stripped code instead
  // (preserving template `${...}` expressions) so English prose in strings never triggers false positives.
  pattern: RegExp
  codeOnly?: boolean
  allowed: string[]
  // Optional per-file match ceilings so adding a new call site fails even inside a sanctioned file.
  max?: Record<string, number>
  skipLine?: (normalizedLine: string) => boolean
  okAt?: (flat: string, index: number) => boolean   // a match that is fine in context
  tests: boolean   // does the rule also apply to test files?
  ts: boolean      // .ts only (true) or every scanned file type (false)
  why: string
}

// The tmux commands that take a `-t` and that hydra runs or might, with their short names (`man tmux`), and the programs whose own `-t` must not be taken for one.
const NOT_TARGETING = 'ssh SSH_BIN gh docker attach new-session new'.split(' ')
const TMUX_TARGETING = new RegExp(`(?<![\\w./-])(?:${[...NOT_TARGETING, ...`
  attach-session has-session has kill-session rename-session rename lock-session locks switch-client switchc detach-client detach list-clients
  lsc refresh-client refresh suspend-client suspendc list-windows lsw select-window selectw kill-window killw move-window movew swap-window
  swapw link-window linkw unlink-window unlinkw new-window neww rename-window renamew split-window splitw respawn-window respawnw resize-window
  resizew rotate-window rotatew last-window next-window previous-window select-layout selectl next-layout previous-layout list-panes lsp
  select-pane selectp kill-pane killp move-pane movep swap-pane swapp join-pane joinp break-pane breakp capture-pane capturep pipe-pane pipep
  respawn-pane respawnp resize-pane resizep last-pane lastp display-panes displayp display-message display display-popup popup display-menu
  menu choose-tree choose-client choose-buffer clear-history clearhist clock-mode set-option set set-window-option setw show-options show
  show-window-options showw set-environment setenv show-environment showenv set-hook show-hooks send-keys send send-prefix paste-buffer pasteb
  copy-mode if-shell run-shell
`.trim().split(/\s+/)].join('|')})(?![\\w./-])`, 'g')

export const RULES: Rule[] = [
  {
    name: 'tmux kill-server without -S',
    // Fine only if a -S sits between the nearest preceding tmux token (tmux, tmuxBin, …) and
    // kill-server — hydra has no semicolons, so "the same statement" means "this tmux call".
    pattern: /\bkill-server\b/g,
    okAt: (flat, i) => {
      const before = flat.slice(Math.max(0, i - 200), i)
      const calls = [...before.matchAll(/(?:^|\s)tmux\w*(?=\s)/g)]
      const call = calls.length ? before.slice(calls.at(-1)!.index!) : before.slice(-60)
      return /(?:^|\s)-S\s/.test(call)
    },
    allowed: [], tests: true, ts: false,
    why: 'address a server only by exact socket (-S): a missing TMUX_TMPDIR dir silently targets the real server',
  },
  {
    name: 'git branch delete / worktree remove|prune',
    pattern: /\bgit\b[^;]{0,60}?\b(?:branch\b[^;]{0,40}?(?:\s-[dD]|--delete)\b|worktree\s+(?:remove|prune)\b)/g,
    allowed: ['infra/worktree-manager.ts'], tests: false, ts: false,
    why: 'deleting work goes through workAtRisk in worktree-manager',
  },
  {
    name: 'raw tmux liveness (tmuxSessionState, tmuxLiveness)',
    pattern: /\btmux(?:SessionState|Liveness)\b/g,
    skipLine: l => /^import\b/.test(l) || /\bfunction tmux(?:SessionState|Liveness)\b/.test(l),
    // New code asks occupancy() (session-reachability.ts, rules in occupancy.ts), or hosts.of(info).view().liveness(): the host
    // call is the sanctioned reader, so the pattern does not match it.
    // For a Codex session tmux is only an anchor: hosts.of(info).view().liveness() says whether the anchor window is there, while
    // occupancy() (and CodexEngineAdapter.liveness) say whether the app-server is connected; ask occupancy() for "is the session usable".
    // sessions/registry.ts restores records at load, before a host can be asked.
    allowed: ['infra/tmux.ts', 'infra/host/local-host.ts', 'sessions/registry.ts'],
    tests: false, ts: true,
    why: 'liveness is occupancy() (sessions/occupancy.ts; the adapter decides) or hosts.of(info).view().liveness()',
  },
  {
    name: 'raw vitalsSnapshot outside the host',
    pattern: /\bvitalsSnapshot\b/g,
    skipLine: l => /^import\b/.test(l) || /\bfunction vitalsSnapshot\b/.test(l),
    allowed: ['infra/vitals-snapshot.ts', 'infra/host/local-host.ts'],
    tests: false, ts: true,
    why: 'read the machine through hosts.local.snapshot() (or the session\'s host): the reading belongs to the host; it is not yet on a shared host interface',
  },
  {
    name: 'raw capture-pane outside the host',
    pattern: /\bcapture-pane\b/g,
    // A pane's text is read with hosts.of(...).screen(), so a host other than this one answers the same question.
    // Two engine reads stay raw, pinned by count so no new one enters: the pane footer behind `usage` (claude-engine, codex), and
    // codex's display-message + capture-pane cursor read. `usage` is sync because formatContextPercent is, and that is read by many sync paths.
    // cli/ is its own process, not the daemon.
    allowed: ['infra/host/local-host.ts', 'cli/lifecycle.ts'],
    max: { 'engines/claude-engine.ts': 1, 'engines/codex-engine-adapter.ts': 2 },
    tests: false, ts: true,
    why: "read a pane through hosts.of(...).screen(), not another capture-pane exec site",
  },
  {
    name: 'raw pane write outside the host',
    pattern: /\b(?:send-keys|load-buffer|paste-buffer|set-buffer)\b/g,
    // Keys and pasted text reach a pane with hosts.of(...).interact(), so a host other than this one does the same write.
    // infra/tmux.ts only names send-keys as a call that still acts during the hold.
    allowed: ['infra/host/local-host.ts', 'infra/tmux.ts'],
    tests: false, ts: true,
    why: 'write to a pane through hosts.of(...).interact(), not another tmux exec site',
  },
  {
    name: 'raw tmux session create or kill outside the host',
    pattern: /(?<![\w/.-])(?:tmuxCreateSession|tmuxNewSession|kill-session|new-session)(?![\w-])/g,
    // A session is created with hosts.of(...).start() and ended with .stop(), so a host other than this one does the same.
    // The sites left are synchronous callers that cannot await a host (a count includes the import line):
    // - engines/codex-engine-adapter.ts (2): surface() creates the anchor container (launch reaches it through surface()); the engine interface answers synchronously, so a Codex session is not yet created through the host
    // - sessions/run-store.ts (1): keepGuest inside the registry's synchronous boot load (#1189 rewrites it)
    // The CLI helper and the recovery script are their own processes.
    allowed: ['infra/tmux.ts', 'infra/tmux-session.ts', 'infra/host/local-host.ts', 'cli/helpers.ts', 'cli/peek.ts', 'scripts/check-codex-recovery.ts'],
    max: { 'engines/codex-engine-adapter.ts': 2, 'sessions/run-store.ts': 1 },
    tests: false, ts: true,
    why: 'create and end a session with hosts.of(...).start()/stop(), not another tmux exec site',
  },
  {
    name: 'worktree-manager functions outside the host',
    pattern: /\b(?:createWorktree|destroyWorktree|removeAdoptedWorktree|cleanScratchWorktrees|reattachWorktree|linkedWorktreeAt|checkUnpushedCommits|adoptedKeepReason|processCwds)\b/g,
    // A worktree op runs through hosts.of(...).worktree({ kind }), so a host other than this one acts on its own disk.
    allowed: ['infra/worktree-manager.ts', 'infra/host/local-host.ts'],
    tests: false, ts: true,
    why: 'run worktree operations through hosts.of(...).worktree(), not the manager function',
  },
  {
    name: 'inbox/spill/confinement file helpers outside the host',
    pattern: /\b(?:writeInboxFile|discardInboxFiles|prepareConfinedInbox|spillIfLong|snapshotConfinedFiles)\b/g,
    // Files are saved and read with hosts.of(...).put()/pull(), so a session's files are checked and kept on its own host, with the same refusals as here.
    // Each helper stays in its own file (infra/confined-inbox.ts, infra/quiet-send.ts, engines/write-confinement.ts) and the host calls it; tests may use them directly.
    allowed: ['infra/confined-inbox.ts', 'infra/quiet-send.ts', 'engines/write-confinement.ts', 'infra/host/local-host.ts'],
    tests: false, ts: true,
    why: 'save or read a session\'s files through hosts.of(...).put()/pull(), not the helper',
  },
  {
    name: 'host tasks (askFork subprocess, cutConversation, dropCut, detectPrUrl, runPreHandoffHook, preHandoffTask) outside the host',
    pattern: /\b(?:runFork|cutConversation|dropCut|detectPrUrl|runPreHandoffHook|preHandoffTask)\b/g,
    // The fork, the PR lookup and the pre-handoff check are run with hosts.of(...).runTask({ kind }), so a session's own machine runs them.
    // Each stays in its own file (infra/claude-fork.ts, infra/detect-pr.ts, infra/hooks.ts) and the host calls it; tests may use them directly.
    // No skipLine: an import line counts, so an aliased import is caught.
    allowed: ['infra/claude-fork.ts', 'infra/detect-pr.ts', 'infra/hooks.ts', 'infra/host/local-host.ts'],
    tests: false, ts: true,
    why: 'run the fork, the PR lookup and the pre-handoff check through hosts.of(...).runTask(), not the function',
  },
  {
    name: 'tmux has-session outside infra/tmux.ts',
    pattern: /\bhas-session\b/g,
    // The daemon asks whether a session exists only through infra/tmux.ts (tmuxSessionState and its readers),
    // so a slow tmux reads the same everywhere. The CLI files and the recovery script are their own processes.
    allowed: ['infra/tmux.ts', 'cli/helpers.ts', 'scripts/check-codex-recovery.ts'],
    tests: false, ts: true,
    why: 'ask hosts.of(info).view().liveness() or occupancy(), not has-session',
  },
  {
    name: 'raw tmux kill-session|window|pane exec',
    pattern: /\btmux\b[^;]{0,40}?\b(?:kill-session|kill-window|kill-pane)\b/g,
    allowed: ['infra/tmux.ts', 'cli/helpers.ts', 'cli/peek.ts', 'scripts/check-codex-recovery.ts'],
    tests: false, ts: true,
    why: "kill through tmuxSync or the adapter's stop, not another exec site",
  },
  {
    name: 'raw sync tmux exec',
    pattern: /\b(?:execFileSync|execSync|spawnSync)\s+tmux\b/g,
    // The daemon runs tmux synchronously only through tmuxSync (infra/tmux.ts): killed at its timeout, so a hung
    // server can't hold the loop. Session creation has its own owner, tmuxNewSession (infra/tmux-session.ts), which bounds
    // itself. The CLI files and the recovery script are their own processes; test-setup kills the suite's server.
    allowed: [
      'infra/tmux.ts', 'cli/helpers.ts', 'cli/peek.ts', 'cli/lifecycle.ts', 'cli/hydra.ts',
      'scripts/check-codex-recovery.ts', 'test-setup.ts',
    ],
    tests: false, ts: true,
    why: 'run tmux through tmuxSync in infra/tmux.ts (bounded, SIGKILL), not a raw sync exec',
  },
  {
    name: 'tmux target by a bare name',
    // Each `-t` (and a `-s` that names a window or pane to take) whose nearest command before it is a tmux one, by its full or its
    // short name. It must be followed by exactTarget(...), a name that says it holds one (exact..., paneId), or a literal `=name:`.
    // Not seen: a `-t` joined to other flags (`-pt`; shell's own `-lt` looks the same), one more than 200 characters after its command, or after a command held in a variable; a target joined into the
    // same string or variable as its `-t`; a name `exact...` that lies; and `attach -t`, which is how hydra writes the command it
    // prints for a person to type (code that runs it says attach-session). Tests are out of scope: they run on a private server.
    pattern: /(?<=\s)-[ts]\s(?!(?:\$ )?(?:shq )?(?:(?:\w+\.)*(?:exact\w*|paneId)\b|=(?:\$ )?[^ ]+ ?:))/g,
    okAt: (flat, i) => {
      const command = [...flat.slice(Math.max(0, i - 200), i).matchAll(TMUX_TARGETING)].at(-1)?.[0]
      if (!command || NOT_TARGETING.includes(command)) return true
      return flat[i + 1] === 's' && !/^(?:link|move|swap|join|break)/.test(command)
    },
    allowed: [], tests: false, ts: false,
    why: 'wrap the target in exactTarget() (infra/tmux-target.ts): tmux takes a bare name for any session that starts with it',
  },
  {
    name: 'raw ssh spawn',
    // Normalized text drops quotes and brackets, so spawn('ssh', [...]), exec('ssh host ...'), Bun.spawn(['ssh', ...]), execa('ssh'), spawn('/usr/bin/ssh') and
    // the `$` template form ($`ssh host ls`, read `$ ssh`) all match. What it cannot see: ssh named through a variable (const bin = 'ssh'; spawn(bin, ...)) and a
    // command computed at run time. Remote hosts connect outbound over WSS (`WsHostHub` / `hydra host connect`); `hydra attach` builds argv via `infra/host/ssh-argv.ts`.
    pattern: /(?:\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|execa|execaSync)|\$)\s+(?:\/\S*\/)?ssh\b/g,
    allowed: [],
    tests: false, ts: true,
    why: 'remote hosts use WSS (infra/host/ws-host.ts); ssh is only for interactive `hydra attach` (infra/host/ssh-argv.ts)',
  },
  {
    name: 'raw gateway.send() outside safeSend',
    pattern: /\bgateway(?:\s*[!?]?\s*\.send|\s+as\s+\w+\s*\.send)\b/g,
    // infra/util.ts owns safeSend. Every other file below is pinned to its exact sanctioned count so no new raw send can enter
    // and removals tighten the cap. Lexical (aliases like `const { send } = gateway` aren't tracked); `gateway.sendDM` is out of scope (user IDs, not threads):
    // - app/bridge-dispatch.ts (2): MCP reply and loud send_to_thread (both wrap raw gateway.send in retrySend and propagate errors/IDs)
    // - app/rolling-notes.ts (1): the notes' one-message post, in retrySend, whose message id the rolling edit needs (safeSend chunks and swallows errors)
    // - app/lifecycle/spawn-stages.ts (1): thread anchor creation must throw on failure and return anchor.id
    // - connectors/slack/runtime.ts (1): bindNotice catches failure to fall back to toOperatorDm
    // - app/reply-guard.ts (1): defaultDeps.gatewaySend seam for screenshot fallback on throw
    // - app/home-actions.ts (2): Slack Home spawn errors sent to Slack userId (U..., not a thread ID)
    allowed: ['infra/util.ts'],
    max: {
      'app/bridge-dispatch.ts': 2,
      'app/rolling-notes.ts': 1,
      'app/lifecycle/spawn-stages.ts': 1,
      'connectors/slack/runtime.ts': 1,
      'app/reply-guard.ts': 1,
      'app/home-actions.ts': 2,
    },
    tests: false, ts: true,
    why: 'send through safeSend (infra/util.ts) so messages are chunked, shaped, address-checked and logged',
  },
  {
    name: 'explicit `any` in production code',
    // Standalone `any` type keyword in comment/string/regex-stripped code, excluding property access
    // (single `.any`, while allowing `...any[]`), variable declarations (`const/let/var any`),
    // object/param keys (`any:` unless in a conditional/ternary `? any :`), calls (`any(`),
    // optional chaining (`any?`), and identifier prefixes/suffixes.
    pattern: /(?<=\?\s*)any(?![\w$])|(?<![\w$]|\b(?:const|let|var)\s+)(?:(?<!\.)|(?<=\.\.\.))any(?![\w$]|\s*[:(?])/g,
    codeOnly: true,
    // Zero explicit `any` allowed anywhere in production TypeScript files.
    allowed: [],
    max: {},
    tests: false, ts: true,
    why: 'type the boundary or narrow `unknown` instead of introducing `any`',
  },
]

const isTest = (path: string) => /(^|\/)__tests__\//.test(path) || /\.test\.ts$/.test(path)

const REGEX_PREV_CHAR = new Set('(,=: [!&|?{};+-*%<>~^'.split(''))
const REGEX_PREV_KEYWORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'throw', 'yield', 'await', 'new', 'delete', 'void', 'else'])

function startsRegex(out: string): boolean {
  let j = out.length - 1
  while (j >= 0 && /\s/.test(out[j])) j--
  if (j < 0) return true
  const ch = out[j]
  if (ch === '!' && /[\w$)\]]/.test(out[j - 1] ?? '')) return false  // `x! / 2`: a non-null assertion, then a division
  if (REGEX_PREV_CHAR.has(ch)) return true
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let k = j
    while (k >= 0 && /[A-Za-z0-9_$]/.test(out[k])) k--
    return REGEX_PREV_KEYWORDS.has(out.slice(k + 1, j + 1))
  }
  return false
}

/**
 * Blank comments (`//`, `/* ... *\/`), string literals (single, double, and template
 * chunks outside `${...}`), and regex literals, preserving newlines and `${...}` code
 * so line numbers stay exact and expressions inside template interpolations are still checked.
 */
export function stripCommentsAndStrings(src: string): string {
  let out = ''
  let i = 0
  const n = src.length
  const tplDepths: number[] = []
  let braceDepth = 0

  const scanTemplateChunk = (): void => {
    while (i < n) {
      if (src[i] === '\\') {
        out += src[i + 1] === '\n' ? ' \n' : '  '
        i += 2
        continue
      }
      if (src[i] === '`') {
        out += ' '
        i++
        return
      }
      if (src[i] === '$' && src[i + 1] === '{') {
        out += '${'
        i += 2
        tplDepths.push(braceDepth)
        braceDepth++
        return
      }
      out += src[i] === '\n' ? '\n' : ' '
      i++
    }
  }

  while (i < n) {
    const c = src[i]
    const next = src[i + 1]
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i++ }
    } else if (c === '/' && next === '*') {
      out += '  '; i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' '
        i++
      }
      if (i < n) { out += '  '; i += 2 }
    } else if (c === '/' && startsRegex(out)) {
      out += ' '; i++
      let inClass = false
      while (i < n && src[i] !== '\n') {
        if (src[i] === '\\') { out += '  '; i += 2; continue }
        if (src[i] === '[') { inClass = true; out += ' '; i++; continue }
        if (src[i] === ']') { inClass = false; out += ' '; i++; continue }
        if (src[i] === '/' && !inClass) { out += ' '; i++; break }
        out += ' '; i++
      }
    } else if (c === "'" || c === '"') {
      const q = c
      out += ' '; i++
      while (i < n && src[i] !== q) {
        if (src[i] === '\\') {
          out += src[i + 1] === '\n' ? ' \n' : '  '
          i += 2
          continue
        }
        out += src[i] === '\n' ? '\n' : ' '
        i++
      }
      if (i < n) { out += ' '; i++ }
    } else if (c === '`') {
      out += ' '; i++
      scanTemplateChunk()
    } else if (c === '{') {
      braceDepth++; out += c; i++
    } else if (c === '}') {
      braceDepth--
      if (tplDepths.length > 0 && tplDepths[tplDepths.length - 1] === braceDepth) {
        tplDepths.pop()
        out += '}'; i++
        scanTemplateChunk()
      } else {
        out += c; i++
      }
    } else {
      out += c; i++
    }
  }
  return out
}

// One line per source line (so offsets map back), each with tokens separated by single spaces.
export function normalize(text: string): { flat: string; lines: string[]; lineAt: (offset: number) => number } {
  // Strip // and /* ... */ comments in one left-to-right pass (anchored to start-of-line/whitespace so URLs and string globs like 'a/**/*.ts' stay intact), keeping newlines for line numbers.
  const noComments = text.replace(/(^|\s)(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)/gm, (m, pre: string) => pre + m.slice(pre.length).replace(/[^\n]/g, ' '))
  const lines = noComments.split('\n').map(l => l.replace(/['"`,()[\]{}]/g, ' ').replace(/\s+/g, ' ').trim())
  const starts: number[] = []
  let flat = ''
  for (const l of lines) { starts.push(flat.length); flat += l + ' ' }
  return { flat, lines, lineAt: off => { let i = 0; while (i + 1 < starts.length && starts[i + 1] <= off) i++; return i + 1 } }
}

export function violations(files: Array<{ path: string; text: string }>, rules: readonly Rule[] = RULES): string[] {
  const out: string[] = []
  for (const { path, text } of files) {
    if (path === 'scripts/check-owners.ts' || path === 'daemon/__tests__/check-owners.test.ts') continue // its own fixtures
    const { flat, lines, lineAt } = normalize(text)
    const raw = text.split('\n')
    let codeLines: string[] | undefined
    for (const r of rules) {
      if (r.allowed.includes(path) || (!r.tests && isTest(path)) || (r.ts && !/\.tsx?$/.test(path))) continue
      let hitLines: number[]
      if (r.codeOnly) {
        codeLines ??= stripCommentsAndStrings(text).split('\n')
        hitLines = []
        for (let idx = 0; idx < codeLines.length; idx++) {
          const line = codeLines[idx]
          if (r.skipLine?.(line)) continue
          r.pattern.lastIndex = 0
          for (const _ of line.matchAll(r.pattern)) hitLines.push(idx + 1)
        }
      } else {
        hitLines = [...new Set([...flat.matchAll(r.pattern)].filter(m => !r.okAt?.(flat, m.index!)).map(m => lineAt(m.index!)).filter(n => !r.skipLine?.(lines[n - 1])))]
      }
      const limit = r.max?.[path]
      if (limit !== undefined) {
        if (hitLines.length > limit) {
          out.push(`${path}: ${hitLines.length} occurrences of ${r.name} (max ${limit}, lines ${hitLines.join(', ')}) — ${r.why}`)
        } else if (hitLines.length < limit) {
          out.push(`${path}: ${hitLines.length} occurrences of ${r.name} (cap is ${limit} — lower the cap in scripts/check-owners.ts to ${hitLines.length})`)
        }
        continue
      }
      for (const n of hitLines) out.push(`${path}:${n}: ${r.name} — ${r.why}\n    ${raw[n - 1]?.trim()}`)
    }
  }
  return out
}

if (import.meta.main) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k]
  const cwd = fileURLToPath(new URL('../', import.meta.url))
  const paths = execFileSync('git', ['ls-files', '*.ts', '*.tsx', '*.sh', '*.yml', '*.json'], { cwd, env, encoding: 'utf8' }).split('\n').filter(Boolean)
  const found = violations(paths.map(path => ({ path, text: readFileSync(join(cwd, path), 'utf8') })))
  if (found.length) {
    console.error(`check-owners: ${found.length} violation(s)\n${found.join('\n')}`)
    process.exit(1)
  }
}
