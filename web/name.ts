// The name and icon this page shows, both read from the HTML the server sent (withLook in web/build.ts).

import { DEFAULT_WEB_NAME } from '../shared/constants.js'

export const NAME = globalThis.document?.querySelector<HTMLMetaElement>('meta[name=hydra-name]')?.content || DEFAULT_WEB_NAME

/** The app's icon as the page draws it, beside the name and on the settings screen. */
export const ICON = `/icon-192.png${/\?.*$/.exec(globalThis.document?.querySelector('link[rel=apple-touch-icon]')?.getAttribute('href') ?? '')?.[0] ?? ''}`
