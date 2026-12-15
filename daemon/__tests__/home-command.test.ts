import { afterEach, describe, expect, test } from 'bun:test'
import { answerHomeRequest, HOME_REFUSAL } from '../../app/home-command.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { HydraConfig } from '../../config/types.js'
import type { HomeRequest } from '../../gateways/gateway.js'
import type { HomeBoard } from '../../shared/home-board.js'

// The suite runs as the discord platform (CHAT_PLATFORM unset).
const config: HydraConfig = {
  operator: 'op', connectors: {}, gateways: {}, slackApps: {}, specialists: {}, places: {}, schedules: {}, rules: [],
  people: { op: { id: 'op', addresses: ['discord:100000000000000001'], roles: [], name: 'op' } },
}

afterEach(() => _setHydraConfigForTesting(undefined))

async function ask(userId: string): Promise<{ answered?: HomeBoard; refused?: string }> {
  const got: { answered?: HomeBoard; refused?: string } = {}
  const req: HomeRequest = {
    userId, channelId: 'C-general', all: false, rows: 10,
    answer: async board => { got.answered = board },
    refuse: async text => { got.refused = text },
  }
  await answerHomeRequest(req)
  return got
}

describe('/home: the operator gets the board, anyone else a refusal', () => {
  test('the operator is answered with the board', async () => {
    _setHydraConfigForTesting(config)
    const got = await ask('100000000000000001')
    expect(got.refused).toBeUndefined()
    expect(got.answered).toMatchObject({ title: 'Active Sessions', sessions: [], more: 0 })
  })

  test('anyone else is refused and shown nothing', async () => {
    _setHydraConfigForTesting(config)
    expect(await ask('100000000000000002')).toEqual({ refused: HOME_REFUSAL })
  })

  test('with no operator in hydra.toml, everyone is refused', async () => {
    _setHydraConfigForTesting({ ...config, operator: undefined } as unknown as HydraConfig)
    expect(await ask('100000000000000001')).toEqual({ refused: HOME_REFUSAL })
  })
})
