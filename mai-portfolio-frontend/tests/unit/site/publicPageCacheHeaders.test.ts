import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { applyPageHeaders, fallbackPageHeaders } from '../../../server/utils/pageHeaders'
import {
  markPublicPage,
  validArticle,
  validList,
  validProfile,
} from '../../../app/utils/site/publicPageSsr'

function request(path = '/', headers = {}, method = 'GET') {
  const req = new IncomingMessage(new Socket())
  req.url = path
  req.headers = headers
  req.method = method
  return {
    path,
    node: { req, res: new ServerResponse(req) },
    context: { maiPublicPageComplete: false },
  }
}

function render(event: ReturnType<typeof request>, body = 'page', statusCode = 200, extra = {}) {
  const headers: Record<string, string> = { etag: 'stale', ...extra }
  applyPageHeaders(event, { headers, body, statusCode })
  fallbackPageHeaders(event)
  return headers
}

const denied = { 'cache-control': 'private, no-store', 'x-accel-expires': '0' }
const ok = <T>(data: T) => ({ code: 'OK', data, message: '', details: [] })
const list = ok({ view: 'PUBLIC', items: [] })
const article = ok({ status: 'PUBLISHED', stage: 'PUBLISHED', slug: 'a' })

describe('公开页缓存', () => {
  afterEach(() => vi.unstubAllGlobals())
  it.each(['/', '/blog', '/projects', '/blog/a-1'])('只授信完整匿名 GET %s', (path) => {
    for (const cookie of ['', 'portfolio-theme=dark', 'portfolio-theme=light']) {
      const event = request(path, { cookie })
      event.context.maiPublicPageComplete = true
      const headers = render(event)
      expect(headers).toEqual({
        'cache-control': 'public, no-cache',
        'x-accel-expires': '480',
        etag: expect.stringMatching(/^W\/"[\w-]{32}"$/),
      })
      expect(render(event, '<script src="/_nuxt/new.js">').etag).not.toBe(headers.etag)
    }
  })
  it.each([
    '/blog/',
    '/blog?',
    '/blog?page=2',
    '/blog?keyword=x',
    '/projects?page=2',
    '/blog/Upper',
    '/blog/a--b',
    '/blog/%61',
    '/admin/blogs',
    '/login',
    '/blog/' + 'a'.repeat(161),
  ])('旁路 %s', (path) => {
    const event = request(path)
    event.context.maiPublicPageComplete = true
    expect(render(event)).toEqual(denied)
  })
  it('拒绝身份、错误、空体和响应 Cookie', () => {
    for (const event of [
      request('/', {}, 'HEAD'),
      ...[
        { cookie: 'portfolio_session=a' },
        { cookie: 'unknown=1' },
        { cookie: 'portfolio-theme=dark; portfolio_session=a' },
        { authorization: 'Bearer x' },
        { 'x-nuxt-error': 'true' },
        { 'x-mai-page-bypass': '1' },
      ].map((h) => request('/', h)),
    ]) {
      event.context.maiPublicPageComplete = true
      expect(render(event)).toEqual(denied)
    }
    const event = request()
    event.context.maiPublicPageComplete = true
    expect(render(event, '')).toEqual(denied)
    expect(render(event, 'error', 404)).toEqual(denied)
    expect(render(event, 'body', 200, { 'Set-Cookie': 'id=1' })).toEqual({
      ...denied,
      'Set-Cookie': 'id=1',
    })
    event.node.res.setHeader('set-cookie', 'id=1')
    expect(render(event)).toEqual(denied)
  })
  it('任一依赖失败时降级页不得入库', () => {
    const profile = validProfile(ok({}), null)
    const projects = validList(list, null)
    const post = validArticle(article, null, 'a')
    expect([profile, projects, post]).toEqual([true, true, true])
    for (const [path, checks] of [
      ['/', [validProfile(ok(null), null), projects, projects]],
      ['/', [profile, validList({ ...list, code: 'ERROR' }, null), projects]],
      ['/', [profile, projects, validList(ok({ view: 'MANAGE', items: [] }), null)]],
      ['/projects', [validList(undefined, true)]],
      ['/blog', [validList(list, true)]],
      ['/blog/a', [post, validProfile(ok({}), true)]],
      ['/blog/a', [validArticle(article, null, 'b'), profile]],
      ['/blog/a', [validArticle(ok({ ...article.data, stage: 'DRAFT' }), null, 'a'), profile]],
    ] as const) {
      const event = request(path)
      vi.stubGlobal('useRequestEvent', () => event)
      markPublicPage(...checks)
      expect(render(event)).toEqual(denied)
      markPublicPage(profile, projects, post)
      expect(render(event)['x-accel-expires']).toBe('480')
    }
  })
  it('未渲染的 JSON 错误拒存，构建资源保留 immutable', () => {
    const event = request('/blog/missing')
    event.node.res.statusCode = 404
    event.node.res.setHeader('etag', 'old')
    fallbackPageHeaders(event)
    expect({ ...event.node.res.getHeaders() }).toEqual(denied)
    const asset = request('/_nuxt/main.js')
    asset.node.res.setHeader('cache-control', 'immutable')
    fallbackPageHeaders(asset)
    expect({ ...asset.node.res.getHeaders() }).toEqual({ 'cache-control': 'immutable' })
  })
  it('首帧同时提供两种图标并按根主题显隐', () => {
    const source = readFileSync('app/components/site/SiteHeader.vue', 'utf8')
    expect(source).toMatch(/name="i-lucide-moon"\s+class="theme-icon-light/)
    expect(source).toMatch(/name="i-lucide-sun"\s+class="theme-icon-dark/)
    expect(source).toMatch(
      /:root\[data-theme='dark'\] .theme-toggle .theme-icon-light\) \{\s*display: none/,
    )
    expect(source).toMatch(
      /:root\[data-theme='dark'\] .theme-toggle .theme-icon-dark\) \{\s*display: inline-block/,
    )
  })
})
