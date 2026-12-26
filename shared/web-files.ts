// What the page and the server both know of a chat's files.

/** The only kinds shown in the page. Everything else is a download, whatever it says it is. */
const IMAGES: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
export const imageType = (path: string): string | undefined => {
  const ext = /\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase()
  return ext && Object.hasOwn(IMAGES, ext) ? IMAGES[ext] : undefined
}

export const MAX_FILES = 10
/** Where a file for a session not started yet is sent, in a chat's place. */
export const NEW_CHAT = 'new'
