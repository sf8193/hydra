// An image the operator picked, made the square PNG the app icon and the tab's are served as: the middle square, scaled to 512 px (smaller when it would be too large to keep).

import { ICON_MAX } from '../shared/web-look.js'

// Smaller than 256 px an installed icon looks blurry, so the fallback stops there.
const SIZES = [512, 256]

/** The PNG as base64. A file the browser cannot draw is refused. */
export async function squareIcon(file: Blob): Promise<string> {
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    await new Promise<void>((done, fail) => { image.onload = () => done(); image.onerror = () => fail(new Error('That file is not an image this browser can open.')); image.src = url })
    const side = Math.min(image.naturalWidth, image.naturalHeight)
    if (!side) throw new Error('That image has no size.')
    let png = ''
    for (const size of SIZES) {
      const canvas = Object.assign(document.createElement('canvas'), { width: size, height: size })
      canvas.getContext('2d')!.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, size, size)
      png = canvas.toDataURL('image/png').split(',')[1]!
      if (png.length * 0.75 <= ICON_MAX) break
    }
    return png
  } finally { URL.revokeObjectURL(url) }
}
