// The browser tab's icon: hydra's mark (favicon.png), with a dot while a session needs the operator. The installed app's icon is not this one.

const SIZE = 64

export function tabIcon(dot: boolean): void {
  // WebKit reads a page's icon once, as it loads (startIconLoading), so a dot drawn later never shows; and a pinned tab has been seen to lose its
  // icon for a letter. Its link is left as the page came.
  if (navigator.vendor.startsWith('Apple')) return
  // The page's own HTML names it (build.ts).
  const link = document.querySelector<HTMLLinkElement>('link[rel=icon]')!
  link.dataset.dot = String(dot)
  if (!dot) { link.href = '/favicon.png'; return }
  const icon = new Image()
  icon.onload = () => {
    // A later call has the say.
    if (link.dataset.dot !== 'true') return
    const canvas = Object.assign(document.createElement('canvas'), { width: SIZE, height: SIZE })
    const pen = canvas.getContext('2d')!
    pen.drawImage(icon, 0, 0, SIZE, SIZE)
    // As painted: the canvas refuses the theme's own words for it, `light-dark(...)`.
    const paint = document.body.appendChild(document.createElement('i'))
    paint.style.color = 'var(--status-needs-you)'
    pen.fillStyle = getComputedStyle(paint).color
    paint.remove()
    pen.arc(SIZE * 0.75, SIZE * 0.25, SIZE * 0.25, 0, 2 * Math.PI)
    pen.fill()
    link.href = canvas.toDataURL()
  }
  icon.src = '/favicon.png'
}
