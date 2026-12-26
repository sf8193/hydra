import * as discord from 'discord.js'
import { expect, test } from 'bun:test'
import { DiscordGateway } from '../discord.js'

type FetchOpts = { force?: boolean } | undefined

// A discord.js client whose cache still holds the thread: an unforced fetch answers from it, a forced one asks Discord (`asked`).
function gatewayWhereDiscordAnswers(err: unknown, cached = true) {
  const gw = Object.create(DiscordGateway.prototype) as DiscordGateway
  const calls: FetchOpts[] = []
  ;(gw as any).conn = { discord, client: {
    channels: {
      fetch: async (_id: string, opts?: FetchOpts) => {
        calls.push(opts)
        if (!opts?.force && cached) return { id: '1' }
        if (err) throw err
        return { id: '1' }
      },
    },
  } }
  return { gw, calls }
}

const unknownChannel = () => Object.assign(new Error('Unknown Channel'), { code: 10003 })

test('only Unknown Channel (10003) means the thread is gone', async () => {
  expect(await gatewayWhereDiscordAnswers(unknownChannel()).gw.threadExists('1')).toBe(false)
})

test('a thread the cache still holds but Discord has deleted is gone', async () => {
  const { gw, calls } = gatewayWhereDiscordAnswers(unknownChannel(), true)
  expect(await gw.threadExists('1')).toBe(false)
  expect(calls).toEqual([{ force: true }])
})

test('a live thread or any other failure counts as present', async () => {
  expect(await gatewayWhereDiscordAnswers(null).gw.threadExists('1')).toBe(true)
  expect(await gatewayWhereDiscordAnswers(Object.assign(new Error('Missing Access'), { code: 50001 })).gw.threadExists('1')).toBe(true)
})

test('a failure that is not Discord\'s definitive answer is not proof the thread is gone', async () => {
  expect(await gatewayWhereDiscordAnswers(new Error('fetch failed')).gw.threadExists('1')).toBe(true)
  expect(await gatewayWhereDiscordAnswers(new Error('thread not found in cache')).gw.threadExists('1')).toBe(true)
})
