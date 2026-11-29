import { describe, expect, it } from 'vitest'
import { progressNotifier } from '../src/gui'

describe('progressNotifier', () => {
  it('fires once per 10% step and not at the end', () => {
    const fired: number[] = []
    const step = progressNotifier(done => fired.push(done))
    for (let done = 1; done <= 45; done++) {
      step(done, 45)
    }
    expect(fired).toEqual([5, 9, 14, 18, 23, 27, 32, 36, 41])
  })

  it('with few items, fires for every item but the last', () => {
    const fired: number[] = []
    const step = progressNotifier(done => fired.push(done))
    step(1, 3)
    step(2, 3)
    step(3, 3)
    expect(fired).toEqual([1, 2])
  })
})
