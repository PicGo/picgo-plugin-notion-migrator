import { describe, expect, it } from 'vitest'
import { buildImageExternalPatch, toRequestRichText } from '../src/media'
import type { RichText } from '../src/notion/types'

const plain = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }

describe('caption re-send', () => {
  it('converts read rich text to the write shape, keeping links, styles, equations and mentions', () => {
    const read: RichText[] = [
      { type: 'text', text: { content: 'see ', link: null }, annotations: { ...plain, bold: true }, plain_text: 'see ', href: null },
      { type: 'text', text: { content: 'docs', link: { url: 'https://a.b/' } }, annotations: plain, plain_text: 'docs', href: 'https://a.b/' },
      { type: 'equation', equation: { expression: 'e=mc^2' }, annotations: plain, plain_text: 'e=mc^2', href: null },
      { type: 'mention', mention: { type: 'page', page: { id: 'p1' } }, annotations: plain, plain_text: 'Page', href: 'https://www.notion.so/p1' },
      { type: 'mention', mention: { type: 'link_preview', link_preview: { url: 'https://x.y/z' } }, annotations: plain, plain_text: 'https://x.y/z', href: 'https://x.y/z' }
    ]
    expect(toRequestRichText(read)).toStrictEqual([
      { type: 'text', text: { content: 'see ' }, annotations: { ...plain, bold: true } },
      { type: 'text', text: { content: 'docs', link: { url: 'https://a.b/' } }, annotations: plain },
      { type: 'equation', equation: { expression: 'e=mc^2' }, annotations: plain },
      { type: 'mention', mention: { page: { id: 'p1' } }, annotations: plain },
      // Link previews can't be written, so they come back as linked text.
      { type: 'text', text: { content: 'https://x.y/z', link: { url: 'https://x.y/z' } }, annotations: plain }
    ])
  })

  it('only adds caption to the PATCH body when the block has one', () => {
    expect(buildImageExternalPatch('https://x/y.png')).toStrictEqual({ image: { external: { url: 'https://x/y.png' } } })
    expect(buildImageExternalPatch('https://x/y.png', [{ plain_text: 'hi' }])).toStrictEqual({ image: { external: { url: 'https://x/y.png' }, caption: [{ type: 'text', text: { content: 'hi' } }] } })
  })
})
