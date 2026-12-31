// The name and icon this page shows, both read from the HTML the server sent (withLook in web/build.ts).

import { DEFAULT_WEB_NAME } from '../shared/constants.js'

export const NAME = globalThis.document?.querySelector<HTMLMetaElement>('meta[name=hydra-name]')?.content || DEFAULT_WEB_NAME

/** The app's icon as the page draws it, beside the name and on the settings screen. The worker keeps this one for when hydra is down (sw.js). */
export const ICON = globalThis.document?.querySelector<HTMLMetaElement>('meta[name=hydra-icon]')?.content
