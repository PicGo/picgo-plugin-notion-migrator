import { describe, expect, it } from 'vitest'
import { parsePageMarkdown, splitNotionRecord } from '../src/notion/markdown'

const S3 = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/18dcf98a-c28e-4df2-885a-9e24e3e1553f'
const SPACE = '18dcf98a-c28e-4df2-885a-9e24e3e1553f'
const hosted = (file: string, blockId: string): string => `${S3}/${file}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=3600&X-Amz-Signature=abc&x-id=GetObject#notion_record=block.${blockId}.${SPACE}`

// Shaped like the live response for the test page (Notion-Version 2026-03-11), presigned query shortened.
const LIVE = `<columns>
<column ratio="50">
![This is a caption. https://picgo.app](https://pics.picgo.app/m/e69226d4.png)

<p />
</column>
<column ratio="50">
![Variant B](https://pics.picgo.app/m/31297b0b.webp)
</column>
</columns>

<toggle>
Toggle

![Toggle caption [<b>bold link</b>](https://picgo.app)](https://pics.picgo.app/m/0b1e102a.png)

<image source="${hosted('a6af8372/in-toggle.png', '42704165-fa79-8106-ad53-d99fe1d5b788')}">
in toggle
</image>
</toggle>

<database url="https://app.notion.com/p/78e04165fa79827587250110c8337643" data-source-url="collection://7e404165-fa79-8219-b7fe-87aa2a163b44" inline="true">
Test inline
</database>

<image source="${hosted('2c2ac966/top-caption.png', '42704165-fa79-811b-8f86-dd2508733546')}">
Top caption with "quotes" \\<tag> & (parens)
</image>

<image source="${hosted('2269b4a9/top-nocaption.png', '42704165-fa79-81a2-b280-e54f680f391f')}" />

<synced-block url="https://app.notion.com/p/42704165fa7980bd913fd61156f7bac7#42704165fa79815ebc2df5144a0683d7">
<image source="${hosted('0cf20e84/in-synced.png', '42704165-fa79-8146-bd98-f3572dd2dd2f')}">
synced caption
</image>
</synced-block>

<synced-block-reference url="https://app.notion.com/p/42704165fa7980bd913fd61156f7bac7#42704165fa79815ebc2df5144a0683d7">
<image source="${hosted('0cf20e84/in-synced.png', '42704165-fa79-8146-bd98-f3572dd2dd2f')}">
synced caption
</image>
</synced-block-reference>

<page url="https://app.notion.com/p/42704165fa7981a9aeeae71eb0040370">
Migrator <b>child</b>
</page>

<unknown url="https://app.notion.com/p/42704165fa7981a9aeeae71eb0040370#42704165fa79818aa48bd577073a0aa7" alt="alias" />

<mention url="https://app.notion.com/p/95404165fa79838d9b2881d5846135c6">Test page</mention>`

describe('parsePageMarkdown', () => {
  it('reads hosted and external images, child pages, databases and unknown blocks in document order', () => {
    const { nodes, syncedReferences } = parsePageMarkdown(LIVE)
    expect(syncedReferences).toBe(1)
    expect(nodes).toEqual([
      { kind: 'media', tag: 'image', url: 'https://pics.picgo.app/m/e69226d4.png' },
      { kind: 'media', tag: 'image', url: 'https://pics.picgo.app/m/31297b0b.webp' },
      { kind: 'media', tag: 'image', url: 'https://pics.picgo.app/m/0b1e102a.png' },
      { kind: 'media', tag: 'image', url: hosted('a6af8372/in-toggle.png', '').split('#')[0], blockId: '42704165-fa79-8106-ad53-d99fe1d5b788' },
      { kind: 'database', id: '78e04165-fa79-8275-8725-0110c8337643', title: 'Test inline', url: 'https://app.notion.com/p/78e04165fa79827587250110c8337643', dataSourceId: '7e404165-fa79-8219-b7fe-87aa2a163b44' },
      { kind: 'media', tag: 'image', url: hosted('2c2ac966/top-caption.png', '').split('#')[0], blockId: '42704165-fa79-811b-8f86-dd2508733546' },
      { kind: 'media', tag: 'image', url: hosted('2269b4a9/top-nocaption.png', '').split('#')[0], blockId: '42704165-fa79-81a2-b280-e54f680f391f' },
      // The original only; the reference repeats it with the same block id.
      { kind: 'media', tag: 'image', url: hosted('0cf20e84/in-synced.png', '').split('#')[0], blockId: '42704165-fa79-8146-bd98-f3572dd2dd2f' },
      { kind: 'page', id: '42704165-fa79-81a9-aeea-e71eb0040370', title: 'Migrator child', url: 'https://app.notion.com/p/42704165fa7981a9aeeae71eb0040370' },
      { kind: 'unknown', id: '42704165-fa79-818a-a48b-d577073a0aa7', alt: 'alias' }
    ])
  })

  it('ignores tags in code, escaped tags and other media tags without an extractor', () => {
    const fake = hosted('x/fake.png', '11111111-1111-4111-8111-111111111111')
    const md = [
      '```html',
      `<image source="${fake}" />`,
      '```',
      '',
      '````',
      '```',
      `<page url="https://app.notion.com/p/22222222222242228222222222222222">Not a page</page>`,
      '```',
      '````',
      '',
      `Inline \`<image source="${fake}" />\` code and an escaped \\<image source="${fake}" /> tag.`,
      '',
      `<file source="${hosted('y/doc.pdf', '33333333-3333-4333-8333-333333333333')}">doc</file>`
    ].join('\n')
    expect(parsePageMarkdown(md).nodes).toEqual([
      { kind: 'media', tag: 'file', url: hosted('y/doc.pdf', '').split('#')[0], blockId: '33333333-3333-4333-8333-333333333333' }
    ])
  })

  it('reads a hosted image written as plain Markdown and a self-closing synced reference', () => {
    const md = `![cap](${hosted('z/plain.png', '44444444-4444-4444-8444-444444444444')})\n\n<synced-block-reference url="https://app.notion.com/p/x#y" />\n\n<page url="https://app.notion.com/p/55555555555545558555555555555555" />`
    const parsed = parsePageMarkdown(md)
    expect(parsed.syncedReferences).toBe(1)
    expect(parsed.nodes.map(n => n.kind === 'media' ? n.blockId : n.kind === 'page' ? `${n.id}:${n.title}` : n.kind)).toEqual(['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555:'])
  })
})

describe('splitNotionRecord', () => {
  it('splits the fragment off and reads the block id, dashed or not', () => {
    expect(splitNotionRecord('https://f/x.png?a=1#notion_record=block.0123456789abcdef0123456789abcdef.space')).toEqual({ url: 'https://f/x.png?a=1', blockId: '01234567-89ab-cdef-0123-456789abcdef' })
    expect(splitNotionRecord('https://example.com/x.png#section')).toEqual({ url: 'https://example.com/x.png', blockId: undefined })
    expect(splitNotionRecord('https://example.com/x.png')).toEqual({ url: 'https://example.com/x.png' })
  })
})
