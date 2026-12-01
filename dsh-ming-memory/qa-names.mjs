// qa-names.mjs —— 身份称呼可配（2026-11-10）
//
// 四件事：默认值给第三方是通用名（大肥鱼/主人）；配置覆盖后整份跟着走；
// 改了名整份跟着走；identity:false 时不再自称。
import path from 'node:path'
import { mount, agentFor, check, summary } from './qa-lib.mjs'

const mod = await import('./index.js')
const ROOT = process.env.MING_ROOT || mod.loadLocalConfig().root
if (!ROOT) { console.error('没有工作区'); process.exit(2) }
const OTHER = process.env.MING_OTHER_ROOT || path.join(ROOT, '..', 'other-workspace')

async function render(m, id, cwd) {
  const a = agentFor(id, cwd)
  await m.created(a.agent)
  await m.preStep(a.agent)
  return a.text()
}

// 0 默认值：谁装都不该被叫成别人的名字
const D = mod.__internals.DEFAULTS
check('默认自称是通用名', D.selfName === '大肥鱼', D.selfName)
check('默认称呼是主人', D.userName === '主人', D.userName)

// 1 不传称呼时用默认值
const mDef = mount({ root: ROOT, diaryCount: 1 })
const tDef = await render(mDef, 'd1', ROOT)
const lDef = await render(mDef, 'd2', OTHER)
check('默认：完整版标题用默认自称', tDef.includes('【' + D.selfName + ' · 开场记忆】'))
check('默认：完整版那句用默认称呼', tDef.includes('是你自己（或' + D.userName + '替你）留下的，不是' + D.userName + '此刻说的话'))
check('默认：轻量版自称用默认全名', lDef.includes('你是' + D.selfName + '（全名' + D.selfFullName + '）'))
check('默认：状态块标题用默认自称', (tDef + lDef).includes('【' + D.selfName + '现在在做什么】'))

// 2 改名
const mRen = mount({ root: ROOT, diaryCount: 1, selfName: '小雨', selfFullName: '林小雨', userName: '阿青' })
const tRen = await render(mRen, 'r1', ROOT)
const lRen = await render(mRen, 'r2', OTHER)
check('改名：完整版标题跟着走', tRen.includes('【小雨 · 开场记忆】'))
check('改名：轻量版标题跟着走', lRen.includes('【小雨 · 开场记忆·轻量】'))
check('改名：轻量版不再用默认自称', lRen.includes('你是小雨（全名林小雨）') && !lRen.includes('你是' + D.selfName))
check('改名：那句里的她也换了', tRen.includes('（或阿青替你）留下') && !tRen.includes('或' + D.userName + '替你'))
check('改名：状态块标题跟着走', (tRen + lRen).includes('【小雨现在在做什么】'))

// 3 identity:false
const mOff = mount({ root: ROOT, diaryCount: 1, identity: false })
const lOff = await render(mOff, 'f1', OTHER)
check('关身份：不再自称', !lOff.includes('你是' + D.selfName) && !lOff.includes('全名' + D.selfFullName))
check('关身份：档案目录还在', lOff.includes('档案目录：'))
check('关身份：底线三条还在', lOff.includes('不装记得'))

summary('qa-names')
