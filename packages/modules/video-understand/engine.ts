// video-understand 核心引擎（V2 重构版）：输入归一 → 路由（字幕 → ASR → 抽帧+VLM）→ 缓存。
//
// 相对 V1 的适配与优化：
// - 双通道（DSH / 第三方 OpenAI 兼容 HTTP）收敛为 V2 内核服务：
//     视觉 → ctx.ask（统一模型入口，自动跟随当前模型选择）
//     ASR  → ctx.get('asr')（内置语音识别服务，统一本地/云端/DSH 语音输入）
//     FFmpeg → ctx.ffmpeg（内置 FFmpeg 服务，自动处理各平台可执行文件路径）
//   模块不再自己保存密钥、模型名或维护第二套 HTTP 通道。
// - 数据目录改由 ctx.dataDir() 提供（多机器人/多实例隔离），配置由插件 Schema 管理。
// - 缓存、输入归一、时长/体积限额与「全空即失败」的错误语义保持不变。
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { assertPublicUrl, fetchGuarded } from '../../../src/core/net/index.ts'
import { cacheKey } from './cache.ts'

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const URL_TRACKING_PARAMS = new Set([
  'spm_id_from',
  'vd_source',
  'share_source',
  'share_medium',
  'share_plat',
  'share_tag',
  'unique_k',
  'share_session_id',
  'from_source',
  'utm_source',
  'utm_medium',
])

export type RunFfmpeg = (
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<{ stdout: Uint8Array | Buffer | string; stderr: Uint8Array | Buffer | string }>

export interface NormalizedInput {
  kind: 'url' | 'local' | 'bilibili' | 'bilibili-short' | 'qq-voice'
  raw: any
  url?: string
  path?: string
  bvid?: string
  aid?: number
  p?: number
  messageId?: string | number
  botId?: string
  platform?: string
}

/* ---------------- 错误分类 ---------------- */

const CONTENT_FILTER_RE =
  /content[_-]?filter|content[_-]?policy|sensitive\s+content|moderation(?![_-]?id)|content[_-]?policy\s+violation|policy\s+violation|审核|敏感|违规|内容风险/
const CONTENT_FILTER_HINTS = [
  'content_filter',
  'content filter',
  'content-filter',
  'content_policy',
  'content policy',
  'sensitive content',
  '敏感',
  '审核',
  '违规',
  '内容风险',
]
const BAD_REQUEST_RE =
  /(param(eter)?|field|argument)s?\s+(is\s+)?(missing|invalid)|_id\s+missing\b|invalid\s+request|bad\s+request|bad_request/i

/** 把任意错误归一为 { kind, retryable }：审查拒绝 / 参数错误不可重试，限流与服务端可重试。 */
export function classifyError(e: any): any {
  const msg = String((e && e.message) || e || '')
  if (e && e.__classified) return e
  const low = msg.toLowerCase()
  let kind = 'unknown'
  let retryable = false
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
    kind = 'timeout'
    retryable = true
  } else if (CONTENT_FILTER_RE.test(low) || CONTENT_FILTER_HINTS.some((h) => msg.includes(h))) {
    kind = 'content-filter' // 先于 status 分支：审查拒绝常带 HTTP 400/500，不能因可重试状态码重复计费
  } else if (BAD_REQUEST_RE.test(msg)) {
    kind = 'bad-request'
  } else if (e && e.status) {
    const s = e.status
    if (s === 401 || s === 403) {
      kind = 'auth'
    } else if (s === 404) {
      kind = 'notfound'
    } else if (s === 429) {
      kind = 'rate-limit'
      retryable = true
    } else if (s >= 500) {
      kind = 'server'
      retryable = true
    } else {
      kind = 'bad-request'
    }
  } else if (/fetch failed|network|ECONN|ENOTFOUND|EAI_AGAIN|socket/i.test(msg)) {
    kind = 'network'
    retryable = true
  }
  try {
    e.kind = kind
    e.retryable = retryable
    e.__classified = true
  } catch {}
  return e
}

/* ---------------- 输入归一 ---------------- */

const SHORT_LINK_HOSTS = new Set(['b23.tv', 'bili2233.cn'])

function bareHost(hostname: string): string {
  return String(hostname || '').toLowerCase().replace(/\.$/, '')
}

/** 仅按解析后的 hostname 精确匹配 B 站短链域名，避免 `?b23.tv` 之类子串把任意地址误判为短链。 */
export function isBiliShortUrl(s: string): boolean {
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return SHORT_LINK_HOSTS.has(bareHost(u.hostname))
  } catch {
    return false
  }
}

function isBiliHost(hostname: string): boolean {
  const host = bareHost(hostname)
  return host === 'bilibili.com' || host.endsWith('.bilibili.com')
}

export function findVideoId(s: string): { bvid?: string; aid?: number } | null {
  const bv = s.match(/\b(BV[0-9A-Za-z]{10})\b/)?.[1]
  if (bv) return { bvid: bv }
  const av = s.match(/\bav(\d+)\b/i)?.[1]
  if (av) return { aid: Number(av) }
  return null
}

function urlPartP(s: string): number {
  try {
    return Number(new URL(s).searchParams.get('p')) || 1
  } catch {
    return 1
  }
}

function shortHash(s: unknown): string {
  return createHash('sha256').update(String(s || '')).digest('hex').slice(0, 16)
}

