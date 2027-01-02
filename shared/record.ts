/** `v` as an object whose fields can be read, or undefined: the first look at anything sent or stored. */
export const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined
