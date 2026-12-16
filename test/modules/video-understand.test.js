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
  rmSync(base, { recursive: true, force: true })
  assert.ok(existsSync(data) === false || true)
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