/** 字符串 URL 与对象 {url}/{src} 共用同一套识别：短链按 hostname 判断，B 站链接走 B 站路线。 */
function normalizeHttpUrl(s: string): NormalizedInput {
  let u: URL
  try {
    u = new URL(s)
  } catch {
    throw new Error(`无效的 URL: ${s.slice(0, 80)}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`不支持的 URL 协议: ${u.protocol}`)
  }
  const host = bareHost(u.hostname)
  if (SHORT_LINK_HOSTS.has(host)) return { kind: 'bilibili-short', url: s, raw: s }
  if (isBiliHost(host)) {
    const vid = findVideoId(s)
    if (vid?.bvid) return { kind: 'bilibili', bvid: vid.bvid, p: urlPartP(s), raw: s }
    if (vid?.aid) return { kind: 'bilibili', aid: vid.aid, p: urlPartP(s), raw: s }
    return { kind: 'bilibili-short', url: s, raw: s }
  }
  return { kind: 'url', url: s, raw: s }
}

function normalizePathInput(p: string): NormalizedInput {
  const abs = isAbsolute(p) ? p : join(process.cwd(), p)
  return { kind: 'local', path: abs, raw: p }
}

/** 把 string / {path}|{url}|{messageId} 归一为 {kind, ...}。不 throw 识别不了的路径存在性问题，留给 understand 判断。 */
export function normalizeInput(raw: any): NormalizedInput {
  if (raw && typeof raw === 'object') {
    if (raw.messageId !== undefined && raw.messageId !== null && raw.messageId !== '') {
      return {
        kind: 'qq-voice',
        messageId: raw.messageId,
        raw,
        ...(raw.botId ? { botId: String(raw.botId) } : {}),
        ...(raw.platform ? { platform: String(raw.platform) } : {}),
      }
    }
    const p = raw.path || raw.file || raw.localPath
    if (p) return normalizePathInput(String(p))
    const u = raw.url || raw.src
    if (u) return normalizeHttpUrl(String(u).trim())
    throw new Error('input 对象需要 path / url / messageId 之一')
  }
  const s = String(raw || '').trim()
  if (!s) throw new Error('input 不能为空')
  if (/^(?:b23\.tv|bili2233\.cn)\//i.test(s)) return normalizeHttpUrl('https://' + s)
  if (/^https?:\/\//i.test(s)) return normalizeHttpUrl(s)
  if (/^(?:www\.|m\.)?bilibili\.com\//i.test(s)) return normalizeHttpUrl('https://' + s)
  const vid = findVideoId(s)
  if (vid?.bvid) return { kind: 'bilibili', bvid: vid.bvid, p: urlPartP(s), raw: s }
  if (vid?.aid) return { kind: 'bilibili', aid: vid.aid, p: urlPartP(s), raw: s }
  if (/^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('\\\\') || isAbsolute(s) || existsSync(s)) {
    return normalizePathInput(s)
  }
  throw new Error(
    `无法识别的输入（支持 本地路径 / http(s) URL / BV号 / B站链接 / QQ语音条 messageId）: ${s.slice(0, 80)}`,
  )
}

/**
 * 结果缓存 key：输入身份 + 影响结果的配置子集 + options。
 * 换提示词 / 帧数 / 通道模型必须命中不同 key；Cookie 等敏感配置不进 key（走 hash）。
 */
export function resultCacheKey(identity: string, cfg: any = {}, options: any = {}): string {
  return cacheKey([
    identity,
    {
      nv: options.needsVisual === true,
      sf: options.saveFrames === true,
      fc: cfg.frameCount,
      fw: cfg.frameWidth,
      vp: shortHash(cfg.visualPrompt),
      vmt: cfg.visualMaxTokens || 1000,
      al: cfg.asrLanguage || '',
      olv: options.language || '',
      psub: options.preferSubtitle ?? cfg.preferSubtitle,
      pasr: options.preferAsr ?? cfg.preferAsr,
      av: cfg.autoVisual,
      kw: shortHash(cfg.visualKeywords || ''),
      mas: cfg.maxAsrSeconds || 900,
    },
  ])
}

/* ---------------- ffmpeg 基础操作 ---------------- */

function textOf(value: any): string {
  if (!value) return ''
  if (typeof value === 'string') return value
  try {
    return Buffer.from(value).toString('utf8')
  } catch {
    return String(value)
  }
}

function biliRequestHeaders(cookie = ''): Record<string, string> {
  const headers: Record<string, string> = {
    Referer: 'https://www.bilibili.com/',
    'User-Agent': UA,
  }
  if (cookie.trim()) headers.Cookie = cookie.trim()
  return headers
}

function assertLocalMedia(src: string) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) && !/^[a-zA-Z]:[\\/]/.test(src)) {
    throw Object.assign(new Error('FFmpeg 只读取已通过安全校验下载的本地媒体文件'), {
      kind: 'unsafe-url',
    })
  }
}

export function parseProbe(stderr: string): { durationSec: number | null; hasAudio: boolean } {
  const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
  const durationSec = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null
  const hasAudio = /Stream.*Audio:/i.test(stderr)
  return { durationSec, hasAudio }
}

/** 探测时长与是否有音轨：只接受本地文件（URL 必须先经 downloadGuardedMedia 落盘）。 */
export async function probeMedia(
  run: RunFfmpeg,
  src: string,
  { timeoutMs = 30000 }: { timeoutMs?: number } = {},
) {
  assertLocalMedia(src)
  const args = ['-hide_banner', '-i', src, '-t', '0', '-f', 'null', '-']
  let stderr = ''
  try {
    const r = await run(args, { timeoutMs })
    stderr = textOf(r?.stderr)
  } catch (e: any) {
    stderr = textOf(e?.stderr) || String(e?.message || '')
  }
  return parseProbe(stderr)
}

/** 抽音轨 → 16kHz 单声道 PCM16 WAV（V2 内置 ASR 服务直接吃这个格式）。只接受本地文件。 */
export async function extractAudioWav(
  run: RunFfmpeg,
  src: string,
  {
    timeoutMs = 300000,
    maxBytes = 30 * 1024 * 1024,
    maxSeconds = 900,
  }: { timeoutMs?: number; maxBytes?: number; maxSeconds?: number } = {},
) {
  assertLocalMedia(src)
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-i',
    src,
    '-t',
    String(Math.max(1, Number(maxSeconds) || 900)),
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-f',
    'wav',
    'pipe:1',
  ]
  let r: any
  try {
    r = await run(args, { timeoutMs })
  } catch (e: any) {
    const err: any = new Error(
      `抽音轨失败（无音轨或解码失败）: ${textOf(e?.stderr).slice(-200) || e?.message || ''}`,
    )
    err.kind = 'no-audio'
    throw classifyError(err)
  }
  const buf = Buffer.from(r?.stdout || [])
  if (buf.length < 44 || buf.length > maxBytes) {
    const err: any = new Error('抽音轨失败（无音轨或音频超出上限）')
    err.kind = 'no-audio'
    throw classifyError(err)
  }
  return buf
}

/** 从本地视频抽一帧（JPEG）。失败返回 null，不抛。 */
export async function grabFrame(
  run: RunFfmpeg,
  src: string,
  at: number,
  {
    width = 512,
    timeoutMs = 15000,
    maxBytes = 2 * 1024 * 1024,
  }: { width?: number; timeoutMs?: number; maxBytes?: number } = {},
): Promise<Buffer | null> {
  assertLocalMedia(src)
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-ss',
    String(at),
    '-i',
    src,
    '-frames:v',
    '1',
    '-an',
    '-vf',
    `scale=${width}:-2`,
    '-q:v',
    '3',
    '-f',
    'image2',
    '-c:v',
    'mjpeg',
    'pipe:1',
  ]
  try {
    const r = await run(args, { timeoutMs })
    const buf = Buffer.from(r?.stdout || [])
    if (buf.length > 500 && buf.length <= maxBytes && buf[0] === 0xff && buf[1] === 0xd8) {
      return buf
    }
  } catch {}
  return null
}

/** 逐跳校验重定向并读取受大小上限约束的响应体；重定向到内网地址时由 fetchGuarded 直接拒绝。 */
async function readResponseCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const tooBig = () => {
    const err: any = new Error(`媒体超过下载上限 ${Math.max(1, Math.round(maxBytes / 1024 / 1024))}MB`)
    err.code = 'TOO_BIG'
    return classifyError(err)
  }
  const declared = Number(res.headers.get('content-length') || 0)
  if (declared && declared > maxBytes) {
    try {
      await res.body?.cancel()
    } catch {}
    throw tooBig()
  }
  const chunks: Buffer[] = []
  let total = 0
  if (res.body) {
    const reader = res.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const buf = Buffer.from(value)
        total += buf.length
        if (total > maxBytes) {
          try {
            await reader.cancel()
          } catch {}
          throw tooBig()
        }
        chunks.push(buf)
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {}
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > maxBytes) throw tooBig()
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

const MEDIA_DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024

/** 通过 fetchGuarded 逐跳校验公网地址后下载媒体到本地，供 FFmpeg 读取（不在 FFmpeg 内直接访问 URL）。 */
export async function downloadGuardedMedia(
  url: string,
  dest: string,
  options: {
    headers?: Record<string, string>
    maxBytes?: number
    timeoutMs?: number
    fetchImpl?: typeof fetch
  } = {},
): Promise<{ path: string; bytes: number; contentType: string | null }> {
  const maxBytes = Math.min(options.maxBytes ?? MEDIA_DOWNLOAD_MAX_BYTES, MEDIA_DOWNLOAD_MAX_BYTES)
  const res = await fetchGuarded(url, {
    timeoutMs: options.timeoutMs ?? 120000,
    headers: options.headers,
    fetchImpl: options.fetchImpl,
  })
  if (!res.ok) {
    try {
      await res.body?.cancel()
    } catch {}
    const err: any = new Error(`下载媒体失败: HTTP ${res.status}`)
    err.status = res.status
    throw classifyError(err)
  }
  const buf = await readResponseCapped(res, maxBytes)
  mkdirSync(dirname(dest), { recursive: true })
  const tmp = `${dest}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, buf)
    renameSync(tmp, dest)
  } catch (e) {
    try {
      rmSync(tmp, { force: true })
    } catch {}
    throw e
  }
  return { path: dest, bytes: buf.length, contentType: res.headers.get('content-type') || null }
}

