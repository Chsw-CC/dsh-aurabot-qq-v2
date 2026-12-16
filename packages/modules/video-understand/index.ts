// 内置模块：视频理解（基础能力，供其他模块 / 工具复用）。
// 三条主力路线：B站字幕提取 → ASR 语音识别 → 抽帧+视觉模型描述，统一 understand/supports/estimate/status
// 接口，内置路线降级与磁盘缓存。V2 版本收敛到内核服务（ctx.ask / ctx.get('asr') / ctx.ffmpeg），不再维护第二套第三方 HTTP 通道。
//
// 其他模块用法：
//   const vu = ctx.get<VideoUnderstandService>('video-understand')
//   const r = await vu.understand('BV1xx411c7mD')            // 或本地路径 / URL / { messageId }
//   vu.supports(input) / await vu.estimate(input) / vu.status()
import type { PluginContext } from '../../../src/types/plugin/ctx.ts'
import { Schema } from '../../sdk/index.ts'
import { defineTool, str, bool, type ToolContentBlock } from '../../../src/tools/index.ts'
import { groupOwnerTools } from '../../../src/chat/policy/rules/access.ts'
import { createCache } from './cache.ts'
import { createEngine, normalizeInput } from './engine.ts'

export const name = '视频理解'
export const version = '2.0.0'
export const botScoped = false
export const description =
  '可复用的视频理解基础模块：字幕 → ASR → 抽帧+VLM 三条路线自动路由降级，结果带磁盘缓存。其他插件通过 video-understand 服务调用 understand / supports / estimate / status。'
export const usage =
  '基础能力插件：默认开启但只在被工具或其他插件调用时工作，不主动做任何事。需要内置 **FFmpeg** 服务；ASR 路线使用内置 **语音识别** 服务，画面路线使用当前模型（ctx.ask）。'

export const config = Schema.object({
  enabled: Schema.boolean().default(true).title('启用视频理解'),
  maxDurationSec: Schema.number()
    .min(0)
    .max(86400)
    .step(1)
    .default(7200)
    .title('输入时长上限（秒，0 = 不限）'),
  maxSizeMB: Schema.number()
    .min(0)
    .max(102400)
    .step(1)
    .default(1024)
    .title('本地文件大小上限（MB，0 = 不限）'),
  preferSubtitle: Schema.boolean().default(true).title('优先 B 站字幕（零模型开销）'),
  preferAsr: Schema.boolean().default(true).title('无字幕时转写语音'),
  autoVisual: Schema.boolean().default(true).title('无文字时抽帧兜底'),
  visualKeywords: Schema.string().default('').title('自动抽帧关键词（逗号分隔，如 开箱,评测）'),
  frameCount: Schema.number().min(1).max(12).step(1).default(6).title('抽帧数'),
  frameWidth: Schema.number().min(128).max(1920).step(32).default(512).title('帧宽（像素）'),
  visualPrompt: Schema.string().default('').title('画面描述提示词（留空用内置）'),
  visualMaxTokens: Schema.number().min(100).max(8000).step(100).default(1000).title('描述最大 token'),
  asrLanguage: Schema.string().default('').title('识别语言提示（如 zh，留空自动）'),
  maxAsrSeconds: Schema.number()
    .min(30)
    .max(900)
    .step(30)
    .default(900)
    .title('单次 ASR 最长音频（秒）'),
  biliCookie: Schema.string().default('').title('B 站 Cookie（可选，用于字幕 / 清晰度）'),
  cacheEnabled: Schema.boolean().default(true).title('结果缓存（同一视频同样参数直接返回）'),
  cacheTtlHours: Schema.number().min(1).max(8760).step(1).default(168).title('缓存有效期（小时）'),
  cacheMaxEntries: Schema.number().min(10).max(10000).step(10).default(200).title('缓存条数上限'),
})

function isLocalSource(source: string): boolean {
  try {
    return normalizeInput(source).kind === 'local'
  } catch {
    return false
  }
}

/** 与 chat-tools 的 mayReadFile 保持同一套会话授权：主人私聊 / 主人发起的回合 / 群主人工具成员模式。 */
function mayReadLocalMedia(ctx: PluginContext, where: any): boolean {
  if (!where) return false
  if (where.level === 'full' || ctx.turnFromOwner?.(where.sessionId)) return true
  const chat = where.chat
  if (!chat || chat.kind !== 'group') return false
  const group = {
    ...chat,
    groupId: chat.groupId || (where.target?.type === 'group' ? where.target?.id : ''),
  }
  return groupOwnerTools(ctx.root.config, group) === 'members'
}

export function apply(ctx: PluginContext) {
  const cache = createCache({ dir: ctx.dataDir('cache'), log: (m) => ctx.logger.warn(m) })
  const engine = createEngine({ ctx, log: (m) => ctx.logger.info(m), cache })

  ctx.server.get(
    '/video-understand/status',
    () => ({ ok: true, status: engine.status() }),
    { access: 'panel' },
  )
  ctx.server.post('/video-understand/clear-cache', () => engine.clearCache(), { access: 'panel' })

  ctx.toolSummary?.('理解视频内容（B 站字幕 / 语音转写 / 抽帧画面）。')
  ctx.tool(
    (where) => {
      if (!['private', 'group'].includes(where.target?.type || '')) return []
      return [
        defineTool({
          name: 'video_understand',
          description:
            '理解一段视频的内容：支持 B 站 BV 号/链接（优先字幕）、本地视频文件路径、http(s) 视频链接。可自动转写语音并在没有文字时抽取画面让视觉模型概括。',
          properties: {
            source: str('视频输入：B 站 BV 号或链接 / 本地文件路径 / http(s) 链接'),
            needsVisual: bool('即使拿到字幕或转写文字，也额外抽帧让视觉模型看画面'),
            saveFrames: bool('是否把抽取的帧图片保存到数据目录'),
          },
          required: ['source'],
          slow: '正在理解这个视频…',
          render: (_args, value) => {
            const val = (value ?? {}) as { ok?: boolean; message?: string }
            return [
              {
                type: 'text',
                text: val.ok === false ? '✗ ' + (val.message || '视频理解失败') : val.message || '✓ 已理解视频',
              },
            ] as ToolContentBlock[]
          },
          execute: async ({ source, needsVisual, saveFrames }) => {
            const target = String(source || '').trim()
            if (!target) return { ok: false, message: '请提供视频来源（BV 号 / 链接 / 本地路径）' }
            if (isLocalSource(target) && !mayReadLocalMedia(ctx, where)) {
              return { ok: false, message: '当前会话没有读取本地文件的权限' }
            }
            try {
              const r = await engine.understand(target, {
                needsVisual: needsVisual === true,
                saveFrames: saveFrames === true,
              })
              const lines: string[] = []
              const title = r?.meta?.title ? `《${r.meta.title}》` : ''
              const dur = r?.meta?.durationSec ? `（${Math.round(r.meta.durationSec)} 秒）` : ''
              lines.push(`视频${title}${dur}，路线: ${r?.route?.chosen || 'none'}`)
              if (r?.transcript?.text) {
                const label = r.transcript.source === 'subtitle' ? '字幕' : '语音转写'
                lines.push(`【${label}】\n${String(r.transcript.text).slice(0, 4000)}`)
              }
              if (r?.visual?.description) lines.push(`【画面描述】\n${r.visual.description}`)
              return { ok: true, message: lines.join('\n'), result: r }
            } catch (e: any) {
              return { ok: false, message: e?.message || '视频理解失败' }
            }
          },
        }),
      ]
    },
    ['video_understand'],
  )

  ctx.provide('video-understand', engine)
  return engine
}