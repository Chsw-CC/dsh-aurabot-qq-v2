import { fileURLToPath } from 'node:url'
import { readManifest } from '../src/core/module/manifest.ts'
import { namedModuleDef, type ModuleDef } from '../src/core/module/loader.ts'
import * as yunhu from './adapters/yunhu/src/plugin.ts'
import * as iirose from './adapters/iirose/src/plugin.ts'
import * as bilibili from './adapters/bilibili/src/plugin.ts'
import * as telegramPlugin from './adapters/telegram/src/plugin.ts'
import * as satoriPlugin from './adapters/satori/src/plugin.ts'
import * as outboundFilter from './modules/outbound-filter/index.ts'
import * as llm from './modules/llm/index.ts'
import * as httpService from './modules/http/index.ts'
import * as python from './modules/python/index.ts'
import * as biliService from './modules/bilibili/index.ts'
import * as ffmpeg from './modules/ffmpeg/index.ts'
import * as silk from './modules/silk/index.ts'
import * as browser from './modules/browser/index.ts'
import * as sqlite from './modules/database-sqlite/index.ts'
import * as database from './modules/database/index.ts'
import * as logger from './modules/logger/index.ts'
import * as persona from './modules/persona/index.ts'
import * as chat from './modules/chat/index.ts'
import * as stickers from './modules/stickers/index.ts'
import * as gallery from './modules/gallery/index.ts'
import * as asr from './modules/asr/index.ts'
import * as voice from './modules/voice/index.ts'
import * as mood from './modules/mood/index.ts'
import * as memory from './modules/memory/index.ts'
import * as ownerCommands from './modules/owner-commands/index.ts'
import * as chatTools from './modules/chat-tools/index.ts'
import * as imagegen from './modules/imagegen/index.ts'
import * as purpose from './modules/purpose/index.ts'
import * as memeWiki from './modules/meme-wiki/index.ts'
import * as moduleWish from './modules/module-wish/index.ts'
import * as autotelic from './modules/autotelic/index.ts'
import * as song from './modules/song/index.ts'
import * as video from './modules/video/index.ts'
import * as gifToGrid from './modules/gif-to-grid/index.ts'
import * as imageRecovery from './modules/image-recovery/index.ts'
import * as inputRejectionNotice from './modules/input-rejection-notice/index.ts'
import * as videoUnderstand from './modules/video-understand/index.ts'
import * as sandbox from './adapters/sandbox/index.ts'
import * as official from './adapters/qq/qq-official/src/plugin.ts'
import * as oneBot from './adapters/qq/onebot-v11/src/plugin.ts'
import * as oneBotNotRainMeow from './adapters/qq/onebot-notrainmeow/src/plugin.ts'

const entries: Array<[string, Record<string, any>]> = [
  ['bilibili', biliService],
  ['logger', logger],
  ['database-sqlite', sqlite],
  ['database', database],
  ['http', httpService],
  ['browser', browser],
  ['ffmpeg', ffmpeg],
  ['python', python],
  ['silk', silk],
  ['outbound-filter', outboundFilter],
  ['llm', llm],
  ['persona', persona],
  ['chat', chat],
  ['stickers', stickers],
  ['gallery', gallery],
  ['voice', voice],
  ['asr', asr],
  ['mood', mood],
  ['memory', memory],
  ['chat-tools', chatTools],
  ['owner-commands', ownerCommands],
  ['imagegen', imagegen],
  ['purpose', purpose],
  ['meme-wiki', memeWiki],
  ['module-wish', moduleWish],
  ['autotelic', autotelic],
  ['song', song],
  ['video', video],
  ['gif-to-grid', gifToGrid],
  ['image-recovery', imageRecovery],
  ['input-rejection-notice', inputRejectionNotice],
  ['video-understand', videoUnderstand],
]

function builtinAdapter(folder: string, mod: Record<string, unknown>, id?: string): ModuleDef {
  const packageDir = fileURLToPath(new URL('./adapters/' + folder + '/', import.meta.url))
  const { manifest, error } = readManifest(packageDir, { id })
  if (!manifest || error || manifest.kind !== 'adapter' || !manifest.platforms.length)
    throw new Error('内置适配器清单无效 ' + folder + ' ' + error)
  return {
    ...namedModuleDef(mod),
    id: manifest.id,
    packageDir,
    kind: manifest.kind,
    reusable: manifest.reusable,
    version: manifest.version,
    description: manifest.description,
    platforms: manifest.platforms,
    protocol: manifest.protocol,
    reloadOnConfig: manifest.reloadOnConfig,
    capabilities: manifest.capabilities,
  }
}

export const BUILTINS: ModuleDef[] = [
  builtinAdapter('qq/onebot-v11', oneBot, oneBot.name),
  builtinAdapter('qq/onebot-notrainmeow', oneBotNotRainMeow, oneBotNotRainMeow.name),
  builtinAdapter('qq/qq-official', official, 'adapter-qq-official'),
  builtinAdapter('satori', satoriPlugin, 'adapter-satori'),
  builtinAdapter('yunhu', yunhu, yunhu.name),
  builtinAdapter('iirose', iirose, iirose.name),
  builtinAdapter('bilibili', bilibili, bilibili.name),
  builtinAdapter('telegram', telegramPlugin, 'shangxueink/adapter-telegram'),
  ...entries.map(([id, mod]) => {
    const def = namedModuleDef(mod)
    if (!def) throw new Error(`内置插件 ${id} 没有 apply`)
    const packageDir = fileURLToPath(new URL('./modules/' + id + '/', import.meta.url))
    const { manifest, error } = readManifest(packageDir, { id })
    if (!manifest || error || manifest.id !== id)
      throw new Error('内置包清单无效 ' + id + ' ' + error)
    return {
      ...def,
      id,
      packageDir,
      inject: def.inject ?? manifest.inject,
      version: manifest.version,
      platforms: manifest.platforms,
      capabilities: manifest.capabilities,
    }
  }),
  builtinAdapter('sandbox', sandbox, 'adapter-sandbox'),
]
