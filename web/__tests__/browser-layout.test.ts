// Deterministic geometry and alignment checks across all 6 web screens on phone (390x844) and desktop (1440x900).
import { expect, test } from 'bun:test'
import { UI_VIEWPORTS } from '../../scripts/web-browser.js'
import { UI_SCREENS } from '../../scripts/web-fake.js'
import { describeBrowser } from './browser-harness.js'

const GEOMETRY_CHECK = `(() => {
  const visible = el => {
    if (!el || el.closest('[hidden], .vh')) return false
    const cs = getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  const issues = []

  // 1. Zero horizontal overflow on document and main scroll container.
  if (document.documentElement.scrollWidth > window.innerWidth + 1) {
    issues.push(\`doc overflow: \${document.documentElement.scrollWidth} > \${window.innerWidth}\`)
  }
  for (const sel of ['.page', '.msgs', '.deck', '.main']) {
    const el = document.querySelector(sel)
    if (el && visible(el) && el.scrollWidth > el.clientWidth + 1) {
      issues.push(\`\${sel} overflow: \${el.scrollWidth} > \${el.clientWidth}\`)
    }
  }

  // 2. Direct text nodes inside visible .btn elements are vertically centered within 3 px.
  for (const btn of document.querySelectorAll('.btn')) {
    if (!visible(btn)) continue
    const br = btn.getBoundingClientRect()
    const bMid = br.top + br.height / 2
    for (const node of btn.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      const tr = range.getBoundingClientRect()
      if (tr.width === 0 || tr.height === 0) continue
      const tMid = tr.top + tr.height / 2
      const dy = Math.abs(tMid - bMid)
      if (dy > 3) {
        issues.push(\`btn off-center (\${dy.toFixed(1)}px): \${btn.tagName} "\${btn.textContent.trim().slice(0, 30)}"\`)
      }
    }
  }

  // 3. No overlapping visible controls inside horizontal control rows.
  for (const row of document.querySelectorAll('.line2, .rest, .bar, .top, .acts')) {
    if (!visible(row)) continue
    const controls = [...row.querySelectorAll('button, a, label.btn, input:not([type=file]), select')].filter(visible)
    for (let i = 0; i < controls.length; i++) {
      for (let j = i + 1; j < controls.length; j++) {
        const a = controls[i], b = controls[j]
        if (a.contains(b) || b.contains(a)) continue
        const ar = a.getBoundingClientRect(), br = b.getBoundingClientRect()
        const ox = Math.min(ar.right, br.right) - Math.max(ar.left, br.left)
        const oy = Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top)
        if (ox > 1 && oy > 1) {
          issues.push(\`overlap in .\${row.className.split(' ')[0]}: "\${a.textContent?.trim() || a.tagName}" vs "\${b.textContent?.trim() || b.tagName}" (\${ox.toFixed(1)}x\${oy.toFixed(1)})\`)
        }
      }
    }
  }

  return issues
})()`

