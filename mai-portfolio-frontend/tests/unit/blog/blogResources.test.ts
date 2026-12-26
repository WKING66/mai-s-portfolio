import { describe, expect, it } from 'vitest'
import {
  classifyTarget,
  publicImage,
  resolveBlogResource,
  resolveSiteOrigin,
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
      'vbscript:msgbox(1)',
      'data:image/svg+xml,<svg/>',
      '//evil.example',
      '\\evil',
      'file:///secret',
      'https:\n//evil',
      '/blog/post\u007f',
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
  it('站点 origin 按 4A 策略配置优先并安全归一化动态回退', () => {
    expect(resolveSiteOrigin('https://site.example/', 'http://localhost:3000')).toBe(
      'https://site.example',
    )
    expect(resolveSiteOrigin('', 'http://localhost:3000/')).toBe('http://localhost:3000')
    expect(resolveSiteOrigin('invalid-url', 'https://preview.example')).toBe(
      'https://preview.example',
    )
    expect(resolveSiteOrigin('', 'null')).toBe('')
    expect(resolveSiteOrigin('', 'https://user:pass@site.example')).toBe('')
    expect(resolveSiteOrigin('', 'https://site.example/blog')).toBe('')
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
    '/blog/../admin',
    '/%61dmin',
    '/notes%2F..%2Fadmin',
    '/notes%2f..%2fadmin',
    '/notes%2F..%2Fblog',
    '/%5cadmin',
    '/%5Cadmin',
    '/%5cblog',
    '/notes/%252f..%252fadmin',
    '/notes/%255cadmin',
    '/notes/%252e%252e/admin',
    '/notes/%2e%2e/blog',
    '/blog/%00post',
    '/blog/%0apost',
    '/blog/%7fpost',
    '/%2f/evil.example',
    '/api',
    '/api/v1/media/private/7',
    'vbscript:msgbox(1)',
    'data:text/html,hi',
  ]) {
    expect(classifyTarget(href, origin), href).toBeUndefined()
    expect(classifyTarget(href, ''), href).toBeUndefined()
  }
  for (const href of [
    'https://site.example/admin',
    'https://site.example/api/v1/blogs',
    'https://site.example/notes%2F..%2Fadmin',
    'https://site.example/%5cadmin',
    'https://site.example/notes/%252e%252e/api',
    'https://site.example/blog/%00',
    'http://site.example/blog/post',
  ]) {
    expect(classifyTarget(href, origin), href).toBeUndefined()
  }
  expect(classifyTarget('https://site.example/blog/post', 'http://site.example')).toBeUndefined()
  expect(classifyTarget('https://other.example/api/docs', origin)).toEqual({
    kind: 'external',
    href: 'https://other.example/api/docs',
    hostname: 'other.example',
    origin: 'https://other.example',
  })
  const href = 'https://other.example/path?q=普通'
  const target = classifyTarget(href, origin)
  expect(target).toEqual({
    kind: 'external',
    href: new URL(href).href,
    hostname: 'other.example',
    origin: 'https://other.example',
  })
  expect(Object.isFrozen(target)).toBe(true)
  for (const safeLocal of [
    '/blog/post',
    '/blog/100%25-done',
    '/blog/%E6%80%BB%E7%BB%93',
    '/blog/a..b',
  ]) {
    expect(classifyTarget(safeLocal, origin), safeLocal).toEqual({
      kind: 'internal',
      href: safeLocal,
    })
  }
  expect(classifyTarget('https://site.example/blog/post', origin)).toEqual({
    kind: 'internal',
    href: 'https://site.example/blog/post',
  })
})

it('未配置或不可信 origin 时，锚点/合法外链保持可用，受限绝对路径保守拦截', () => {
  const media = '/api/v1/media/public/7/' + 'a'.repeat(32)
  for (const href of ['#总结', '#%E6%80%BB%E7%BB%93', '/blog/post', '/blog/post#总结']) {
    expect(classifyTarget(href, '')).toEqual({ kind: 'internal', href })
    expect(classifyTarget(href, 'not-an-origin')).toEqual({ kind: 'internal', href })
  }
  expect(classifyTarget(media, '')).toEqual({ kind: 'direct', href: media })
  expect(classifyTarget('mailto:a@example.com', '')).toEqual({
    kind: 'direct',
    href: 'mailto:a@example.com',
  })
  for (const restrictedAbsolute of [
    'https://site.example/admin',
    'https://site.example/api/v1/blogs',
    'https://site.example/notes%2F..%2Fadmin',
    'https://site.example/%5cadmin',
  ]) {
    expect(classifyTarget(restrictedAbsolute, ''), restrictedAbsolute).toBeUndefined()
    expect(
      classifyTarget(restrictedAbsolute, 'http://127.0.0.1:3000', { trustedOrigin: false }),
      restrictedAbsolute,
    ).toBeUndefined()
  }
  const href = 'https://other.example/path?q=普通'
  const fallbackExternal = classifyTarget(href, '')
  expect(fallbackExternal).toEqual({
    kind: 'external',
    href: new URL(href).href,
    hostname: 'other.example',
    origin: 'https://other.example',
  })
  expect(Object.isFrozen(fallbackExternal)).toBe(true)
  expect(classifyTarget('https://en.wikipedia.org/wiki/AC%2FDC', '')).toMatchObject({
    kind: 'external',
    hostname: 'en.wikipedia.org',
  })
})
