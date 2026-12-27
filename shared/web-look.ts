// The name's and icon's limits, and an icon address that changes when the icon does, so a browser that kept the old one asks again.

export const NAME_MAX = 30
/** Bytes of PNG the server takes. */
export const ICON_MAX = 512 * 1024

export const versioned = (path: string, iconVersion: string): string => iconVersion ? `${path}?v=${iconVersion}` : path
