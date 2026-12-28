import { expect, test } from 'bun:test'
import { clearResolvedAlerts } from '../alerts.js'

// Guards: an open app taking down a banner still waited on, or another hydra's, or acting on a list a later board has overtaken.
test('only this hydra\'s answered banners are closed', async () => {
  const closed: string[] = []
  let latest = true, overtake = true
  const shown = ['hydra:Home:web-1', 'hydra:Home:web-2', 'hydra:Work:web-2', 'hydra::web-2', ''].map(tag => ({ tag, close: () => closed.push(tag) }))
  const was = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { getRegistration: async () => ({ getNotifications: async () => { await 0; latest = latest && !overtake; return shown } }) } })
  try {
    await clearResolvedAlerts('Home', [], () => latest)
    latest = true, overtake = false
    await clearResolvedAlerts('Home', ['web-1'], () => latest)
    expect(closed).toEqual(['hydra:Home:web-2'])
  } finally {
    if (was) Object.defineProperty(navigator, 'serviceWorker', was)
    else delete (navigator as { serviceWorker?: unknown }).serviceWorker
  }
})
