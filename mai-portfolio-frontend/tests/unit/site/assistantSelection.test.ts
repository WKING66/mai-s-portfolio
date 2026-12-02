import { describe, expect, it } from 'vitest'
import {
  ASSISTANT_SELECTION_EXCLUDED,
  ASSISTANT_SELECTION_SCOPE,
  computeSelectionToolsPosition,
  isEligibleSelectionElement,
} from '../../../app/utils/site/assistantSelection'

function fakeElement(matchedSelectors: readonly string[]) {
  return {
    closest(selector: string) {
      const candidates = selector.split(',').map((item) => item.trim())
      return candidates.some((candidate) => matchedSelectors.includes(candidate)) ? {} : null
    },
  }
}

describe('划词容器匹配与排除规则', () => {
  it('允许首页、公开内容页和聊天记录容器内的选区，并排除交互控件', () => {
    expect(ASSISTANT_SELECTION_SCOPE).toContain('[data-home-content]')
    expect(ASSISTANT_SELECTION_SCOPE).toContain('[data-assistant-content]')
    expect(ASSISTANT_SELECTION_SCOPE).toContain('.assistant-log')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('button')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('input')
    expect(ASSISTANT_SELECTION_EXCLUDED).toContain('textarea')

    expect(isEligibleSelectionElement(null)).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['[data-home-content]']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['[data-assistant-content]']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['.assistant-log']))).toBe(true)
    expect(isEligibleSelectionElement(fakeElement(['main']))).toBe(false)
    expect(isEligibleSelectionElement(fakeElement(['[data-assistant-content]', 'button']))).toBe(
      false,
    )
    expect(isEligibleSelectionElement(fakeElement(['[data-assistant-content]', 'input']))).toBe(
      false,
    )
    expect(isEligibleSelectionElement(fakeElement(['.assistant-log', 'textarea']))).toBe(false)
    expect(
      isEligibleSelectionElement(
        fakeElement(['[data-assistant-content]', '[contenteditable="true"]']),
      ),
    ).toBe(false)
  })
})

describe('划词工具栏视口自适应定位', () => {
  const viewport = { width: 1280, height: 800 }
  const toolbar = { width: 240, height: 44 }

  it('视口中部选区默认落在选区下方并与左缘对齐', () => {
    expect(
      computeSelectionToolsPosition(
        { left: 200, right: 360, top: 300, bottom: 324, width: 160, height: 24 },
        viewport,
        toolbar,
      ),
    ).toEqual({
      x: 200,
      y: 332,
      placement: 'bottom',
    })
  })

  it('靠近视口底部时自动翻转到选区上方，避免遮挡所选正文', () => {
    expect(
      computeSelectionToolsPosition(
        { left: 200, right: 360, top: 740, bottom: 764, width: 160, height: 24 },
        viewport,
        toolbar,
      ),
    ).toEqual({
      x: 200,
      y: 688,
      placement: 'top',
    })
  })

  it('靠近视口右缘或右下角时同时翻转横向与纵向并钳制在边距内', () => {
    expect(
      computeSelectionToolsPosition(
        { left: 1120, right: 1260, top: 750, bottom: 774, width: 140, height: 24 },
        viewport,
        toolbar,
      ),
    ).toEqual({
      x: 1020,
      y: 698,
      placement: 'top',
    })
  })

  it('左缘越界与超长跨屏选区都会安全钳制在视口内', () => {
    expect(
      computeSelectionToolsPosition(
        { left: -40, right: 120, top: 200, bottom: 220, width: 160, height: 20 },
        viewport,
        toolbar,
      ),
    ).toEqual({
      x: 8,
      y: 228,
      placement: 'bottom',
    })

    const tallResult = computeSelectionToolsPosition(
      { left: 100, right: 400, top: 10, bottom: 790, width: 300, height: 780 },
      viewport,
      toolbar,
    )
    expect(tallResult).not.toBeNull()
    expect(tallResult!.y).toBeGreaterThanOrEqual(8)
    expect(tallResult!.y + toolbar.height).toBeLessThanOrEqual(viewport.height - 8)
  })

  it('空选区或完全滚出视口时返回 null 以隐藏工具栏', () => {
    expect(
      computeSelectionToolsPosition(
        { left: 100, right: 100, top: 100, bottom: 100, width: 0, height: 0 },
        viewport,
        toolbar,
      ),
    ).toBeNull()
    expect(
      computeSelectionToolsPosition(
        { left: 100, right: 200, top: -50, bottom: -10, width: 100, height: 40 },
        viewport,
        toolbar,
      ),
    ).toBeNull()
    expect(
      computeSelectionToolsPosition(
        { left: 100, right: 200, top: 820, bottom: 860, width: 100, height: 40 },
        viewport,
        toolbar,
      ),
    ).toBeNull()
  })
})
