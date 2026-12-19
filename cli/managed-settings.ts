/** Claude's managed settings. Only the macOS wizard offers to write them. */
export const MANAGED_SETTINGS_PATH = process.platform === 'linux'
  ? '/etc/claude-code/managed-settings.json'
  : '/Library/Application Support/ClaudeCode/managed-settings.json'

export function channelsEnabled(settings: unknown): boolean {
  return typeof settings === 'object' && settings !== null && (settings as { channelsEnabled?: unknown }).channelsEnabled === true
}
