import test from 'node:test'
import assert from 'node:assert/strict'
import { BUILTINS } from '../../packages/index.ts'
import { apply, isInputRejection } from '../../packages/modules/input-rejection-notice/index.ts'

function fakeCtx({ enabled = true, owners, modules, chatOfSession, sendTextImpl } = {}) {
  const listeners = new Map()
  const dispose = []
  const sends = []
  const logs = []
  const ctx = {
    root: {
      config: {
        enabled,
        owners: owners ?? [
          { platform: 'qq', userId: '10001', botId: 'bot1', role: 5 },
          { platform: 'qq', userId: '10002', botId: 'bot1', role: 4 },
          { platform: 'qq', userId: '99999', botId: 'bot2', role: 5 },
        ],
        ...(modules ? { modules } : {}),
      },
    },
    text: {
      sent: (receipt) => receipt === true,
    },
    harness: {
      on(event, fn) {
        listeners.set(event, fn)
        return () => listeners.delete(event)
      },
    },
    chat: {
      chatOfSession: (id) =>
        chatOfSession
          ? chatOfSession(id)
          : id === 's1'
            ? 'group:123#qq/bot1'
            : id === 's2'
              ? 'group:456#qq/bot2'
              : '',
      async sendText(room, text) {
        sends.push({ room, text })
        return sendTextImpl ? sendTextImpl(room, text, sends.length) : true
      },
    },
    logger: {
      warn: (...a) => logs.push(a.join(' ')),
      info: () => {},
      debug: () => {},
    },
    on(event, fn) {
      if (event === 'dispose') dispose.push(fn)
      return () => {}
    },
  }
  return {
    ctx,
    emits: (session, event) => listeners.get('session/event')?.(session, event),
    sends,
    logs,
    dispose: () => dispose.forEach((fn) => fn()),
  }
}

const rejection = (seq, overrides = {}) => ({
  type: 'turn/end',
  seq,
  data: {
    reason: {
      kind: 'error',
      error: {
        code: 'INVALID_REQUEST',
        message: 'Error: SensitiveContentDetected: input rejected',
        ...overrides,
      },
    },
  },
})

test('input-rejection-notice：已注册为内置插件，且能识别输入拒绝事件', () => {
  assert.ok(BUILTINS.some((item) => item.id === 'input-rejection-notice'))
  assert.equal(isInputRejection(rejection(1)), true)
  assert.equal(
    isInputRejection({
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'PI_AI_ERROR', message: 'x SensitiveContentDetected y' } } },
    }),
    true,
  )
  assert.equal(isInputRejection(rejection(1, { code: 'RATE_LIMIT' })), false)
  assert.equal(isInputRejection(rejection(1, { message: '普通错误' })), false)
  assert.equal(isInputRejection({ type: 'turn/start', data: { reason: { kind: 'error' } } }), false)
})

test('input-rejection-notice：连续两轮拒绝后按房间机器人账号私聊主人，不串 bot', async () => {
  const f = fakeCtx()
  apply(f.ctx)
  const session = { id: 's1' }
  // 第一轮：只计数，不提醒
  f.emits(session, rejection(1))
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(f.sends.length, 0)

  // 同一事件重复发布不重复计数
  const e1 = rejection(1)
  const f2 = fakeCtx()
  apply(f2.ctx)
  f2.emits(session, e1)
  f2.emits(session, e1)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(f2.sends.length, 0)

  // 第二轮：提醒 bot1 的两个主人，不提醒 bot2 的主人
  f.emits(session, rejection(2))
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(f.sends.length, 2)
  assert.deepEqual(
    f.sends.map((s) => s.room).sort(),
    ['private:10001#qq/bot1', 'private:10002#qq/bot1'],
  )
  assert.match(f.sends[0].text, /SensitiveContentDetected/)
  assert.match(f.sends[0].text, /没有自动重试或删除消息/)

  // 第三次失败不再重复轰炸
  f.emits(session, rejection(3))
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(f.sends.length, 2)
})

test('input-rejection-notice：不同会话交错失败会清零，总开关关闭时不发提醒', async () => {
  const f = fakeCtx()
  apply(f.ctx)
  const s = { id: 's1' }
  f.emits(s, rejection(1))
  f.emits(s, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } })
  f.emits(s, rejection(3))
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(f.sends.length, 0)

  const g = fakeCtx({ enabled: false })
  apply(g.ctx)
  const gs = { id: 's1' }
  g.emits(gs, rejection(1))
  g.emits(gs, rejection(2))
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(g.sends.length, 0)
  assert.ok(g.logs.some((l) => l.includes('连续遭遇输入内容拒绝')))
})
test('input-rejection-notice：排队回执不算送达；受管账号只通知账号主人，不通知全局主人', async () => {
  const f = fakeCtx({
    owners: [
      { platform: 'qq', userId: '10001', botId: 'bot1', role: 5 },
      { platform: 'qq', userId: '20001', role: 5 },
      { platform: 'qq', userId: '99999', botId: 'bot2', role: 5 },
    ],
    modules: { 'adapter-onebot': { instanceBotIds: ['bot1'] } },
    sendTextImpl: () => ({ queued: true }),
  })
  apply(f.ctx)
  const s = { id: 's1' }
  f.emits(s, rejection(1))
  f.emits(s, rejection(2))
  await new Promise((r) => setTimeout(r, 0))
  // bot1 是受管账号：只通知绑定了 bot1 的主人，不再通知无 botId 的全局主人
  assert.deepEqual(
    f.sends.map((x) => x.room),
    ['private:10001#qq/bot1'],
  )
  // queued 回执没有真正送达，应记录未送达告警
  assert.ok(f.logs.some((l) => l.includes('未送达')))

  // 非受管账号 bot2：兼容无 botId 的全局主人
  const g = fakeCtx({
    owners: [
      { platform: 'qq', userId: '10001', botId: 'bot1', role: 5 },
      { platform: 'qq', userId: '20001', role: 5 },
      { platform: 'qq', userId: '99999', botId: 'bot2', role: 5 },
    ],
    modules: { 'adapter-onebot': { instanceBotIds: ['bot1'] } },
  })
  apply(g.ctx)
  const s2 = { id: 's2' }
  g.emits(s2, rejection(1))
  g.emits(s2, rejection(2))
  await new Promise((r) => setTimeout(r, 0))
  assert.deepEqual(
    g.sends.map((x) => x.room).sort(),
    ['private:20001#qq/bot2', 'private:99999#qq/bot2'],
  )
})

test('input-rejection-notice：模块销毁后发送循环立即停止，不再通知后续主人', async () => {
  const f = fakeCtx({
    sendTextImpl: (room) => {
      if (room.includes('10001')) f.dispose()
      return true
    },
  })
  apply(f.ctx)
  const s = { id: 's1' }
  f.emits(s, rejection(1))
  f.emits(s, rejection(2))
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(f.sends.length, 1)
  assert.ok(f.sends[0].room.includes('10002') === false)
})
