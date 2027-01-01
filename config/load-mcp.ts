import { ENV_NAME_RE, HOST_TOKEN_PREFIX, tokenVarRefusal } from '../shared/spawn-env.js'
import { hasPlaceholder, unknownPlaceholders } from './write-confinement.js'
import { type LoadEnv, type McpServer } from './types.js'
import { GATEWAY_DEFAULT_ENVS } from './load-slack.js'
import { ID_RE, type Table, type Readers } from './readers.js'

// Reads [mcp_servers]: the servers a specialist may list. Declared here and nowhere else.
const MCP_TOOL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

export function readMcpServers(doc: Table, r: Readers, env: LoadEnv, envOwner: ReadonlyMap<string, string>) {
  const { error, warn, unknownKeys, table, str, strList, expand } = r
  // --- MCP servers specialists may list ------------------------------------------------------------------------------

  // Declared here and nowhere else: a server is a process that runs as the operator, so only a hand edit of hydra.toml adds one.
  const mcpServers: Record<string, McpServer> = Object.create(null)
  for (const [name, raw] of Object.entries(table(doc.mcp_servers, 'mcp_servers') ?? {})) {
    const path = `mcp_servers.${name}`
    if (!ID_RE.test(name)) { error(path, `"${name}" is not a valid server name: lowercase letters, digits and dashes`); continue }
    const t = table(raw, path)
    if (!t) continue
    unknownKeys(t, ['command', 'token_env', 'tools', 'profile_args', 'profile_env', 'login_command', 'setup_command', 'profile_locks', 'deny_tools'], path)
    const command = str(t, 'command', path)
    if (t.command === undefined) error(`${path}.command`, 'is required: the server\'s executable, pinned (a path or a versioned binary, not `npx -y` latest)')
    else if (command !== undefined && !env.isCommand(expand(command))) error(`${path}.command`, `${expand(command)} is not an executable file or a command on PATH`)
    const tokenEnv: string[] = []
    for (const [i, v] of (strList(t, 'token_env', path) ?? []).entries()) {
      if (!ENV_NAME_RE.test(v)) { error(`${path}.token_env[${i}]`, `"${v}" must name an environment variable, like DD_API_KEY`); continue }
      if (v.startsWith(HOST_TOKEN_PREFIX)) { error(`${path}.token_env[${i}]`, `"${v}" is reserved for remote host tokens (${HOST_TOKEN_PREFIX}*): a server never gets hydra's own tokens`); continue }
      // The gateway's default variables, whichever platform this daemon runs: the daemon holds them for its gateway alone.
      const owned = envOwner.get(v) ?? (GATEWAY_DEFAULT_ENVS.includes(v) ? 'the chat gateway' : undefined)
      if (owned) { error(`${path}.token_env[${i}]`, `"${v}" is the token variable of ${owned}: a server never gets hydra's own tokens`); continue }
      // A variable sessions need cannot be kept from them: the server gets it, and so does every session.
      const needed = tokenVarRefusal(v)
      if (needed) warn(`${path}.token_env[${i}]`, `"${v}" ${needed}, so hydra cannot keep it from sessions: [mcp_servers.${name}] gets it, and so does every session`)
      if (!tokenEnv.includes(v)) tokenEnv.push(v)
    }
    const tools: string[] = []
    for (const [i, v] of (strList(t, 'tools', path) ?? []).entries()) {
      if (!MCP_TOOL_RE.test(v)) { error(`${path}.tools[${i}]`, `"${v}" must be a tool name the server offers, like search_logs (no wildcards)`); continue }
      if (!tools.includes(v)) tools.push(v)
    }
    // How the server takes its own browser profile and download folders, for a `can_only_write_to` specialist that lists it: arguments and variables
    // with {profile_dir} and {download_dir} in them. The declaration is the only place a server is described; nothing here knows a server by name.
    const profileArgs = strList(t, 'profile_args', path)
    const profileEnvRaw = table(t.profile_env, `${path}.profile_env`)
    const profileEnv: Record<string, string> = {}
    const profileText: string[] = [...(profileArgs ?? [])]
    for (const [i, a] of (profileArgs ?? []).entries()) for (const u of unknownPlaceholders(a)) error(`${path}.profile_args[${i}]`, `"${a}" names ${u}; a placeholder is {profile_dir} or {download_dir}`)
    for (const [k, v] of Object.entries(profileEnvRaw ?? {})) {
      if (typeof v !== 'string') { error(`${path}.profile_env.${k}`, 'must be a string'); continue }
      if (!ENV_NAME_RE.test(k)) { error(`${path}.profile_env.${k}`, `"${k}" must be an environment variable name`); continue }
      for (const u of unknownPlaceholders(v)) error(`${path}.profile_env.${k}`, `"${v}" names ${u}; a placeholder is {profile_dir} or {download_dir}`)
      profileEnv[k] = v; profileText.push(v)
    }
    if (profileText.length && !profileText.some(hasPlaceholder)) error(path, 'profile_args and profile_env hold no {profile_dir} or {download_dir}, so the server would never be given its own profile')
    // `hydra specialist browser`: how to open this server's browser on a profile folder for a human to log in, and which lock files say it is open.
    const loginRaw = strList(t, 'login_command', path)
    let loginCommand: string[] | undefined
    if (loginRaw !== undefined) {
      if (loginRaw.length === 0) error(`${path}.login_command`, 'is empty: it is the command that opens the browser, its first element the executable')
      else {
        for (const [i, a] of loginRaw.entries()) for (const u of unknownPlaceholders(a)) error(`${path}.login_command[${i}]`, `"${a}" names ${u}; a placeholder is {profile_dir} or {download_dir}`)
        if (!loginRaw.some(a => a.includes('{profile_dir}'))) error(path, 'login_command holds no {profile_dir}, so it would not open the specialist\'s own profile')
        else if (!env.isCommand(expand(loginRaw[0]))) error(`${path}.login_command[0]`, `${expand(loginRaw[0])} is not an executable file or a command on PATH`)
        else loginCommand = [expand(loginRaw[0]), ...loginRaw.slice(1)]
      }
    }
    // `hydra specialist browser` runs this first: whatever the server needs installed on this machine. No placeholder: it is not about one profile.
    const setupRaw = strList(t, 'setup_command', path)
    let setupCommand: string[] | undefined
    if (setupRaw !== undefined) {
      if (setupRaw.length === 0) error(`${path}.setup_command`, 'is empty: it is the command that installs what the server needs, its first element the executable')
      else if (setupRaw.some(hasPlaceholder)) error(`${path}.setup_command`, 'takes no placeholder: it installs for the machine, not for one specialist\'s profile')
      else if (!env.isCommand(expand(setupRaw[0]))) error(`${path}.setup_command[0]`, `${expand(setupRaw[0])} is not an executable file or a command on PATH`)
      else if (loginRaw === undefined) error(path, 'setup_command runs only as part of `hydra specialist browser`, which needs login_command: declare how to open the browser too')
      else setupCommand = [expand(setupRaw[0]), ...setupRaw.slice(1)]
    }
    const locksRaw = strList(t, 'profile_locks', path)
    const profileLocks: string[] = []
    for (const [i, f] of (locksRaw ?? []).entries()) {
      if (f === '' || f.includes('/') || f === '.' || f === '..') error(`${path}.profile_locks[${i}]`, `"${f}" must be a plain file name inside the profile folder, like SingletonLock`)
      else if (!profileLocks.includes(f)) profileLocks.push(f)
    }
    // Tools of this server a write-confined session may not call (a deny rule, `mcp__<server>__<tool>`): a plain tool name, not a rule or a pattern.
    const denyTools: string[] = []
    for (const [i, n] of (strList(t, 'deny_tools', path) ?? []).entries()) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(n) || n.startsWith('mcp__')) error(`${path}.deny_tools[${i}]`, `"${n}" must be the name of one of the server's tools, like browser_run_code_unsafe`)
      else if (!denyTools.includes(n)) denyTools.push(n)
    }
    if (command !== undefined) mcpServers[name] = { name, command: expand(command), tokenEnv, tools, ...(denyTools.length && { denyTools }), ...(loginCommand && { loginCommand }), ...(setupCommand && { setupCommand }), ...(profileLocks.length && { profileLocks }), ...(profileArgs && { profileArgs }), ...(Object.keys(profileEnv).length && { profileEnv }) }
  }
  return mcpServers
}
