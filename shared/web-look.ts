// The name's and icon's limits, the built-in icons, and an icon address that changes when the icon does, so a browser that kept the old one asks again.

export const NAME_MAX = 30
/** Bytes of PNG the server takes. */
export const ICON_MAX = 512 * 1024

/** The icons hydra comes with, one folder each in brand/icons/. */
export const BUILT_IN_ICONS = ['minimal', 'engraved', 'sculptural'] as const
export type BuiltInIcon = typeof BUILT_IN_ICONS[number]
export const DEFAULT_ICON: BuiltInIcon = 'minimal'
export const isBuiltInIcon = (v: unknown): v is BuiltInIcon => (BUILT_IN_ICONS as readonly unknown[]).includes(v)
/** Where the page finds a built-in icon to show as a choice, whichever is in use. */
export const choicePath = (icon: BuiltInIcon): string => `/icons/${icon}.png`

export const versioned = (path: string, iconVersion: string): string => iconVersion ? `${path}?v=${iconVersion}` : path