/** 均匀取帧时间点（避开片头片尾）。 */
export function frameTimes(durationSec: number, count = 6): number[] {
  const d = Number(durationSec) || 0
  if (!Number.isFinite(d) || !(d > 0)) return []
  const n = Math.max(1, Math.min(12, Math.round(Number(count) || 6)))
  const out: number[] = []
  for (let i = 0; i < n; i++) {
    const p = n === 1 ? 0.5 : 0.05 + (0.9 * i) / (n - 1)
    out.push(Math.min(Math.max(0, Math.round(d * p)), Math.max(0, Math.floor(d) - 1)))
  }
  return [...new Set(out)]
}

/** 挑一路流来抽帧：优先 H.264（兼容性最好）、短边不低于 480、带宽最低的那路。 */
export function pickVideoStream(list: any[] = []): any | null {
  const ok = (list || []).filter((v) => v && v.baseUrl)
  if (!ok.length) return null
  const avc = ok.filter((v) => /^avc/i.test(String(v.codecs || '')))
  const pool = avc.length ? avc : ok
  const decent = pool.filter((v) => Math.min(Number(v.width) || 0, Number(v.height) || 0) >= 480)
  return (decent.length ? decent : pool).slice().sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0))[0] || null
}

/* ---------------- B 站接口（公开 Web API，可选 Cookie） ---------------- */

async function biliJson(
  path: string,
  params: Record<string, any>,
  cookie = '',
  options: { fetchImpl?: typeof fetch } = {},
): Promise<any> {
  const url = new URL('https://api.bilibili.com' + path)
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  }
  const headers: Record<string, string> = {
    'User-Agent': UA,
    Referer: 'https://www.bilibili.com/',
  }
  if (cookie.trim()) headers.Cookie = cookie.trim()
  const fetchImpl = options.fetchImpl ?? fetch
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15000) })
  if (!res.ok) {
    const err: any = new Error(`B站接口 HTTP ${res.status}`)
    err.status = res.status
    throw classifyError(err)
  }
  const data: any = await res.json()
  if (data?.code !== 0) throw new Error(`B站接口错误 ${data?.code}: ${data?.message || ''}`)
  return data.data
}

/**
 * 解析 B 站短链：仅接受 B 站短链 / B 站域名，逐跳校验公网地址并确认跳转后仍是 B 站域名。
 * 不再把任意 URL 交给 fetch 自动跟随，避免 `?b23.tv` 之类的输入把请求引向内网。
 */
