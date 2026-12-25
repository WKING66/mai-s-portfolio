import { describe, expect, it } from 'vitest'
import {
  classifyTarget,
  publicImage,
  resolveBlogResource,
  safeBlogUrl,
} from '../../../app/utils/blog/resources'
import type { DocumentResource } from '../../../app/api/blogs'
const resource: DocumentResource = {
  key: 'image',
  type: 'IMAGE',
  bindingStatus: 'READY',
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
    expect(safeBlogUrl('mailto:a@example.com?subject=hi')).toBeUndefined()
    expect(classifyTarget('mailto:a@example.com', 'https://site.example')?.kind).toBe('direct')
    for (const href of ['#总结', '/blog/post#总结', '#%E6%80%BB%E7%BB%93']) {
      expect(classifyTarget(href, 'https://site.example')?.kind).toBe('internal')
    }
    expect(classifyTarget('http://site.example/admin', 'https://site.example')).toBeUndefined()
    expect(safeBlogUrl('#%250A')).toBeUndefined()
    expect(safeBlogUrl('/blog/post#%00')).toBeUndefined()
    expect(safeBlogUrl('mailto:a@example.com', true)).toBeUndefined()
  })
  it('resolves only authorized resources for the current document version', () => {
    expect(resolveBlogResource('resource://image', [resource], true)).toBe(resource.resourceUrl)
    expect(resolveBlogResource('asset://7', [resource], true)).toBeUndefined()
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

it('公开图片仅允许同源代理，外链确认使用同一次解析的目标', () => {
  const media = '/api/v1/media/public/7/' + 'a'.repeat(32)
  expect(publicImage(media)).toBe(media)
  expect(publicImage(resource.resourceUrl!)).toBeUndefined()
  const origin = 'https://site.example'
  for (const href of [
    'asset://1',
    'resource://key',
    '//other.example',
    'https://user@other.example',
    '/admin',
    '/api/v1/media/private/7',
  ]) {
    expect(classifyTarget(href, origin)).toBeUndefined()
  }
  const href = 'https://other.example/path?q=普通'
  const target = classifyTarget(href, origin)
  expect(target).toEqual({
    kind: 'external',
    href: new URL(href).href,
    hostname: 'other.example',
    origin: 'https://other.example',
  })
  expect(Object.isFrozen(target)).toBe(true)
  expect(classifyTarget(href, '')).toBeUndefined()
  expect(classifyTarget('/blog/post', origin)?.kind).toBe('internal')
})
