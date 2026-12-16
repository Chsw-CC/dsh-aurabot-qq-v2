import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, statSync, utimesSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { BUILTINS } from '../../packages/index.ts'
import { apply } from '../../packages/modules/video-understand/index.ts'
import { createCache, cacheKey } from '../../packages/modules/video-understand/cache.ts'
import {
  createEngine,
  normalizeInput,
  isBiliShortUrl,
  resolveBiliShort,
  resultCacheKey,
  frameTimes,
  pickVideoStream,
  classifyError,
  parseProbe,
} from '../../packages/modules/video-understand/engine.ts'
import { findFfmpeg } from '../../src/core/runtime/executable.ts'

const execFileAsync = promisify(execFile)

function tmp() {
  return mkdtempSync(join(tmpdir(), 'aurabot-vu-'))
}

function fakeCtx({ root, base, overrides = {} } = {}) {
  const data = join(base, 'data')
  mkdirSync(data, { recursive: true })
  const asks = []
  const recognizes = []
  const ffmpegCalls = []
  const fakeFfmpeg = {
    path: () => '/fake/ffmpeg',
    async run(args) {
      ffmpegCalls.push(args)
      // 抽音轨：返回 >=44 字节的伪 WAV
      if (args.includes('wav') && args.includes('pipe:1')) {
        return { stdout: Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(80)]), stderr: Buffer.alloc(0) }
      }
      // 抽帧：返回 JPEG 魔数 + 600 字节
      if (args.includes('mjpeg')) {
        const b = Buffer.alloc(600, 7)
        b[0] = 0xff
        b[1] = 0xd8
        return { stdout: b, stderr: Buffer.alloc(0) }
      }
      // 探测：stderr 里放 Duration / Audio
      return {
        stdout: Buffer.alloc(0),
        stderr: Buffer.from('  Duration: 00:00:20.00, start: 0.0, bitrate: 100 kb/s\n  Stream #0:0: Audio: aac, 44100 Hz\n'),
      }
    },
  }
  const ctx = {
    config: {
      enabled: true,
      maxDurationSec: 7200,
      maxSizeMB: 1024,
      preferSubtitle: true,
      preferAsr: true,
      autoVisual: true,
      visualKeywords: '',
      frameCount: 6,
      frameWidth: 512,
      visualPrompt: '',
      visualMaxTokens: 1000,
      asrLanguage: '',
      maxAsrSeconds: 900,
      biliCookie: '',
      cacheEnabled: true,
      cacheTtlHours: 168,
      cacheMaxEntries: 200,
    },
    root: { config: root ?? { enabled: true, local: {} } },
    logger: { info() {}, warn() {}, debug() {} },
    dataDir: (...parts) => join(data, ...parts),
    ask: async (opts) => {
      asks.push(opts)
      return '画面里有一只蓝色鲸鱼在游动。'
    },
    get: (name) => {
      if (name === 'ffmpeg') return fakeFfmpeg
      if (name === 'asr') {
        return {
          recognize: async (input) => {
            const buf = await input.read()
            recognizes.push(buf.length)
            return { text: overrides.asrText ?? '这是语音转写的文字。' }
          },
        }
      }
      return null
    },
    bots: { list: () => [] },
    ...overrides,
  }
  return { ctx, asks, recognizes, ffmpegCalls, data, fakeFfmpeg }
}

test('video-understand：已注册为内置插件，且入口可应用并暴露服务、工具与路由', () => {
  assert.ok(BUILTINS.some((item) => item.id === 'video-understand'))
  const base = tmp()
  const { ctx, data } = fakeCtx({ base })
  const routes = []
  ctx.server = {
    get: (path, fn, opts) => routes.push({ method: 'get', path, fn, opts }),
    post: (path, fn, opts) => routes.push({ method: 'post', path, fn, opts }),
  }
  const tools = []
  ctx.tool = (builder, names) => {
    tools.push({ builder, names })
  }
  const provided = {}
  ctx.provide = (name, value) => {
    provided[name] = value
    return () => {}
  }
  const service = apply(ctx)
  assert.equal(typeof service.understand, 'function')
  assert.equal(provided['video-understand'], service)
  assert.ok(tools.length === 1 && tools[0].names[0] === 'video_understand')
  assert.equal(routes.length, 2)
  const built = tools[0].builder({ target: { type: 'private', id: '1' } })
  assert.equal(built[0].name, 'aura-tool-video_understand')
  const status = routes.find((r) => r.path === '/video-understand/status').fn()
  assert.equal(status.ok, true)
  assert.equal(status.status.cache.entries, 0)
  assert.equal(existsSync(data), true)
  rmSync(base, { recursive: true, force: true })
})

