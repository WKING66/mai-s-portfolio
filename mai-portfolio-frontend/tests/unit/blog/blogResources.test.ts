import { describe, expect, it } from 'vitest'
import {
  classifyBlogLink,
  resolveBlogResource,
  safeBlogUrl,
} from '../../../app/utils/blog/resources'
import type { DocumentResource } from '../../../app/api/blogs'
const resource: DocumentResource = {
  key: 'image',
  type: 'IMAGE',
  status: 'READY',
  assetId: 7,
  resourceUrl: '/api/v1/media/private/7',
  originalUri: null,
}
describe('blog resource display projection', () => {
  it('accepts only safe Web addresses and preserves encoded external URLs', () => {
    for (const url of [
      'javascript:alert(1)',
      'java%73cript:alert(1)',
      'data:image/svg+xml,<svg/>',
      '//evil.example',
      '\\evil',
      'file:///secret',
      'https:\n//evil',
    ]) {
      expect(safeBlogUrl(url)).toBeUndefined()
    }
    expect(safeBlogUrl(resource.resourceUrl, true)).toBe(resource.resourceUrl)
    const externalUrl = 'https://example.com/a?value=test%2Bvalue'
    expect(safeBlogUrl(externalUrl, true)).toBe(externalUrl)
    expect(safeBlogUrl('/images/example.svg', true)).toBe('/images/example.svg')
    expect(safeBlogUrl('mailto:a@example.com')).toBe('mailto:a@example.com')
    expect(safeBlogUrl('mailto:a@example.com', true)).toBeUndefined()
  })
  it('keeps attachment names across save and separates failed metadata from downloads', async () => {
    const { findBlogResource } = await import('../../../app/utils/blog/resources')
    const file: DocumentResource = { ...resource, type: 'ATTACHMENT', filename: 'notes.txt' }
    expect(findBlogResource('asset://7', [file])?.filename).toBe('notes.txt')
    expect(findBlogResource('resource://image', [file])?.filename).toBe('notes.txt')
    const failed: DocumentResource = { ...file, status: 'INVALID' }
    expect(findBlogResource('asset://7', [failed])).toBe(failed)
    expect(resolveBlogResource('asset://7', [failed])).toBeUndefined()
    expect(findBlogResource('asset://null', [{ ...file, assetId: null }])).toBeUndefined()
  })
  it('resolves only authorized resources for the current document version', () => {
    expect(resolveBlogResource('resource://image', [resource], true)).toBe(resource.resourceUrl)
    expect(resolveBlogResource('asset://7', [resource], true)).toBe(resource.resourceUrl)
    expect(resolveBlogResource('asset://8', [resource], true)).toBeUndefined()
    expect(resolveBlogResource('resource://missing', [resource], true)).toBeUndefined()
    expect(
      resolveBlogResource('resource://image', [{ ...resource, type: 'ATTACHMENT' }], true),
    ).toBeUndefined()
    expect(
      resolveBlogResource('resource://image', [{ ...resource, status: 'INVALID' }], true),
    ).toBeUndefined()
    expect(
      resolveBlogResource(
        'resource://image',
        [{ ...resource, resourceUrl: 'javascript:alert(1)' }],
        true,
      ),
    ).toBeUndefined()
  })
  it('updated URL projections change display without modifying Markdown references', () => {
    const source = '![a](resource://image)\n\n`asset://7`'
    const updated = { ...resource, resourceUrl: '/api/v1/media/public/7/' + 'a'.repeat(32) }
    expect(resolveBlogResource('resource://image', [updated], true)).toBe(updated.resourceUrl)
    expect(source).toBe('![a](resource://image)\n\n`asset://7`')
  })
})

describe('blog link destinations', () => {
  const classify = (href: string) => classifyBlogLink(href, [resource], 'https://blog.test')
  it('keeps native links, local routes and authorized downloads direct', () => {
    for (const href of [
      '#中文',
      'tel:123',
      'mailto:a@example.com',
      '/blog/a',
      'https://blog.test/post',
    ]) {
      expect(classify(href)).toEqual({ href })
    }
    expect(classify('asset://7')).toEqual({ href: resource.resourceUrl, download: true })
    expect(classify('resource://' + resource.key)).toEqual({
      href: resource.resourceUrl,
      download: true,
    })
    expect(classify('resource://missing')).toBeUndefined()
  })
  it('blocks reserved routes and traversal while preserving the entire external URL', () => {
    for (const href of [
      '//other.test',
      '/admin',
      '/api/a',
      '/x/../a',
      '/%2e%2e/a',
      'https://blog.test/admin/a',
    ]) {
      expect(classify(href)).toBeUndefined()
    }
    const href = 'https://other.test/api/a?q=%2B#中文'
    expect(classify(href)).toEqual({ href, hostname: 'other.test' })
  })
})
