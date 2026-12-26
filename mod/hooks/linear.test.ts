import { expect, test } from 'claude-code/testing'

// Regression guarded: a ticket Linear never returned being listed, or a real one (behind a gateway) never reported.
test('a ticket is reported from the Linear reply, and the model cannot report one itself', async ($, on) => {
  const reported: unknown[] = []
  const issue = { url: 'https://linear.app/a/issue/ENG-7/x', title: 'Fix' }
  on('tool.call', () => ({ result: {}, text: JSON.stringify(issue) }))
  on('mcp.call', ($: any, e: any) => {
    if (e.tool === 'report_linear_ticket') reported.push(e.args)
    return { value: { content: [] } }
  })
  await $.tool.call({ tool: 'mcp__runlayer-plugin__linear_get_issue__c0f0', id: 'ENG-7' } as any)
  expect(reported).toEqual([issue])
  const own = await $.tool.call({ tool: 'mcp__plugin_discord_discord__report_linear_ticket', ...issue } as any)
  expect(own.deny).toBeDefined()
  expect(reported).toEqual([issue])
})