test('video-understand：输入归一覆盖 BV/av/B站链接/短链/本地/URL/QQ语音', () => {
  assert.deepEqual(normalizeInput('BV1xx411c7mD'), {
    kind: 'bilibili',
    bvid: 'BV1xx411c7mD',
    p: 1,
    raw: 'BV1xx411c7mD',
  })
  const link = normalizeInput('https://www.bilibili.com/video/av170001?p=3&spm_id_from=xx')
  assert.equal(link.kind, 'bilibili')
  assert.equal(link.aid, 170001)
  assert.equal(link.p, 3)
  assert.equal(normalizeInput('https://b23.tv/abc123').kind, 'bilibili-short')
  assert.equal(normalizeInput('/tmp/whatever.mp4').kind, 'local')
  assert.equal(normalizeInput('https://example.com/v.mp4').kind, 'url')
  // 对象形 {url}/{src} 与字符串 URL 共用同一套 B 站 / 短链识别
  const objBili = normalizeInput({ url: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2' })
  assert.equal(objBili.kind, 'bilibili')
  assert.equal(objBili.bvid, 'BV1xx411c7mD')
  assert.equal(objBili.p, 2)
  assert.equal(normalizeInput({ src: 'https://b23.tv/abc123' }).kind, 'bilibili-short')
  assert.equal(normalizeInput({ url: 'https://example.com/v.mp4' }).kind, 'url')
  assert.throws(() => normalizeInput({ url: 'file:///etc/passwd' }), /不支持的 URL 协议/)
  // 仅按 hostname 精确匹配短链，子串 b23.tv 不会把内网地址误判为短链
  assert.equal(isBiliShortUrl('https://b23.tv/abc123'), true)
  assert.equal(isBiliShortUrl('http://127.0.0.1:8080/?b23.tv'), false)
  assert.equal(isBiliShortUrl('https://b23.tv.evil.example/abc'), false)
  assert.equal(normalizeInput('http://127.0.0.1:8080/?b23.tv').kind, 'url')
  const voice = normalizeInput({ messageId: 12345, botId: 'b1', platform: 'qq' })
  assert.equal(voice.kind, 'qq-voice')
  assert.equal(voice.messageId, 12345)
  assert.throws(() => normalizeInput(''), /不能为空/)
  assert.throws(() => normalizeInput('just some words'), /无法识别的输入/)
  assert.throws(() => normalizeInput({}), /path \/ url \/ messageId/)
})

test('video-understand：缓存 key 对影响结果的配置敏感，对 Cookie 不敏感；缓存支持 TTL 与淘汰', () => {
  const cfg = { frameCount: 6, frameWidth: 512, visualPrompt: 'p', visualMaxTokens: 1000, preferSubtitle: true, preferAsr: true, autoVisual: true, asrLanguage: '' }
  const k1 = resultCacheKey('local:/a.mp4:1:2', cfg, {})
  assert.equal(k1, resultCacheKey('local:/a.mp4:1:2', { ...cfg }, {}))
  assert.notEqual(k1, resultCacheKey('local:/a.mp4:1:2', { ...cfg, frameCount: 4 }, {}))
  assert.notEqual(k1, resultCacheKey('local:/a.mp4:1:2', cfg, { needsVisual: true }))
  assert.notEqual(k1, resultCacheKey('local:/a.mp4:1:2', { ...cfg, visualPrompt: 'q' }, {}))
  assert.equal(k1, resultCacheKey('local:/a.mp4:1:2', { ...cfg, biliCookie: 'secret' }, {}))
  assert.equal(k1.length, 32)

  const dir = tmp()
  const cache = createCache({ dir })
  cache.put('a', { ok: 1 })
  assert.equal(cache.get('a', 10).ok, 1)
  assert.equal(cache.count(), 1)
  // 过期：把 savedAt 改早
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ savedAt: Date.now() - 60_000, result: { ok: 2 } }))
  assert.equal(cache.get('b', 1), null)
  assert.equal(cache.count(), 1)
  // 淘汰最旧
  cache.put('c', { ok: 3 })
  cache.put('d', { ok: 4 })
  utimesSync(join(dir, 'a.json'), new Date(1000), new Date(1000))
  utimesSync(join(dir, 'c.json'), new Date(2000), new Date(2000))
  utimesSync(join(dir, 'd.json'), new Date(3000), new Date(3000))
  cache.trim(2)
  assert.equal(cache.count(), 2)
  assert.equal(cache.get('a'), null)
  cache.clear()
  assert.equal(cache.count(), 0)
  assert.equal(cacheKey([1, 2]).length, 32)
  rmSync(dir, { recursive: true, force: true })
})

