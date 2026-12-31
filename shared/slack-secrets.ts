/** Replace any known secret (or Slack token prefix) in text printed to the user, alerted or logged. */
export function redactSlackSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const s of secrets) if (s) out = out.replaceAll(s, '[redacted]')
  return out.replace(/\b(?:xox[a-z](?:\.[a-z0-9]+)?|xapp)-[A-Za-z0-9._-]+/g, '[redacted]')
}
