/** Claude's managed-settings file (macOS), where `channelsEnabled` must be true on Team/Enterprise plans. */
export const MANAGED_SETTINGS_PATH = '/Library/Application Support/ClaudeCode/managed-settings.json'

export function channelsEnabled(settings: unknown): boolean {
  return typeof settings === 'object' && settings !== null && (settings as { channelsEnabled?: unknown }).channelsEnabled === true
}
