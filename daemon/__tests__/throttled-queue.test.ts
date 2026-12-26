import { describe, test, expect } from 'bun:test'
import { ThrottledQueue } from '../../throttled-queue.js'

const gate = () => {
  let open!: () => void
  const promise = new Promise<void>(r => { open = r })
  return { promise, open }
}

const until = async (cond: () => boolean, timeoutMs = 2000) => {
  for (let waited = 0; waited < timeoutMs && !cond(); waited += 2) await new Promise(r => setTimeout(r, 2))
  expect(cond()).toBe(true)
}

describe('ThrottledQueue', () => {
  test('processes items in FIFO order', async () => {
    const results: string[] = []
    const q = new ThrottledQueue<string>(async (key, value) => {
      results.push(`${key}:${value}`)
    }, 1)

    q.enqueue('a', 'first')
    q.enqueue('b', 'second')
    q.enqueue('c', 'third')

    await until(() => results.length === 3)
    expect(results).toEqual(['a:first', 'b:second', 'c:third'])
  })

  test('coalesces same key — latest value wins', async () => {
    const results: string[] = []
    const started = gate()
    const release = gate()
    const q = new ThrottledQueue<string>(async (key, value) => {
      if (key === 'filler') { started.open(); await release.promise }
      results.push(`${key}:${value}`)
    }, 1)

    q.enqueue('filler', 'busy')
    await started.promise
    q.enqueue('thread-1', 'old name')
    q.enqueue('thread-1', 'new name')
    q.enqueue('thread-1', 'newest name')
    release.open()

    await until(() => results.length === 2)
    expect(results.filter(r => r.startsWith('thread-1'))).toEqual(['thread-1:newest name'])
  })

  test('high priority items drain before normal', async () => {
    const results: string[] = []
    const started = gate()
    const release = gate()
    const q = new ThrottledQueue<string>(async (key, value) => {
      if (key === 'normal-1') { started.open(); await release.promise }
      results.push(`${key}:${value}`)
    }, 1)

    q.enqueue('normal-1', 'desc change', 'normal')
    await started.promise
    q.enqueue('normal-2', 'badge update', 'normal')
    q.enqueue('high-1', 'session killed', 'high')
    release.open()

    await until(() => results.length === 3)
    expect(results[0]).toBe('normal-1:desc change')
    expect(results[1]).toBe('high-1:session killed')
    expect(results[2]).toBe('normal-2:badge update')
  })

  test('high priority preserved even if re-enqueued as normal', async () => {
    const results: string[] = []
    const started = gate()
    const release = gate()
    const q = new ThrottledQueue<string>(async (key, value) => {
      if (key === 'filler') { started.open(); await release.promise }
      results.push(value)
    }, 1)

    q.enqueue('filler', 'filler')
    await started.promise
    // thread-2 is queued first, so only the kept high priority puts thread-1 ahead.
    q.enqueue('thread-2', 'other', 'normal')
    q.enqueue('thread-1', 'killed', 'high')
    q.enqueue('thread-1', 'still killed', 'normal')
    release.open()

    await until(() => results.length === 3)
    expect(results).toEqual(['filler', 'still killed', 'other'])
  })

  test('action errors do not stop the drain', async () => {
    const results: string[] = []
    const q = new ThrottledQueue<string>(async (key, value) => {
      if (key === 'bad') throw new Error('fail')
      results.push(value)
    }, 1, 1)

    q.enqueue('bad', 'will fail')
    q.enqueue('good', 'will succeed')

    await until(() => results.length === 1)
    expect(results).toEqual(['will succeed'])
  })

  test('retries failed actions up to maxRetries', async () => {
    const attempts: number[] = []
    const q = new ThrottledQueue<string>(async () => {
      attempts.push(attempts.length + 1)
      if (attempts.length <= 2) throw new Error('fail')
    }, 1, 3)

    q.enqueue('flaky', 'value')
    await until(() => attempts.length === 3)
    expect(attempts.length).toBe(3)
  })

  test('retry preserves original priority', async () => {
    const order: string[] = []
    const started = gate()
    const release = gate()
    let failOnce = true
    const q = new ThrottledQueue<string>(async (key) => {
      if (key === 'blocker') { started.open(); await release.promise }
      if (key === 'death' && failOnce) { failOnce = false; throw new Error('transient') }
      order.push(key)
    }, 1, 2)

    q.enqueue('blocker', 'busy')
    await started.promise
    q.enqueue('death', 'killed', 'high')
    q.enqueue('badge', 'review badge', 'normal')
    release.open()

    await until(() => order.length === 3)
    const deathIdx = order.indexOf('death')
    const badgeIdx = order.indexOf('badge')
    expect(deathIdx).toBeLessThan(badgeIdx)
  })

  test('fresh enqueue supersedes pending retry', async () => {
    const delivered: string[] = []
    const failedOnce = gate()
    let held = false
    const releaseNew = gate()
    const q = new ThrottledQueue<string>(async (_key, value) => {
      if (value === 'old') {
        if (!held) { held = true; failedOnce.open() }
        await releaseNew.promise
        throw new Error('fail')
      }
      delivered.push(value)
    }, 1, 3)

    q.enqueue('k', 'old')
    await failedOnce.promise
    // 'old' is in flight and will fail for retry — supersede it before it finishes
    q.enqueue('k', 'new')
    releaseNew.open()
    await until(() => delivered.length === 1)
    expect(delivered).toEqual(['new'])
  })

  test('retry counter resets on fresh enqueue', async () => {
    let callCount = 0
    const q = new ThrottledQueue<string>(async (_key, value) => {
      callCount++
      if (value === 'old') throw new Error('fail')
    }, 1, 2)

    q.enqueue('k', 'old')
    await until(() => callCount === 2)
    await new Promise(r => setTimeout(r, 20))
    const afterRetries = callCount
    q.enqueue('k', 'new')
    await until(() => callCount === 3)
    expect(afterRetries).toBe(2)
    expect(callCount).toBe(3)
  })

  test('coalescing across drain cycles', async () => {
    const results: string[] = []
    const started = gate()
    const q = new ThrottledQueue<string>(async (_key, value) => {
      if (value === 'v1') started.open()
      results.push(value)
    }, 20)

    q.enqueue('t1', 'v1')
    await started.promise
    q.enqueue('t1', 'v2')

    await until(() => results.length === 2)
    expect(results).toContain('v1')
    expect(results).toContain('v2')
    expect(results.length).toBe(2)
  })
})