const SETTINGS_CHECK = `((isPhone, expectIcon) => {
  const issues = []
  const iconRow = document.querySelector('.settings .icon-row')
  const nameRow = document.querySelector('.settings .name-row')
  if (!iconRow) issues.push('missing .settings .icon-row')
  if (!nameRow) return [...issues, 'missing .settings .name-row']
  if (iconRow && nameRow.getBoundingClientRect().bottom > iconRow.getBoundingClientRect().top) issues.push('name-row is not above icon-row')
  const midY = el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 }
  if (iconRow) {
    const img = iconRow.querySelector('img.app-icon')
    const pick = [...iconRow.querySelectorAll('button.btn')].find(b => b.textContent === 'Upload image')
    if (expectIcon && !img) issues.push('missing .settings .app-icon')
    if (!pick) issues.push('missing Upload image in .settings .icon-row')
    if (img) {
      if (!(img.complete && img.naturalWidth > 0)) issues.push('icon image did not load')
      if (getComputedStyle(img).borderRadius === '0px') issues.push('icon border-radius is 0px')
      // Level with the icons, or wholly below them where the machine's font leaves no room beside them.
      const below = pick && pick.getBoundingClientRect().top >= iconRow.querySelector('.icons').getBoundingClientRect().bottom
      if (pick && !below && Math.abs(midY(img) - midY(pick)) > 6) issues.push('icon-row misaligned')
    }
  }
  const input = nameRow.querySelector('input')
  const save = nameRow.querySelector('button')
  if (!input || !save) return [...issues, 'missing input/save in .settings .name-row']
  if (Math.abs(midY(input) - midY(save)) > 6) issues.push('name-row misaligned')
  const look = document.querySelector('.settings select[aria-label=Look]')
  if (!look) {
    issues.push('missing .settings select[aria-label=Look]')
  } else if (Math.abs(save.getBoundingClientRect().right - look.getBoundingClientRect().right) > 1) {
    issues.push('name-row Save right edge does not match Look select')
  }
  const selects = [...document.querySelectorAll('.settings select')]
  if (selects.length < 2) issues.push('missing a .settings select')
  for (const select of selects) {
    const own = getComputedStyle(select), arrow = getComputedStyle(select.parentElement, '::after')
    const left = parseFloat(own.borderLeftWidth) + parseFloat(own.paddingLeft)
    if (own.appearance !== 'none' || arrow.content === 'none' || getComputedStyle(select.parentElement).position === 'static' || Math.abs(parseFloat(arrow.right) - left) > 1) issues.push('select arrow inset differs from its text: ' + select.getAttribute('aria-label'))
  }
  if (isPhone) {
    for (const btn of document.querySelectorAll('.settings .btn, .settings .icon-btn')) {
      const r = btn.getBoundingClientRect()
      if (r.width > 0 && r.height > 0 && r.height < 44) {
        issues.push(\`phone .settings target too short (\${r.height.toFixed(1)}px): \${btn.textContent?.trim() || btn.className}\`)
      }
    }
  }
  return issues
})`

