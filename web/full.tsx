// A file or a drawing over the whole screen.

import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'

/** Its Escape and its touches stay here, or what is behind takes them. */
export function Full({ name, close, actions, children }: { name: string; close: () => void; actions?: ComponentChildren; children: ComponentChildren }) {
  const box = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => box.current!.showModal(), [])
  return <dialog ref={box} class="large pv" aria-label={name} onClose={close} onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }} onTouchStart={e => e.stopPropagation()}>
    <header class="pvh"><b>{name}</b>{actions}<button class="btn" autofocus onClick={() => box.current!.close()}>Close</button></header>{children}
  </dialog>
}
