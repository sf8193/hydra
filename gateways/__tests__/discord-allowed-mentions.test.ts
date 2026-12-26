import { expect, test } from 'bun:test'
import { MessagePayload } from 'discord.js'
import { join } from 'path'
import { DISCORD_ALLOWED_MENTIONS, DiscordGateway } from '../discord.js'

test('Discord sends ping users and the replied-to author, never @everyone, @here or roles', async () => {
  expect(DISCORD_ALLOWED_MENTIONS).toEqual({ parse: ['users'], repliedUser: true })
  // Set on the client, so it is the default for every send path, not only the ones that pass it.
  const { client } = await (new DiscordGateway({ heartbeatPath: null }) as any).open()
  expect(client.options.allowedMentions).toEqual(DISCORD_ALLOWED_MENTIONS)
  // And it reaches the request body every send builds, in Discord's wire form.
  const body = MessagePayload.create({ client } as any, 'x').resolveBody().body as any
  expect(body.allowed_mentions).toEqual({ parse: ['users'], replied_user: true })
})

// Guards: a static discord.js import added back to infra/config or a Discord helper silently slowing every test file that loads config.
test('loading infra/config leaves discord.js unloaded', () => {
  const cwd = join(import.meta.dir, '../..')
  const r = Bun.spawnSync([process.execPath, '-e', `
    await import('./infra/config.js');
    const hit = Object.keys(require.cache).filter(k => k.includes('node_modules/discord.js'));
    if (hit.length) { console.error(hit.join('\\n')); process.exit(1); }
  `], { cwd, env: { ...process.env, HYDRA_PLATFORM: 'discord', DISCORD_BOT_TOKEN: 'fake' }, stdout: 'pipe', stderr: 'pipe' })
  expect(r.stderr.toString()).toBe('')
  expect(r.exitCode).toBe(0)
})