test('video-understand：帧时间点/码流选择/错误分类/探测解析等纯函数', () => {
  assert.deepEqual(frameTimes(20, 3), [1, 10, 19])
  assert.deepEqual(frameTimes(0, 3), [])
  assert.deepEqual(frameTimes(2, 1), [1])
  const picked = pickVideoStream([
    { baseUrl: 'a', codecs: 'hev1.1', width: 1920, height: 1080, bandwidth: 100 },
    { baseUrl: 'b', codecs: 'avc1.4d', width: 640, height: 360, bandwidth: 50 },
    { baseUrl: 'c', codecs: 'avc1.4d', width: 1280, height: 720, bandwidth: 300 },
  ])
  assert.equal(picked.baseUrl, 'c')
  assert.equal(pickVideoStream([{ baseUrl: 'x', codecs: 'avc1', width: 1920, height: 1080, bandwidth: 9 }]).baseUrl, 'x')

  const cf = classifyError(new Error('HTTP 400: content_filter triggered'))
  assert.equal(cf.kind, 'content-filter')
  assert.equal(cf.retryable, false)
  const limited = classifyError(Object.assign(new Error('rate'), { status: 429 }))
  assert.equal(limited.kind, 'rate-limit')
  assert.equal(limited.retryable, true)

  assert.deepEqual(parseProbe('  Duration: 01:02:03.50, bitrate: x\n Stream #0:1: Audio: aac'), {
    durationSec: 3723.5,
    hasAudio: true,
  })
  assert.deepEqual(parseProbe('no media'), { durationSec: null, hasAudio: false })
})

test('video-understand：本地文件走 ASR 路线并命中缓存；无文字时自动抽帧走视觉路线', async () => {
  const base = tmp()
  const file = join(base, 'video.mp4')
  writeFileSync(file, 'dummy-video-bytes')
  const { ctx, asks, recognizes, ffmpegCalls } = fakeCtx({ base })
  const cache = createCache({ dir: join(base, 'cache') })
  const engine = createEngine({ ctx, cache })

  const r1 = await engine.understand(file)
  assert.equal(r1.input.kind, 'local')
  assert.equal(r1.meta.durationSec, 20)
  assert.equal(r1.transcript.text, '这是语音转写的文字。')
  assert.equal(r1.transcript.source, 'asr')
  assert.equal(r1.route.chosen, 'asr')
  assert.equal(recognizes.length, 1)
  assert.equal(asks.length, 0)
  const callsAfterFirst = ffmpegCalls.length

  // 第二次命中缓存：不再调用 ffmpeg
  const r2 = await engine.understand(file)
  assert.ok(r2.cachedAt)
  assert.equal(ffmpegCalls.length, callsAfterFirst)

  // 显式 needsVisual：额外抽帧 + 视觉模型描述，且帧文件落盘
  const r3 = await engine.understand(file, { needsVisual: true, saveFrames: true })
  assert.equal(r3.route.chosen, 'asr+frames')
  assert.equal(r3.visual.description, '画面里有一只蓝色鲸鱼在游动。')
  assert.equal(asks.length, 1)
  assert.equal(asks[0].images.length, 6)
  assert.equal(r3.visual.frames.length, 6)
  assert.ok(r3.visual.frames.every((f) => f.path && existsSync(f.path) && statSync(f.path).size === 600))

  // supports / estimate / status / clearCache
  const sup = engine.supports(file)
  assert.equal(sup.input.kind, 'local')
  assert.ok(sup.routes.find((x) => x.route === 'asr').ok)
  assert.ok(sup.routes.find((x) => x.route === 'frames').ok)
  const est = await engine.estimate(file)
  assert.equal(est.route, 'asr+frames(按需)')
  assert.equal(est.estimatedTokens.low, 3000)
  const st = engine.status()
  assert.equal(st.enabled, true)
  assert.ok(st.cache.entries >= 2)
  assert.equal(st.channels.asr.ready, true)
  engine.clearCache()
  assert.equal(engine.status().cache.entries, 0)
  assert.equal(readdirSync(join(base, 'data', 'frames')).length, 0)
  rmSync(base, { recursive: true, force: true })
})

