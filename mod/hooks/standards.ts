// Standards ([standards.<name>] in hydra.toml): a file of the operator's that a session is shown before it uses the tools it applies to.
// What the mod and the daemon must agree on: how a tool is named, and how the daemon tells the mod which tools they apply to. Pure.
// The daemon imports it through shared/standards.ts; it lives in mod/ because a mod may import nothing outside its folder.

/** The daemon's tool that hands the files out (infra/standards.ts). Only the mod calls it. */
export const STANDARDS_TOOL = 'take_standards'

/** The hash some connectors end a tool's name with, after its server and its own name: `mcp__<server>__<tool>__a1b2c3`. */
const HASH_RE = /^(mcp__.+__.+)__[0-9a-f]{4,}$/

/** Whether `entry` names this tool: its whole name, or its end after a `__`, the connector's hash left out. */
export function namesTool(entry: string, toolName: string): boolean {
  return [toolName, toolName.replace(HASH_RE, '$1')].some(name => name === entry || name.endsWith(`__${entry}`))
}

/**
 * The daemon's description of its tool, led by the tools the standards apply to: the mod reads them there at each call ($.tool.list), so it asks
 * the daemon only about one of those, and a config edit reaches a running session as any changed tool list does.
 */
export const describeReach = (tools: readonly string[], description: string): string => `Applies to ${JSON.stringify(tools)}\n${description}`

/** Whether a standard may apply to this tool. Claude Code hands a mod only the start of a description (300 characters on 2.1.358): a list cut there may name any tool, so the daemon is asked. */
export function mayApply(description: string, toolName: string): boolean {
  const list = /^Applies to (.*)\n/.exec(description)?.[1]
  return list === undefined || (JSON.parse(list) as string[]).some(entry => namesTool(entry, toolName))
}
