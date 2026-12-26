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
    expect(safeBlogUrl('mailto:owner@example.com?subject=Feedback&body=Hello%20world')).toBe(
      'mailto:owner@example.com?subject=Feedback&body=Hello%20world',
    )
    for (const unsafe of [
      'mailto:owner@example.com?subject=a\nb',
      'mailto:owner@example.com?subject=a b',
      'mailto:owner@example.com?subject=Hello%0D%0ABcc:other@example.com',
      'mailto:owner@example.com?subject=Hello%5CWorld',
      'mailto:owner@example.com?subject=Hello%C2%85World',
      'mailto:owner@example.com?subject=\u0085',
      'mailto:owner@example.com?subject=Hello%GG',
      'mailto:a%20b@example.com',
      'https://example.org/\u0085',
    ]) {
      expect(safeBlogUrl(unsafe)).toBeUndefined()
    }
    expect(safeBlogUrl('mailto:a@example.com', true)).toBeUndefined()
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

it('站内路径与中文锚点不依赖配置，普通外链保留查询参数', () => {
  for (const href of [
    '#章节',
    '/blog/文章',
    '/',
    'mailto:owner@example.com?subject=Feedback&body=Hello%20world',
  ]) {
    expect(classifyBlogLink(href, '')).toEqual({ href })
  }
  expect(safeBlogUrl('#resource-unavailable')).toBeUndefined()
  expect(safeBlogUrl('#resource-unavailable', true)).toBeUndefined()
  expect(safeBlogUrl('#章节', true)).toBeUndefined()
  expect(classifyBlogLink('https://vuejs.org/api/', 'https://example.org')?.hostname).toBe(
    'vuejs.org',
  )
  expect(classifyBlogLink('https://example.org/./api', 'https://example.org')).toBeUndefined()
  const href = 'https://example.org/search?q=普通查询'
  expect(classifyBlogLink(href, 'https://example.org')).toEqual({ href })
  expect(classifyBlogLink(href, '')?.hostname).toBe('example.org')
  for (const link of [
    '//example.org',
    '/admin',
    '/./admin',
    '/./api',
    '/%2e/api',
    '#resource-unavailable',
    '/api/a',
    '/a/%2e%2e/b',
    'http://127.0.0.1',
    'https://a:b@example.org',
    'https://example.org:8080',
    'https://example.org/?X-Amz-Signature=x',
    'https://example.org/\u0085',
    'mailto:owner@example.com?subject=a\nb',
    'mailto:owner@example.com?subject=a b',
    'mailto:owner@example.com?subject=Hello%0D%0ABcc:other@example.com',
    'mailto:owner@example.com?subject=Hello%5CWorld',
    'mailto:owner@example.com?subject=Hello%C2%85World',
    'mailto:owner@example.com?subject=\u0085',
    'mailto:owner@example.com?subject=Hello%GG',
    'mailto:a%20b@example.com',
    'mailto:?subject=Feedback',
    'tel:+86123?ext=1',
  ]) {
    expect(classifyBlogLink(link, '')).toBeUndefined()
  }
})