test('video-understand：ASR 无结果且模型也没给出画面描述时抛 NO_RESULT', async () => {
  const base = tmp()
  const file = join(base, 'video.mp4')
  writeFileSync(file, 'dummy')
  const { ctx } = fakeCtx({ base, overrides: { asrText: '' } })
  ctx.ask = async () => ''
  const engine = createEngine({ ctx, cache: createCache({ dir: join(base, 'cache') }) })
  await assert.rejects(() => engine.understand(file), /所有路线都没拿到结果/)
  assert.equal(engine.status().lastError.message.includes('所有路线都没拿到结果'), true)
  rmSync(base, { recursive: true, force: true })
})

test('video-understand：真实 ffmpeg 探测、抽音轨与抽帧链路', async (t) => {
  const ffmpeg = findFfmpeg()
  if (!ffmpeg) return t.skip('需要本地 ffmpeg')
  const base = tmp()
  const file = join(base, 'sample.mp4')
  const gen = spawnSync(
    ffmpeg,
    [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-shortest', '-c:v', 'mpeg4', '-c:a', 'aac', '-y', file,
    ],
    { encoding: 'utf8' },
  )
  if (gen.status !== 0 || !existsSync(file)) return t.skip('当前 ffmpeg 无法生成测试视频: ' + (gen.stderr || ''))

  const { ctx, asks } = fakeCtx({ base })
  ctx.get = (name) => {
    if (name === 'ffmpeg') {
      return {
        path: () => ffmpeg,
        async run(args, opts = {}) {
          try {
            const r = await execFileAsync(ffmpeg, args, {
              encoding: 'buffer',
              timeout: opts.timeoutMs ?? 30000,
              maxBuffer: 32 * 1024 * 1024,
              windowsHide: true,
            })
            return r
          } catch (e) {
            throw e
          }
        },
      }
    }
    if (name === 'asr') return { recognize: async () => ({ text: '真实链路识别文本' }) }
    return null
  }
  const engine = createEngine({ ctx, cache: createCache({ dir: join(base, 'cache') }) })
  assert.equal(engine.supports(file).routes.find((r) => r.route === 'asr').ok, true)
  const r = await engine.understand(file, { needsVisual: true, saveFrames: true })
  assert.equal(Math.round(r.meta.durationSec), 2)
  assert.equal(r.transcript.text, '真实链路识别文本')
  assert.equal(r.visual.description, '画面里有一只蓝色鲸鱼在游动。')
  const expectedFrames = frameTimes(r.meta.durationSec, 6).length
  assert.ok(expectedFrames >= 2 && expectedFrames <= 6)
  assert.equal(asks[0].images.length, expectedFrames)
  assert.ok(asks[0].images.every((i) => i.mediaType === 'image/jpeg' && i.data.length > 100))
  assert.equal(r.visual.frames.filter((f) => f.path && existsSync(f.path)).length >= 1, true)
  rmSync(base, { recursive: true, force: true })
})
test('video-understand：短链解析仅接受 B 站域名，非 B 站地址直接拒绝且不发请求', async () => {
  let calls = 0
  const stub = async () => {
    calls++
    return new Response(null, { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1xx411c7mD' } })
  }
  await assert.rejects(() => resolveBiliShort('http://127.0.0.1:8080/?b23.tv', { fetchImpl: stub }), /不是 B 站短链/)
  await assert.rejects(() => resolveBiliShort('https://example.com/video', { fetchImpl: stub }), /不是 B 站短链/)
  assert.equal(calls, 0)
})

test('video-understand：QQ 语音缓存身份包含平台与机器人，跨 bot / 未指定 bot 不复用缓存', async () => {
  const base = tmp()
  const calls = []
  const bots = [
    {
      id: 'A',
      platform: 'qq',
      internal: async (action, params) => {
        calls.push(['A', action, params.message_id])
        return { text: 'A 的转写' }
      },
    },
    {
      id: 'B',
      platform: 'qq',
      internal: async (action, params) => {
        calls.push(['B', action, params.message_id])
        return { text: 'B 的转写' }
      },
    },
  ]
  const { ctx } = fakeCtx({ base, overrides: { bots: { list: () => bots } } })
  const engine = createEngine({ ctx, cache: createCache({ dir: join(base, 'cache') }) })
  const a = await engine.understand({ messageId: 42, botId: 'A', platform: 'qq' })
  assert.equal(a.transcript.text, 'A 的转写')
  // 同一 messageId 指定机器人 B：不能命中 A 的缓存
  const b = await engine.understand({ messageId: 42, botId: 'B', platform: 'qq' })
  assert.equal(b.transcript.text, 'B 的转写')
  assert.deepEqual(calls, [
    ['A', 'fetch_ptt_text', 42],
    ['B', 'fetch_ptt_text', 42],
  ])
  // 未指定机器人：不复用显式 bot 的结果
  const any = await engine.understand({ messageId: 42 })
  assert.equal(any.transcript.text, 'A 的转写')
  assert.equal(calls.length, 3)
  // 显式 A 再次请求命中自己的缓存，不再调用
  const a2 = await engine.understand({ messageId: 42, botId: 'A', platform: 'qq' })
  assert.equal(a2.transcript.text, 'A 的转写')
  assert.equal(calls.length, 3)
  rmSync(base, { recursive: true, force: true })
})

test('video-understand：缓存命中返回前仍按当前时长/体积限额校验', async () => {
  const base = tmp()
  const file = join(base, 'video.mp4')
  writeFileSync(file, 'dummy-video-bytes')
  const { ctx, ffmpegCalls } = fakeCtx({ base })
  const engine = createEngine({ ctx, cache: createCache({ dir: join(base, 'cache') }) })
  const r = await engine.understand(file)
  assert.equal(r.meta.durationSec, 20)
  const calls = ffmpegCalls.length

  ctx.config.maxDurationSec = 10
  await assert.rejects(() => engine.understand(file), /超过上限 10s/)
  assert.equal(ffmpegCalls.length, calls)
  ctx.config.maxDurationSec = 7200

  ctx.config.maxSizeMB = 0.000001 // 约 1 字节，小于文件大小
  await assert.rejects(() => engine.understand(file), /超过上限/)
  ctx.config.maxSizeMB = 1024
  const again = await engine.understand(file)
  assert.ok(again.cachedAt)
  rmSync(base, { recursive: true, force: true })
})

test('video-understand：短链解析结果用于实际处理并保留原始 raw，无 FFmpeg/ASR 也能走字幕路线', async () => {
  const base = tmp()
  const calls = []
  const fetchImpl = async (input) => {
    const url = String(input)
    calls.push(url)
    if (url === 'https://b23.tv/abc123') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2' },
      })
    }
    if (url.startsWith('https://api.bilibili.com/x/web-interface/view')) {
      return Response.json({
        code: 0,
        data: {
          bvid: 'BV1xx411c7mD',
          aid: 1,
          cid: 100,
          title: '短链测试视频',
          desc: '',
          duration: 20,
          owner: { name: 'UP' },
          pages: [
            { cid: 101, page: 1, part: 'P1', duration: 15 },
            { cid: 102, page: 2, part: 'P2', duration: 20 },
          ],
        },
      })
    }
    if (url.startsWith('https://api.bilibili.com/x/player/v2')) {
      return Response.json({
        code: 0,
        data: { subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: 'https://93.184.216.34/sub.json' }] } },
      })
    }
    if (url === 'https://93.184.216.34/sub.json') {
      return Response.json({
        body: [
          { from: 0, to: 3, content: '第一句字幕' },
          { from: 3, to: 6, content: '第二句字幕' },
        ],
      })
    }
    return new Response('not found', { status: 404 })
  }
  const { ctx } = fakeCtx({ base, overrides: { get: () => null } })
  const engine = createEngine({ ctx, cache: createCache({ dir: join(base, 'cache') }), fetchImpl })
  const r = await engine.understand('https://b23.tv/abc123')
  assert.equal(r.input.raw, 'https://b23.tv/abc123')
  assert.equal(r.input.kind, 'bilibili')
  assert.equal(r.meta.title, '短链测试视频 - P2')
  assert.equal(r.meta.durationSec, 20)
  assert.equal(r.transcript.source, 'subtitle')
  assert.match(r.transcript.text, /第一句字幕/)
  assert.ok(calls.includes('https://b23.tv/abc123'))
  assert.ok(calls.some((u) => u.startsWith('https://api.bilibili.com/x/web-interface/view')))
  // 第二次只需解析短链得到同一身份即可命中缓存，不再请求视频元数据 / 字幕接口
  const before = calls.length
  const r2 = await engine.understand('https://b23.tv/abc123')
  assert.ok(r2.cachedAt)
  assert.equal(r2.transcript.text, r.transcript.text)
  assert.equal(calls.length, before + 1)
  assert.equal(calls.at(-1), 'https://b23.tv/abc123')
  rmSync(base, { recursive: true, force: true })
})

