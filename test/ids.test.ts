import { describe, expect, it } from 'vitest'
import { parseNotionId, parseNotionIdList, toDashedId } from '../src/notion/ids'

const HEX = '0123456789abcdef0123456789abcdef'
const DASHED = '01234567-89ab-cdef-0123-456789abcdef'

describe('parseNotionId', () => {
  it.each([
    [HEX, DASHED],
    [HEX.toUpperCase(), DASHED],
    [DASHED, DASHED],
    [`https://www.notion.so/${HEX}`, DASHED],
    [`https://www.notion.so/My-Page-${HEX}`, DASHED],
    [`https://www.notion.so/acme/My-Page-${HEX}?pvs=4`, DASHED],
    [`https://www.notion.so/acme/${HEX}?v=fedcba9876543210fedcba9876543210`, DASHED],
    [`https://acme.notion.site/Blog-Post-${HEX}#aaaabbbbccccddddeeeeffff00001111`, DASHED],
    [`https://www.notion.com/acme/${encodeURIComponent('中文 标题')}-${HEX}`, DASHED],
    [`notion.so/Page-${HEX}`, DASHED],
    [`  ${HEX}  `, DASHED],
    [`My-Page-${HEX}`, DASHED]
  ])('%s', (input, expected) => {
    expect(parseNotionId(input)).toBe(expected)
  })

  it('prefers the page opened in peek mode over the database in the path', () => {
    const db = 'fedcba9876543210fedcba9876543210'
    expect(parseNotionId(`https://www.notion.so/acme/${db}?v=11112222333344445555666677778888&p=${HEX}&pm=s`)).toBe(DASHED)
  })

  it.each(['', 'hello', 'https://www.notion.so/', `https://www.notion.so/x-${HEX}0`, '0123456789abcdef'])('rejects %j', input => {
    expect(parseNotionId(input)).toBeNull()
  })
})

describe('parseNotionIdList', () => {
  it('splits on commas, spaces and newlines, de-duplicates and reports invalid entries', () => {
    const result = parseNotionIdList(`${HEX}, https://www.notion.so/P-${HEX}\n  nope\nfedcba9876543210fedcba9876543210`)
    expect(result.ids).toEqual([DASHED, toDashedId('fedcba9876543210fedcba9876543210')])
    expect(result.invalid).toEqual(['nope'])
  })

  it('accepts an array', () => {
    expect(parseNotionIdList([HEX]).ids).toEqual([DASHED])
    expect(parseNotionIdList(undefined)).toEqual({ ids: [], invalid: [] })
  })
})
