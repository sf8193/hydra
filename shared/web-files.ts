// What the page and the server both know of a chat's files.

/** The only kinds shown in the page. Everything else is a download, whatever it says it is. */
const IMAGES: Readonly<Record<string, string>> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
export const imageType = (path: string): string | undefined => {
  const ext = /\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase()
  return ext && Object.hasOwn(IMAGES, ext) ? IMAGES[ext] : undefined
}

/** A file's name as its sender knew it: the inbox puts a stamp and a random part before it (infra/confined-inbox.ts). */
export const fileName = (path: string): string => path.slice(path.lastIndexOf('/') + 1).replace(/^\d{13}-[0-9a-f]{8}-/, '')

export const MAX_FILES = 10