describeBrowser('layout geometry invariants across all screens', (h) => {
  const { cdp, js, until, frames, make } = h

  // Guards: horizontal overflow, off-center .btn/<label> text, overlapping row controls, Settings Name/icon mislayout, and sub-44px phone targets.
  for (const vp of UI_VIEWPORTS) {
    test(`holds geometry invariants on all 6 screens at ${vp.name} (${vp.width}x${vp.height})`, async () => {
      await cdp('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile })
      const failures: string[] = []
      for (const screen of UI_SCREENS) {
        await js(`location.hash = ${JSON.stringify(screen.hash)}`)
        await until(screen.ready)
        await js(`document.fonts.ready`)
        await frames(3)
        for (const issue of await js(GEOMETRY_CHECK) as string[]) failures.push(`${screen.name} (${vp.name}): ${issue}`)
        if (screen.name === 'settings') {
          await until(`document.querySelector('.settings img.app-icon')?.complete`)
          for (const issue of await js(`${SETTINGS_CHECK}(${vp.mobile}, true)`) as string[]) failures.push(`settings (${vp.name}): ${issue}`)
        }
        if (screen.name === 'turn' && vp.mobile) {
          const short = await js(`[...document.querySelectorAll('.turn .rest button')].filter(b => b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().height < 44).map(b => [b.textContent?.trim(), b.getBoundingClientRect().height])`) as [string, number][]
          for (const [label, height] of short) failures.push(`turn (phone): .rest button too short (${height.toFixed(1)}px): ${label}`)
        }
      }
      expect(failures).toEqual([])
    }, 30_000)
  }

  // Guards: a check that passes or fails by the width of the machine's font, as the button just fits beside the icons on some and not on others.
  test('takes Upload image beside the icons or below them on a phone, and nowhere between', async () => {
    const phone = UI_VIEWPORTS.find(vp => vp.mobile)!
    await cdp('Emulation.setDeviceMetricsOverride', { width: phone.width, height: phone.height, deviceScaleFactor: 1, mobile: true })
    await js(`location.hash = '#/settings'`)
    await until(`document.querySelector('.settings .icons img.app-icon')?.complete`)
    // Room for the button in any font, then room for the three icons alone. `moved`: how far the button is pushed out of its place.
    const seen = (width: number, moved = 0) => js(`(() => {
      const row = document.querySelector('.settings .icon-row'), pick = [...row.querySelectorAll('button.btn')].find(b => b.textContent === 'Upload image')
      row.style.width = '${width}px'; pick.style.transform = 'translateY(${moved}px)'
      try { return [pick.getBoundingClientRect().left >= row.querySelector('.icons').getBoundingClientRect().right ? 'beside' : 'below', ...${SETTINGS_CHECK}(true, true)] } finally { row.style.width = pick.style.transform = '' }
    })()`)
    expect(await seen(600)).toEqual(['beside'])
    expect(await seen(230)).toEqual(['below'])
    expect(await seen(600, 20)).toEqual(['beside', 'icon-row misaligned'])
    expect(await seen(230, -30)).toEqual(['below', 'icon-row misaligned'])
  }, 20_000)

  // Guards: .away-head wrapping, clipping, overlapping, or sub-44px Got it/link targets on phone.
  test('keeps Since you left heading and Got it inline without overlap on phone and desktop', async () => {
    await make('away')
    try {
      for (const vp of UI_VIEWPORTS) {
        await cdp('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile })
        await js(`location.hash = '#/home'`)
        await until(`!!document.querySelector('.away .away-head button')`)
        await js(`document.fonts.ready`)
        await frames(3)
        const issues = await js(`(() => {
          const out = []
          const head = document.querySelector('.away-head')
          const h2 = head.querySelector('h2')
          const btn = head.querySelector('button')
          const hr = h2.getBoundingClientRect(), br = btn.getBoundingClientRect()
          if (Math.abs((hr.top + hr.height / 2) - (br.top + br.height / 2)) > 6) out.push('away-head misaligned')
          if (hr.right > br.left + 1) out.push('away-head overlap')
          if (${vp.mobile}) {
            if (br.height < 44) out.push('Got it < 44px')
            for (const el of document.querySelectorAll('.away li button, .away li a')) {
              const r = el.getBoundingClientRect()
              if (r.height < 44 || r.width < 44) out.push('away item < 44px: ' + el.textContent)
            }
          }
          return out
        })()`) as string[]
        expect([...await js(GEOMETRY_CHECK) as string[], ...issues]).toEqual([])
      }
    } finally {
      await make('forget')
    }
  }, 20_000)

  // Guards: .btn flex centering leaking into left-aligned decision-card labels or clipping the start of overflowing .pin action labels.
  test('keeps decision-card labels left-aligned and collapsed pin buttons ellipsized from the start on phone', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    await make('card?thread=web-otter')
    try {
      await js(`location.hash = '#/s/web-otter'`)
      await until(`document.querySelectorAll('.card .acts .btn').length >= 2`)
      await frames(3)
      const cardOffsets = await js(`[...document.querySelectorAll('.card .acts .btn')].map(b => {
        const span = b.querySelector('span:not(.pick):not(.vh)')
        return Math.round(span.getBoundingClientRect().left - b.getBoundingClientRect().left)
      })`) as number[]
      expect(Math.abs(cardOffsets[1]! - cardOffsets[0]!)).toBeLessThanOrEqual(2)

      // Verify a long non-card .pin .acts .btn keeps display:block and does not clip its start off the left edge.
      const pinProbe = await js(`(() => {
        const pin = document.querySelector('.pin')
        const acts = document.createElement('div')
        acts.className = 'acts'
        const btn = document.createElement('button')
        btn.className = 'btn'
        btn.style.maxWidth = '80px'
        btn.textContent = 'A very long pinned action label that overflows'
        acts.append(btn)
        pin.append(acts)
        const cs = getComputedStyle(btn)
        const display = cs.display
        const textOverflow = cs.textOverflow
        const range = document.createRange()
        range.selectNodeContents(btn.firstChild)
        const clippedStart = range.getBoundingClientRect().left < btn.getBoundingClientRect().left - 1
        acts.remove()
        return { display, textOverflow, clippedStart }
      })()`) as { display: string; textOverflow: string; clippedStart: boolean }
      expect(pinProbe).toEqual({ display: 'block', textOverflow: 'ellipsis', clippedStart: false })

      // Verify .pin .merge .acts .btn keeps flex: 1 0 auto (not overridden by collapsed .pin rule).
      const mergeFlex = await js(`(() => {
        const pin = document.querySelector('.pin')
        const merge = document.createElement('div')
        merge.className = 'merge'
        merge.innerHTML = '<div class="acts"><button class="btn">Merge #212</button></div>'
        pin.append(merge)
        const cs = getComputedStyle(merge.querySelector('.btn'))
        const res = { flexGrow: cs.flexGrow, flexShrink: cs.flexShrink, flexBasis: cs.flexBasis }
        merge.remove()
        return res
      })()`) as { flexGrow: string; flexShrink: string; flexBasis: string }
      expect(mergeFlex).toEqual({ flexGrow: '1', flexShrink: '0', flexBasis: 'auto' })
    } finally {
      await make('answered?id=otter')
    }
  }, 20_000)
})
