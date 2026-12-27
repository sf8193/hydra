// What this page calls its hydra: the name the server put in the page (withLook in web/build.ts), else "hydra".

import { DEFAULT_WEB_NAME } from '../shared/constants.js'

export const NAME = globalThis.document?.querySelector<HTMLMetaElement>('meta[name=hydra-name]')?.content || DEFAULT_WEB_NAME
