// The gateway keeps one button handler: binding a second feature's directly would silently replace the first (#1043 review).
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'fs'
import { join, relative } from 'path'
import { bindButtonClicks, BUTTON_HANDLERS } from '../../app/button-clicks.js'
import { permissionClick } from '../../app/permission.js'
import { configProposalClick } from '../../app/config-proposals.js'
import type { ButtonClick } from '../../gateways/gateway.js'

test('every click is offered to every feature that has buttons: tool permissions and hydra.toml proposals both', () => {
  expect(BUTTON_HANDLERS).toEqual([permissionClick, configProposalClick])
  let slot: ((c: ButtonClick) => void) | undefined
  const seen: string[] = []
  bindButtonClicks({ onButtonClick: (h: (c: ButtonClick) => void) => { slot = h } } as never, [c => seen.push(`a ${c.customId}`), c => seen.push(`b ${c.customId}`)])
  slot!({ customId: 'perm:allow:abcde' } as ButtonClick)
  slot!({ customId: 'cfgprop:approve:0123456789' } as ButtonClick)
  expect(seen).toEqual(['a perm:allow:abcde', 'b perm:allow:abcde', 'a cfgprop:approve:0123456789', 'b cfgprop:approve:0123456789'])
})

test('only app/button-clicks.ts binds the gateway slot', () => {
  const root = join(import.meta.dir, '..', '..')
  const skip = new Set(['node_modules', '.git', '__tests__', 'gateways', 'mod', 'mods.local'])
  const callers: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (skip.has(name)) continue
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (name.endsWith('.ts') && /\.onButtonClick\(/.test(readFileSync(path, 'utf8'))) callers.push(relative(root, path))
    }
  }
  walk(root)
  expect(callers).toEqual(['app/button-clicks.ts'])
})
