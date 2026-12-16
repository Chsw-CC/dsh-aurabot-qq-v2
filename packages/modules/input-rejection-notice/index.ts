// A generic input rejection does not identify which message or attachment caused it.
// Report repeated failures without deleting history, retrying, or changing providers.
//
// V2 适配要点：
// - 事件源仍是 DSH 的 session/event（ctx.harness.on），但会话到房间的映射改走 ctx.chat.chatOfSession；
// - 房间键形如 `group:123#qq/botId`，通知按房间所属的 platform/botId 找主人，多机器人互不串号；
// - 发送走 ctx.chat.sendText，由外层（发送开关 / 出站策略）统一把关，模块不自己拼 OneBot 调用。
import type { PluginContext } from '../../../src/types/plugin/ctx.ts'
import { roomOf, roomKey } from '../../../src/core/bot/room.ts'
import { accountOwners } from '../../../src/core/config/owners.ts'

export const name = '连续输入拒绝提醒'
export const description = '聊天连续被网关输入拒绝时提醒主人，不删除历史或自动重试'
export const usage =
  '当同一个会话连续两轮被网关以输入内容拒绝（SensitiveContentDetected）时，私聊提醒该机器人账号的主人检查旧历史或重开对话。不会自动重试、删除消息或切换模型。'
export const botScoped = false

export function isInputRejection(event: any): boolean {
  const reason = event?.data?.reason
  if (event?.type !== 'turn/end' || reason?.kind !== 'error') return false
  const error = reason.error || reason.failure
  return (
    ['INVALID_REQUEST', 'PI_AI_ERROR'].includes(error?.code) &&
    /\bSensitiveContentDetected\b/.test(error?.message || '')
  )
}

interface RejectionState {
  count: number
  alerted: boolean
  event?: any
  seq?: any
}

export function apply(ctx: PluginContext) {
  const states = new WeakMap<object, RejectionState>()
  let disposed = false
  let notified = 0

  const off = ctx.harness.on('session/event', (session: any, event: any) => {
    if (disposed || event?.type !== 'turn/end') return
    const chatId = ctx.chat.chatOfSession(session.id)
    const room = roomOf(chatId)
    if (!room || (room.kind !== 'private' && room.kind !== 'group')) return
    const old = states.get(session)
    // 同一事件被重复发布时只算一次；seq 相同也视为同一条。
    if (old?.event === event || (old && event.seq != null && old.seq === event.seq)) return
    if (!isInputRejection(event)) {
      states.delete(session)
      return
    }
    const state = old || { count: 0, alerted: false }
    state.count++
    state.event = event
    state.seq = event.seq
    states.set(session, state)
    if (state.count < 2 || state.alerted) return
    state.alerted = true
    ctx.logger.warn(`${chatId} 连续遭遇输入内容拒绝；旧历史可能影响后续请求，需要检查或重开对话。`)
    // Leave the session-event publication boundary before sending a notice.
    Promise.resolve().then(async () => {
      if (disposed || states.get(session) !== state) return
      const cfg = ctx.root.config
      if (!cfg.enabled) return
      if (ctx.chat.chatOfSession(session.id) !== chatId) return
      const label = room.kind === 'group' ? '群 ' : '私聊 '
      const text =
        `${label}${room.id} 连续两轮被网关拒绝（SensitiveContentDetected），后续消息也可能受旧历史影响。` +
        `可在 Aurabot 面板里重开这个聊天，旧对话仍可查看；如果新对话也被拒，需要检查当前输入或网关规则。` +
        `没有自动重试或删除消息。`
      let delivered = false
      // 与 isOwnerOf 使用同一套账号归属规则：受管账号下，全局主人不会收到本 bot 房间的通知。
      for (const owner of accountOwners(cfg, room.platform, room.botId)) {
        if (disposed) return
        try {
          const sent = await ctx.chat.sendText(
            roomKey({
              platform: room.platform,
              botId: room.botId,
              type: 'private',
              id: owner.userId,
            }),
            text,
          )
          // sendText 可能返回排队回执，只有 ctx.text.sent 认可的回执才算真正送达。
          if (ctx.text.sent(sent)) delivered = true
        } catch {}
      }
      if (delivered) notified++
      else if (!disposed) ctx.logger.warn('连续输入拒绝提醒未送达，请在日志中检查故障聊天。')
    }).catch(() => {
      if (!disposed) ctx.logger.warn('连续输入拒绝提醒未送达，请在日志中检查故障聊天。')
    })
  })

  ctx.on('dispose', () => {
    disposed = true
    off?.()
  })

  return { status: () => ({ notified }) }
}