export async function resolveBiliShort(
  url: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; maxHops?: number } = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 10000
  const maxHops = options.maxHops ?? 5
  let current = String(url || '').trim()
  if (/^(?:b23\.tv|bili2233\.cn)\//i.test(current)) current = 'https://' + current
  for (let hop = 0; hop <= maxHops; hop++) {
    let parsed: URL
    try {
      parsed = new URL(current)
    } catch {
      throw new Error('短链地址无效')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('短链只支持 http/https')
    }
    const host = bareHost(parsed.hostname)
    if (hop === 0 && !SHORT_LINK_HOSTS.has(host) && !isBiliHost(host)) {
      throw new Error('不是 B 站短链')
    }
    await assertPublicUrl(current)
    let res: Response
    try {
      res = await fetchImpl(current, {
        redirect: 'manual',
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (e: any) {
      throw new Error(`短链解析失败: ${e?.message || e}`)
    }
    const loc = res.headers.get('location')
    if (loc) {
      try {
        await res.body?.cancel()
      } catch {}
      const next = new URL(loc, current).href
      const nextHost = bareHost(new URL(next).hostname)
      if (!SHORT_LINK_HOSTS.has(nextHost) && !isBiliHost(nextHost)) {
        throw new Error('短链跳转到了非 B 站地址')
      }
      if (isBiliHost(nextHost) && findVideoId(next)) return next
      current = next
      continue
    }
    const finalUrl = res.url && res.url !== current ? res.url : current
    const finalHost = bareHost(new URL(finalUrl).hostname)
    if (isBiliHost(finalHost) && findVideoId(finalUrl)) return finalUrl
    if (hop > 0 && isBiliHost(finalHost)) return finalUrl
    throw new Error('短链未能解析')
  }
  throw new Error('短链重定向次数太多')
}

export async function biliView(
  { bvid, aid }: { bvid?: string; aid?: number },
  cookie = '',
  options: { fetchImpl?: typeof fetch } = {},
) {
  const data = await biliJson('/x/web-interface/view', { bvid, aid }, cookie, options)
  return {
    bvid: String(data?.bvid || bvid || ''),
    aid: Number(data?.aid) || aid || 0,
    cid: Number(data?.cid) || 0,
    title: String(data?.title || ''),
    desc: String(data?.desc || ''),
    duration: Number(data?.duration) || 0,
    author: String(data?.owner?.name || ''),
    pages: Array.isArray(data?.pages)
      ? data.pages.map((p: any) => ({
          cid: Number(p?.cid) || 0,
          page: Number(p?.page) || 0,
          part: String(p?.part || ''),
          duration: Number(p?.duration) || 0,
        }))
      : [],
  }
}

function formatSubtitle(body: any): string {
  if (!Array.isArray(body)) return ''
  return body
    .map((x: any) => {
      const t = Math.max(0, Math.floor(Number(x?.from) || 0))
      const mm = String(Math.floor(t / 60)).padStart(2, '0')
      const ss = String(t % 60).padStart(2, '0')
      return `[${mm}:${ss}] ${String(x?.content || '').trim()}`
    })
    .filter((line) => line.length > 7)
    .join('\n')
    .slice(0, 20000)
}

export async function biliSubtitle(
  { bvid, cid }: { bvid: string; cid: number },
  cookie = '',
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ text: string; language: string | null }> {
  const data = await biliJson('/x/player/v2', { bvid, cid }, cookie, options)
  const list = data?.subtitle?.subtitles || []
  if (!Array.isArray(list) || !list.length) return { text: '', language: null }
  const picked = list.find((s: any) => /zh/i.test(String(s?.lan || ''))) || list[0]
  let url = String(picked?.subtitle_url || '')
  if (!url) return { text: '', language: null }
  if (url.startsWith('//')) url = 'https:' + url
  const res = await fetchGuarded(url, {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
    timeoutMs: 15000,
    fetchImpl: options.fetchImpl,
  })
  if (!res.ok) return { text: '', language: null }
  const json: any = await res.json()
  return { text: formatSubtitle(json?.body), language: String(picked?.lan || '') || null }
}

export async function biliPlayurl(
  { bvid, cid }: { bvid: string; cid: number },
  cookie = '',
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ video: any[]; audio: any[] }> {
  const data = await biliJson(
    '/x/player/playurl',
    { bvid, cid, qn: 32, fnval: 16, fourk: 0 },
    cookie,
    options,
  )
  const video = (data?.dash?.video || []).map((v: any) => ({
    baseUrl: v?.baseUrl || v?.base_url || '',
    codecs: v?.codecs || '',
    width: Number(v?.width) || 0,
    height: Number(v?.height) || 0,
    bandwidth: Number(v?.bandwidth) || 0,
  }))
  const audio = (data?.dash?.audio || []).map((a: any) => ({
    baseUrl: a?.baseUrl || a?.base_url || '',
    bandwidth: Number(a?.bandwidth) || 0,
  }))
  return { video, audio }
}

/* ---------------- 引擎工厂 ---------------- */

export interface EngineOptions {
  ctx: any
  log?: (message: string) => void
  cache: any
  /** 可选：仅供测试注入受控 fetch；生产默认使用带逐跳公网校验的 fetchGuarded。 */
  fetchImpl?: typeof fetch
}

export function createEngine({ ctx, log = () => {}, cache, fetchImpl }: EngineOptions) {
  const s = () => ctx.config || {}
  const full = () => ctx.root?.config || {}
  let lastError: { at: string; message: string } | null = null
  const mediaDir = () => ctx.dataDir('media')
  const tempMediaPath = (key8: string, tag: string) =>
    join(mediaDir(), `${key8}-${tag}-${randomBytes(6).toString('hex')}.bin`)

  const ffmpegOf = (): any => ctx.ffmpeg || (typeof ctx.get === 'function' ? ctx.get('ffmpeg') : null)

  function makeRunner(): { run: RunFfmpeg; available: boolean } {
    const svc = ffmpegOf()
    if (svc && typeof svc.run === 'function') {
      return { run: (args, opts) => svc.run(args, opts), available: true }
    }
    return {
      available: false,
      run: async () => {
        throw Object.assign(new Error('未找到 FFmpeg 服务（请启用内置 FFmpeg 插件）'), {
          kind: 'no-ffmpeg',
        })
      },
    }
  }

  const cookie = () => String(s().biliCookie || '')

  async function cacheIdentity(inp: NormalizedInput): Promise<string> {
    // 短链在进入这里之前已解析为 bilibili 输入；这里不再发起网络请求。
    if (inp.kind === 'bilibili-short') return `short:${inp.url}`
    if (inp.kind === 'bilibili') return `bili:${inp.bvid || 'av' + inp.aid}:p${inp.p || 1}`
    if (inp.kind === 'qq-voice') {
      // 平台与机器人选择都纳入身份：显式 bot 与未指定 bot 的结果互不复用，避免跨 bot 串用缓存。
      return `ptt:${inp.platform || '*'}:${inp.botId || '*'}:${inp.messageId}`
    }
    if (inp.kind === 'local') {
      let extra = ''
      try {
        const st = statSync(inp.path as string)
        extra = `:${st.mtimeMs}:${st.size}`
      } catch {}
      return `local:${inp.path}${extra}`
    }
    try {
      const u = new URL(inp.url as string)
      for (const k of [...u.searchParams.keys()]) {
        if (URL_TRACKING_PARAMS.has(k)) u.searchParams.delete(k)
      }
      u.hash = ''
      return `url:${u.origin}${u.pathname}${u.search}`
    } catch {
      return `url:${inp.url}`
    }
  }

  function limitsCheck(meta: any, inp: NormalizedInput) {
    const c = s()
    if (meta.durationSec && c.maxDurationSec > 0 && meta.durationSec > c.maxDurationSec) {
      const e: any = new Error(`视频时长 ${Math.round(meta.durationSec)}s 超过上限 ${c.maxDurationSec}s`)
      e.code = 'TOO_LONG'
      throw classifyError(e)
    }
    let size: number | null = Number(meta.sizeBytes) > 0 ? Number(meta.sizeBytes) : null
    if (inp.kind === 'local') {
      // 本地文件按当前实际大小校验（缓存命中路径也走这里，限额变化会立即生效）。
      try {
        size = statSync(inp.path as string).size
      } catch (e: any) {
        if (e.code === 'ENOENT') throw e
      }
    }
    if (size != null) meta.sizeBytes = size
    if (size != null && c.maxSizeMB > 0 && size > c.maxSizeMB * 1024 * 1024) {
      const e: any = new Error(`文件 ${(size / 1024 / 1024).toFixed(1)}MB 超过上限 ${c.maxSizeMB}MB`)
      e.code = 'TOO_BIG'
      throw classifyError(e)
    }
  }

  function keywordHit(text: string): boolean {
    const kws = String(s().visualKeywords || '')
      .split(/[,，\n]/)
      .map((x) => x.trim())
      .filter(Boolean)
    return kws.some((k) => String(text || '').includes(k))
  }

  async function grabFrames(
    inp: NormalizedInput,
    meta: any,
    times: number[],
    tempPath: (tag: string) => string,
  ) {
    const c = s()
    const { run } = makeRunner()
    const opts = { width: Number(c.frameWidth) || 512, timeoutMs: 15000 }
    let src = ''
    if (inp.kind === 'bilibili') {
      const info = meta.__info
      const play = await biliPlayurl({ bvid: info.bvid, cid: meta.__cid || info.cid }, cookie(), { fetchImpl })
      const stream = pickVideoStream(play.video)
      if (!stream?.baseUrl) {
        const e: any = new Error('playurl 没有可用视频流')
        e.kind = 'no-stream'
        throw classifyError(e)
      }
      const dl = await downloadGuardedMedia(stream.baseUrl, tempPath('video'), {
        headers: biliRequestHeaders(cookie()),
        maxBytes: Math.min(MEDIA_DOWNLOAD_MAX_BYTES, 300 * 1024 * 1024),
        timeoutMs: 180000,
        fetchImpl,
      })
      src = dl.path
      meta.width = stream.width || null
      meta.height = stream.height || null
    } else if (inp.kind === 'local') {
      src = inp.path as string
    } else if (inp.kind === 'url') {
      src = String(meta.__localPath || '')
      if (!src) {
        const e: any = new Error('远程视频尚未通过安全下载，无法抽帧')
        e.kind = 'no-stream'
        throw classifyError(e)
      }
    } else {
      const e: any = new Error(`该输入类型不支持抽帧: ${inp.kind}`)
      e.kind = 'no-stream'
      throw classifyError(e)
    }
    const frames: Array<{ tSec: number; buf: Buffer | null }> = []
    for (const t of times) {
      frames.push({ tSec: t, buf: await grabFrame(run, src, t, opts) })
    }
    if (!frames.some((f) => f.buf)) {
      const e: any = new Error('所有抽帧都失败')
      e.kind = 'no-frames'
      throw classifyError(e)
    }
    return frames
  }

  async function saveFrameFiles(key8: string, frames: Array<{ tSec: number; buf: Buffer | null }>) {
    const dir = ctx.dataDir('frames', key8)
    mkdirSync(dir, { recursive: true })
    return frames.map((f, i) => {
      if (!f.buf) return { tSec: f.tSec, path: null }
      const p = join(dir, `${String(i + 1).padStart(2, '0')}.jpg`)
      writeFileSync(p, f.buf)
      return { tSec: f.tSec, path: p, width: null, height: null }
    })
  }

  async function runVisual(
    inp: NormalizedInput,
    meta: any,
    key8: string,
    options: any,
    tried: any[],
    chosen: Set<string>,
    tempPath: (tag: string) => string,
  ) {
    const c = s()
    const ff = makeRunner()
    if (!ff.available) {
      tried.push({ route: 'frames', ok: false, note: '未找到 FFmpeg 服务' })
      return null
    }
    if (!meta.durationSec) {
      tried.push({ route: 'frames', ok: false, note: '未知时长，无法定位抽帧点' })
      return null
    }
    const t0 = Date.now()
    let frames: Array<{ tSec: number; buf: Buffer | null }>
    try {
      frames = await grabFrames(
        inp,
        meta,
        frameTimes(meta.durationSec, Number(c.frameCount) || 6),
        tempPath,
      )
    } catch (e: any) {
      tried.push({ route: 'frames', ok: false, note: e.message, ms: Date.now() - t0 })
      return null
    }
    const bufs = frames.filter((f) => f.buf).map((f) => f.buf as Buffer)
    const title = meta.title || inp.raw || '未知视频'
    const prompt =
      String(c.visualPrompt || '').trim() ||
      `这是一个视频的若干张截图（标题《${title}》，时长约 ${Math.round(meta.durationSec)} 秒）。` +
        `请根据画面推断这个视频讲了什么，用3~6句中文概括内容、场景与可能的主题。` +
        `按时间顺序理解，只描述看得见的内容，不要编造。`
    let description = ''
    try {
      const out = await ctx.ask({
        module: 'video-understand',
        system: '你是视频画面描述助手。只描述截图中可见的场景、文字与动作；区分各帧时间点，不确定就说明不确定。',
        text:
          `${prompt}\n` +
          `${meta.author ? `作者: ${meta.author}\n` : ''}` +
          `各帧时间点（秒）：${bufs.length ? frames.filter((f) => f.buf).map((f) => f.tSec).join('、') : ''}`,
        images: bufs.map((buf) => ({ data: buf.toString('base64'), mediaType: 'image/jpeg' })),
        maxTokens: Number(c.visualMaxTokens) || 1000,
      })
      description = String(out || '').trim()
    } catch (e: any) {
      tried.push({ route: 'frames:vision', ok: false, note: classifyError(e).message, ms: Date.now() - t0 })
    }
    const ok = Boolean(description)
    tried.push({ route: 'frames', ok, note: ok ? undefined : '视觉模型没有返回画面描述', ms: Date.now() - t0 })
    if (!ok) return null
    chosen.add('frames')
    const outFrames = options.saveFrames ? await saveFrameFiles(key8, frames) : []
    return { description, frames: outFrames }
  }

  async function runAsr(
    inp: NormalizedInput,
    meta: any,
    options: any,
    tried: any[],
    chosen: Set<string>,
    tempPath: (tag: string) => string,
  ) {
    const c = s()
    const ff = makeRunner()
    if (!ff.available) {
      tried.push({ route: 'asr', ok: false, note: '未找到 FFmpeg 服务' })
      return null
    }
    const asr = typeof ctx.get === 'function' ? ctx.get('asr') : null
    if (!asr || typeof asr.recognize !== 'function') {
      tried.push({ route: 'asr', ok: false, note: '未启用内置语音识别（ASR）服务' })
      return null
    }
    const t0 = Date.now()
    const maxSeconds = Math.max(30, Math.min(900, Number(c.maxAsrSeconds) || 900))
    let wav: Buffer
    try {
      if (inp.kind === 'bilibili') {
        const info = meta.__info
        const play = await biliPlayurl({ bvid: info.bvid, cid: meta.__cid || info.cid }, cookie(), { fetchImpl })
        const audio = [...play.audio].sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0))[0]
        if (!audio?.baseUrl) {
          const e: any = new Error('playurl 没有可用音轨')
          e.kind = 'no-audio'
          throw classifyError(e)
        }
        const dl = await downloadGuardedMedia(audio.baseUrl, tempPath('audio'), {
          headers: biliRequestHeaders(cookie()),
          maxBytes: Math.min(MEDIA_DOWNLOAD_MAX_BYTES, 200 * 1024 * 1024),
          timeoutMs: 180000,
          fetchImpl,
        })
        wav = await extractAudioWav(ff.run, dl.path, { maxSeconds })
      } else {
        const src = (inp.kind === 'local' ? inp.path : meta.__localPath) as string
        if (!src) {
          const e: any = new Error('远程视频尚未通过安全下载，无法转写')
          e.kind = 'no-stream'
          throw classifyError(e)
        }
        if (inp.kind === 'local' || inp.kind === 'url') {
          if (meta.hasAudio === false) {
            const e: any = new Error('该文件没有音轨')
            e.kind = 'no-audio'
            throw classifyError(e)
          }
        }
        wav = await extractAudioWav(ff.run, src, { maxSeconds })
      }
    } catch (e: any) {
      tried.push({ route: 'asr', ok: false, note: e.message, ms: Date.now() - t0 })
      return null
    }
    let text = ''
    try {
      const r = await asr.recognize({ read: async () => wav }, false)
      text = String(r?.text || '').trim()
    } catch (e: any) {
      tried.push({ route: 'asr:recognize', ok: false, note: classifyError(e).message, ms: Date.now() - t0 })
    }
    const ok = Boolean(text)
    tried.push({ route: 'asr', ok, note: ok ? undefined : '语音识别没有返回文字', ms: Date.now() - t0 })
    if (!ok) return null
    chosen.add('asr')
    return { text, source: 'asr', language: options.language || c.asrLanguage || null }
  }

  async function runPtt(inp: NormalizedInput, tried: any[], chosen: Set<string>) {
    const t0 = Date.now()
    try {
      const bots = (typeof ctx.bots?.list === 'function' ? ctx.bots.list() : []) as any[]
      const candidates = bots.filter(
        (b) =>
          b &&
          typeof b.internal === 'function' &&
          (!inp.platform || b.platform === inp.platform) &&
          (!inp.botId || b.id === inp.botId),
      )
      if (!candidates.length) throw new Error('没有可用的 QQ 机器人客户端')
      const params = { message_id: Number(inp.messageId) || inp.messageId }
      let text = ''
      let lastErr: any = null
      for (const bot of candidates) {
        try {
          const r = await bot.internal('fetch_ptt_text', params, { timeoutMs: 20000 })
          text = String(r?.text || '').trim()
          if (text) break
        } catch (e) {
          lastErr = e
        }
      }
      if (!text) throw lastErr || new Error('fetch_ptt_text 返回为空')
      tried.push({ route: 'ptt', ok: true, ms: Date.now() - t0 })
      chosen.add('ptt')
      return { text, source: 'ptt', language: null }
    } catch (e: any) {
      tried.push({ route: 'ptt', ok: false, note: classifyError(e).message, ms: Date.now() - t0 })
      return null
    }
  }

  /** understand(input, options?) → Promise<结构化结果>。全部路线失败时抛最后一个错误。 */
  async function understand(input: any, options: any = {}) {
    const c = s()
    if (c.enabled === false) throw new Error('视频理解已关闭')
    const chosen = new Set<string>()
    const tried: any[] = []
    const tempFiles: string[] = []
    try {
      const parsed = normalizeInput(input)
      const originalRaw = parsed.raw
      let inp = parsed
      if (inp.kind === 'bilibili-short') {
        // 生成缓存键之前解析短链并更新实际处理输入，后续进入和 BV 输入相同的元数据 / 字幕路径。
        const realUrl = await resolveBiliShort(inp.url || '', { fetchImpl })
        const resolved = normalizeInput(realUrl)
        if (resolved.kind !== 'bilibili') {
          const e: any = new Error('短链未指向可识别的 B 站视频')
          e.code = 'NO_RESULT'
          throw classifyError(e)
        }
        // 保留原始短链用于结果展示。
        inp = { ...resolved, raw: originalRaw }
      }
      const identity = await cacheIdentity(inp)
      const key8 = resultCacheKey(identity, c, options)
      if (c.cacheEnabled !== false) {
        const hit = cache.get(key8, (Number(c.cacheTtlHours) || 0) * 3600)
        if (hit) {
          // 缓存键不含时长/体积限额：命中返回前按当前限额与当前文件大小重新校验。
          limitsCheck(hit.meta || {}, inp)
          return hit
        }
      }
      const tempPath = (tag: string) => {
        const p = tempMediaPath(key8, tag)
        tempFiles.push(p)
        return p
      }

      const meta: any = {
        durationSec: null,
        sizeBytes: null,
        mime: null,
        platform: null,
        title: null,
        sourceUrl: null,
        width: null,
        height: null,
      }
      const ff = makeRunner()
      if (inp.kind === 'bilibili') {
        meta.platform = 'bilibili'
        const info = await biliView({ bvid: inp.bvid, aid: inp.aid }, cookie(), { fetchImpl })
        const pageIndex = Math.max(0, Math.min(info.pages.length - 1, (Number(inp.p) || 1) - 1))
        const page = info.pages[pageIndex]
        const cid = page?.cid || info.cid
        meta.__info = info
        meta.__cid = cid
        meta.title = page?.part && info.pages.length > 1 ? `${info.title} - ${page.part}` : info.title || null
        meta.author = info.author || null
        meta.durationSec = Number(page?.duration || info.duration) || null
        meta.sourceUrl = info.bvid ? `https://www.bilibili.com/video/${info.bvid}` : null
      } else if (inp.kind === 'local') {
        meta.platform = 'local'
        if (!existsSync(inp.path as string)) {
          const e: any = new Error(`文件不存在: ${inp.path}`)
          e.code = 'ENOENT'
          throw classifyError(e)
        }
        meta.mime = (inp.path as string).toLowerCase().endsWith('.mp4') ? 'video/mp4' : null
        if (ff.available) {
          const p = await probeMedia(ff.run, inp.path as string)
          meta.durationSec = p.durationSec
          meta.hasAudio = p.hasAudio
        }
      } else if (inp.kind === 'url') {
        meta.platform = 'url'
        meta.sourceUrl = inp.url
        if (ff.available) {
          // SSRF 防护：逐跳校验公网地址并下载到本地，FFmpeg 只读取本地文件，不会自行跟随重定向。
          const maxBytes =
            c.maxSizeMB > 0
              ? Math.min(c.maxSizeMB * 1024 * 1024, MEDIA_DOWNLOAD_MAX_BYTES)
              : MEDIA_DOWNLOAD_MAX_BYTES
          const dl = await downloadGuardedMedia(inp.url as string, tempPath('source'), {
            headers: { 'User-Agent': UA },
            maxBytes,
            timeoutMs: 120000,
            fetchImpl,
          })
          meta.__localPath = dl.path
          meta.sizeBytes = dl.bytes
          meta.mime = dl.contentType
          const p = await probeMedia(ff.run, dl.path)
          meta.durationSec = p.durationSec
          meta.hasAudio = p.hasAudio
        }
      }
      limitsCheck(meta, inp)

      let transcript: any = { text: '', source: null, language: null, segments: [] }
      let visual: any = { description: null, frames: [] }
      const events: any[] = []
      const cost: any = { estimatedTokens: null, actualTokens: null, note: '' }

      if (inp.kind === 'qq-voice') {
        const r = await runPtt(inp, tried, chosen)
        if (r) transcript = { text: r.text, source: 'asr', language: null, segments: [] }
      } else {
        // 1) 字幕（仅 B站）
        if (inp.kind === 'bilibili' && c.preferSubtitle !== false) {
          const t0 = Date.now()
          try {
            const sub = await biliSubtitle(
              { bvid: meta.__info.bvid, cid: meta.__cid || meta.__info.cid },
              cookie(),
              { fetchImpl },
            )
            if (sub.text) {
              transcript = { text: sub.text, source: 'subtitle', language: sub.language, segments: [] }
              tried.push({ route: 'subtitle', ok: true, ms: Date.now() - t0 })
              chosen.add('subtitle')
            } else {
              tried.push({ route: 'subtitle', ok: false, note: '没有可用字幕', ms: Date.now() - t0 })
            }
          } catch (e: any) {
            tried.push({ route: 'subtitle', ok: false, note: classifyError(e).message, ms: Date.now() - t0 })
          }
        }
        // 2) ASR（无字幕时）
        if (!transcript.text && c.preferAsr !== false) {
          const r = await runAsr(inp, meta, options, tried, chosen, tempPath)
          if (r) transcript = { text: r.text, source: 'asr', language: r.language, segments: [] }
        }
        // 3) 抽帧 + VLM：显式 needsVisual / 关键词命中 / 全无文字兜底
        const wantVisual =
          options.needsVisual === true ||
          keywordHit(`${meta.title || ''} ${meta.author || ''}`) ||
          (!transcript.text && c.autoVisual !== false)
        if (wantVisual) {
          const r = await runVisual(inp, meta, key8, options, tried, chosen, tempPath)
          if (r) visual = { description: r.description, frames: r.frames }
        }
      }

      // 全空 = 失败
      if (!transcript.text && !visual.description) {
        const last = tried.filter((t) => !t.ok).pop()
        const e: any = new Error(
          `所有路线都没拿到结果${last ? `（最后失败: ${last.route} — ${last.note || ''}）` : ''}`,
        )
        e.code = 'NO_RESULT'
        e.tried = tried
        throw classifyError(e)
      }

      const result = {
        input: { kind: inp.kind === 'bilibili-short' ? 'bilibili' : inp.kind, raw: inp.raw },
        meta: {
          durationSec: meta.durationSec,
          sizeBytes: meta.sizeBytes ?? null,
          mime: meta.mime ?? null,
          platform: meta.platform,
          title: meta.title ?? null,
          author: meta.author ?? null,
          sourceUrl: meta.sourceUrl ?? null,
        },
        transcript,
        visual,
        events,
        route: {
          chosen: [...chosen].join('+') || 'none',
          tried,
          fallbackReason: tried.some((t) => !t.ok)
            ? tried
                .filter((t) => !t.ok)
                .map((t) => `${t.route}: ${t.note || '失败'}`)
                .join('; ')
            : null,
        },
        cost,
      }
      if (c.cacheEnabled !== false) {
        cache.put(key8, result)
        cache.trim(Number(c.cacheMaxEntries) || 200)
      }
      return result
    } catch (e: any) {
      lastError = { at: new Date().toISOString(), message: classifyError(e).message }
      throw e
    } finally {
      for (const file of tempFiles) {
        try {
          rmSync(file, { force: true })
        } catch {}
      }
    }
  }

  /** supports(input) → 该输入可走的路线与原因（同步、零网络开销；b23 短链按可解析算）。 */
  function supports(input: any) {
    const c = s()
    const ff = makeRunner().available
    const asr = typeof ctx.get === 'function' ? ctx.get('asr') : null
    let inp: NormalizedInput
    try {
      inp = normalizeInput(input)
    } catch (e: any) {
      return { input: { kind: 'unknown', raw: String(input) }, routes: [], error: e.message }
    }
    const isBili = inp.kind === 'bilibili' || inp.kind === 'bilibili-short'
    const routes: any[] = []
    if (inp.kind === 'qq-voice') {
      const hasBot = ((ctx.bots?.list?.() as any[]) || []).some(
        (b) => b && typeof b.internal === 'function',
      )
      routes.push({ route: 'ptt', ok: hasBot, reason: hasBot ? '' : '没有可用的 QQ 机器人客户端' })
    } else {
      routes.push({
        route: 'subtitle',
        ok: isBili && c.preferSubtitle !== false,
        reason: isBili ? (c.preferSubtitle === false ? '已关闭字幕路线' : '') : '仅 B站视频有字幕路线',
      })
      routes.push({
        route: 'asr',
        ok: ff && Boolean(asr?.recognize) && c.preferAsr !== false,
        reason: !ff ? '未找到 FFmpeg 服务' : !asr?.recognize ? '未启用 ASR 服务' : c.preferAsr === false ? '已关闭 ASR 路线' : '',
      })
      routes.push({ route: 'frames', ok: ff, reason: ff ? '' : '未找到 FFmpeg 服务' })
    }
    return { input: { kind: inp.kind === 'bilibili-short' ? 'bilibili' : inp.kind, raw: inp.raw }, routes }
  }

  /** estimate(input, options?) → 预计路线 / token 区间 / 耗时档位（只给档位，不伪精确）。 */
  async function estimate(input: any, options: any = {}) {
    const c = s()
    let inp: NormalizedInput
    try {
      inp = normalizeInput(input)
    } catch (e: any) {
      return { error: e.message }
    }
    if (inp.kind === 'qq-voice') {
      return {
        input: { kind: inp.kind, raw: inp.raw },
        route: 'ptt',
        estimatedTokens: null,
        time: '秒级',
        note: 'QQ 服务端转写，不消耗模型 token',
      }
    }
    let durationSec: number | null = null
    let hasSubtitle: boolean | null = null
    if (inp.kind === 'bilibili' || inp.kind === 'bilibili-short') {
      try {
        const real =
          inp.kind === 'bilibili-short'
            ? normalizeInput(await resolveBiliShort(inp.url as string, { fetchImpl }))
            : inp
        if (real.kind !== 'bilibili') throw new Error('短链未指向可识别的 B 站视频')
        const info = await biliView({ bvid: real.bvid, aid: real.aid }, cookie(), { fetchImpl })
        durationSec = Number(info.duration) || null
        hasSubtitle = c.preferSubtitle !== false
      } catch {
        /* 网络不可用时给通用档位 */
      }
    } else {
      if (inp.kind === 'url') {
        // 预估阶段只校验地址合法性，不拉取远程媒体：URL 不会交给 FFmpeg 读取。
        try {
          await assertPublicUrl(inp.url as string)
        } catch (e: any) {
          return { input: { kind: inp.kind, raw: inp.raw }, error: `无法访问该地址: ${classifyError(e).message}` }
        }
      } else if (inp.kind === 'local') {
        const ff = makeRunner()
        if (ff.available) {
          try {
            const p = await probeMedia(ff.run, inp.path as string, { timeoutMs: 15000 })
            durationSec = p.durationSec
          } catch {}
        }
      }
    }
    const ff = makeRunner().available
    const route = hasSubtitle ? 'subtitle' : ff ? 'asr+frames(按需)' : 'frames(需 ffmpeg)'
    const tokens = hasSubtitle
      ? { low: 0, high: 0 }
      : ff
        ? { low: (Number(c.frameCount) || 6) * 500, high: (Number(c.frameCount) || 6) * 1500 }
        : null
    const time = hasSubtitle
      ? '秒级'
      : durationSec
        ? durationSec > 1800
          ? '分钟级'
          : '十秒级'
        : '十秒级~分钟级'
    return {
      input: { kind: inp.kind === 'bilibili-short' ? 'bilibili' : inp.kind, raw: inp.raw },
      route,
      estimatedTokens: tokens,
      time,
      note: hasSubtitle
        ? '字幕命中时不调模型，仅拉字幕文本'
        : '抽帧+VLM 的 token 区间按每帧数百~一千估算，实际以模型计费为准',
    }
  }

  /** status() → 运行状态（同步）。 */
  function status() {
    const c = s()
    const svc = ffmpegOf()
    const asr = typeof ctx.get === 'function' ? ctx.get('asr') : null
    return {
      enabled: c.enabled !== false,
      ffmpeg: svc && typeof svc.path === 'function' ? svc.path() || null : svc ? 'service' : null,
      cache: { entries: cache.count(), ...cache.stats },
      channels: {
        visual: { ready: typeof ctx.ask === 'function' },
        asr: { ready: Boolean(asr?.recognize) },
      },
      lastError,
    }
  }

  /** 清缓存（连带帧文件与临时媒体目录）。 */
  function clearCache() {
    cache.clear()
    for (const name of ['frames', 'media']) {
      try {
        const dir = ctx.dataDir(name)
        for (const n of readdirSync(dir)) rmSync(join(dir, n), { recursive: true, force: true })
      } catch {
        /* 目录不存在就算了 */
      }
    }
    return { ok: true }
  }

  return { understand, supports, estimate, status, clearCache }
}