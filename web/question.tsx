// What a chat's session needs of the operator, above the message box. It is answered by typing.

import { useLayoutEffect, useRef, useState } from 'preact/hooks'

/** On a phone each question folds to two lines (layout.css). Its caller keys it by the questions, so new ones start folded. */
export function Question({ asks, stuck }: { asks: string[]; stuck: boolean }) {
  const [full, setFull] = useState(false)
  /** Folding cut some words, so there is something to unfold. */
  const [long, setLong] = useState(false)
  const box = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (full) return
    const measure = () => setLong([...box.current!.querySelectorAll('h2')].some(h => h.scrollHeight > h.clientHeight + 1))
    measure()
    const resized = new ResizeObserver(measure)
    resized.observe(box.current!)
    return () => resized.disconnect()
  }, [full])
  return <section ref={box} class={`ask pin${long ? ' long' : ''}${full ? ' full' : ''}`} data-s={stuck ? 'stuck' : 'you'} aria-label="Needs you">
    <div>{asks.map(a => <h2>{a}</h2>)}</div>
    <div class="acts"><button class="btn unfold" aria-expanded={full} onClick={() => setFull(!full)}>{full ? 'Show less' : 'Read and answer'}</button></div>
  </section>
}