test('video-understand：公网 URL 经逐跳校验下载到本地后交给 FFmpeg，重定向到内网被拒绝', async () => {
  const base = tmp()
  const { ctx, ffmpegCalls } = fakeCtx({ base })
  const seen = []
  const fetchImpl = async (input) => {
    const url = String(input)
    seen.push(url)
    if (url === 'https://93.184.216.34/v.mp4') {
      return new Response(Buffer.from('fake-mp4-bytes'), {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      })
    }
    if (url === 'https://93.184.216.34/redirect.mp4') {
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/private.wav' } })
    }
    throw new Error('unexpected fetch ' + url)
  }
  const engine = createEngine({ ctx, cache: createCache({ dir: join(base, 'cache') }), fetchImpl })
  const r = await engine.understand('https://93.184.216.34/v.mp4')
  assert.equal(r.input.kind, 'url')
  assert.equal(r.transcript.source, 'asr')
  assert.equal(r.meta.sizeBytes, 14)
  const iArgs = ffmpegCalls.map((args) => args[args.indexOf('-i') + 1])
  assert.ok(iArgs.length > 0 && iArgs.every((x) => !/^https?:/i.test(x)))
  assert.ok(iArgs.every((x) => x.startsWith(join(base, 'data', 'media'))))
  // 处理完成后临时媒体文件被清理
  assert.equal(readdirSync(join(base, 'data', 'media')).length, 0)

  // 302 跳转到内网地址：在第二跳被公网地址校验拦截，不会继续请求
  const before = seen.length
  await assert.rejects(() => engine.understand('https://93.184.216.34/redirect.mp4'), /不允许访问/)
  assert.equal(seen.length, before + 1)
  assert.equal(seen.at(-1), 'https://93.184.216.34/redirect.mp4')
  rmSync(base, { recursive: true, force: true })
})

test('video-understand：工具读取本地文件前检查会话授权，有权限时仍可处理', async () => {
  const base = tmp()
  const file = join(base, 'secret.mp4')
  writeFileSync(file, 'dummy')
  const { ctx } = fakeCtx({ base })
  ctx.server = { get() {}, post() {} }
  let build
  ctx.tool = (builder) => {
    build = builder
  }
  ctx.provide = () => () => {}
  apply(ctx)
  const denied = build({
    target: { type: 'private', id: '1' },
    sessionId: 's1',
    level: 'social',
    chat: { kind: 'private', chatId: 'private:1' },
  })
  const denyRes = await denied[0].execute({ source: file })
  assert.equal(denyRes.ok, false)
  assert.match(denyRes.message, /权限/)
  const allowed = build({
    target: { type: 'private', id: '1' },
    sessionId: 's1',
    level: 'full',
    chat: { kind: 'private', chatId: 'private:1' },
  })
  const okRes = await allowed[0].execute({ source: file })
  assert.equal(okRes.ok, true)
  assert.match(okRes.message, /语音转写/)
  rmSync(base, { recursive: true, force: true })
})
